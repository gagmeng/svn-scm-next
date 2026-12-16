import { createHash } from "crypto";
import * as path from "path";
import {
  commands,
  env,
  MarkdownString,
  TextDocumentShowOptions,
  ThemeColor,
  ThemeIcon,
  TreeItem,
  Uri,
  window,
  workspace,
  l10n
} from "vscode";
import { ISvnLogEntry, ISvnLogEntryPath } from "../common/types";
import { exists, lstat } from "../fs";
import { configuration } from "../helpers/configuration";
import { IRemoteRepository } from "../remoteRepository";
import { SvnRI } from "../svnRI";
import { tempSvnFs } from "../temp_svn_fs";

export enum LogTreeItemKind {
  Repo = 1,
  Commit,
  CommitDetail,
  TItem
}

// svn:// or ^/ or WC-path
export class SvnPath {
  constructor(private path: string) {}
  public toString(): string {
    return this.path;
  }
}

export interface ICachedLog {
  entries: ISvnLogEntry[];
  // Uri of svn repository
  svnTarget: Uri;
  isComplete: boolean;
  loading?: boolean;
  failure?: LogFailure;
  repo: IRemoteRepository;
  persisted: {
    readonly commitFrom: string;
    baseRevision?: number;
    readonly userAdded?: boolean;
  };
  order: number;
}

type TreeItemData = ISvnLogEntry | ISvnLogEntryPath | SvnPath | TreeItem;

export interface ILogTreeItem {
  readonly kind: LogTreeItemKind;
  data: TreeItemData;
  readonly parent?: ILogTreeItem;
}

/**
 * One log source as the table view sees it.
 *
 * Keyed by the normalized target URL, which is also the `logCache` key, so the
 * table and the tree read the same entries rather than fetching their own.
 */
export interface ILogSourceInfo {
  readonly key: string;
  readonly userAdded: boolean;
  readonly from: string;
  readonly loaded: number;
  readonly isComplete: boolean;
}

/** One page of log entries for the table view. */
export interface ILogPage {
  readonly key: string;
  readonly entries: ISvnLogEntry[];
  readonly isComplete: boolean;
  readonly loading?: boolean;
  readonly failure?: LogFailure;
  /**
   * A cancellable "load all" walk is in flight for this source. The view
   * renders its cancel button from this flag rather than remembering which
   * button was pressed — the walk outlives source switches and redraws.
   */
  readonly loadingAll?: boolean;
}

export type LogAction = "loadMore" | "loadAll" | "refreshSource";
export interface LogFailure {
  readonly message: string;
  readonly action: LogAction;
}

export function transform(
  array: TreeItemData[],
  kind: LogTreeItemKind,
  parent?: ILogTreeItem
): ILogTreeItem[] {
  return array.map(data => {
    return { kind, data, parent };
  });
}

export function changeIcon(action: string): ThemeIcon {
  switch (action) {
    case "A":
    case "added":
      return new ThemeIcon(
        "diff-added",
        new ThemeColor("gitDecoration.addedResourceForeground")
      );
    case "D":
    case "deleted":
      return new ThemeIcon(
        "diff-removed",
        new ThemeColor("gitDecoration.deletedResourceForeground")
      );
    case "R":
    case "replaced":
      return new ThemeIcon(
        "diff-renamed",
        new ThemeColor("gitDecoration.modifiedResourceForeground")
      );
    default:
      return new ThemeIcon(
        "diff-modified",
        new ThemeColor("gitDecoration.modifiedResourceForeground")
      );
  }
}

export async function copyCommitToClipboard(what: string, item: ILogTreeItem) {
  const clipboard = (env as any).clipboard;
  if (clipboard === undefined) {
    window.showErrorMessage(
      l10n.t("Clipboard is supported in VS Code 1.30 and newer")
    );
    return;
  }
  if (item.kind === LogTreeItemKind.Commit) {
    const commit = item.data as ISvnLogEntry;
    switch (what) {
      case "msg":
      case "revision":
        await clipboard.writeText(commit[what]);
    }
  }
}

function needFetch(
  cached: ISvnLogEntry[],
  fetched: ISvnLogEntry[],
  limit: number
): boolean {
  if (cached.length && cached[cached.length - 1].revision === "1") {
    return false;
  }
  if (fetched.length === 0 || fetched[fetched.length - 1].revision === "1") {
    return false;
  }
  if (fetched.length < limit) {
    return false;
  }
  return true;
}

export function insertBaseMarker(
  item: ICachedLog,
  entries: ISvnLogEntry[],
  out: ILogTreeItem[]
): TreeItem | undefined {
  const baseRev = item.persisted.baseRevision;
  if (
    entries.length &&
    baseRev &&
    parseInt(entries[0].revision, 10) > baseRev
  ) {
    let i = 1;
    while (entries.length > i && parseInt(entries[i].revision, 10) > baseRev) {
      i++;
    }
    const titem = new TreeItem("BASE");
    titem.tooltip = l10n.t(
      "Entries above this line do not exist in the working copy."
    );
    out.splice(i, 0, { kind: LogTreeItemKind.TItem, data: titem });
  }
  return undefined;
}

export async function checkIfFile(
  e: SvnRI,
  local: boolean
): Promise<boolean | undefined> {
  if (e.localFullPath === undefined) {
    if (local) {
      window.showErrorMessage(l10n.t("No working copy for this path"));
    }
    return undefined;
  }
  let stat;
  try {
    stat = await lstat(e.localFullPath.fsPath);
  } catch {
    window.showWarningMessage(
      l10n.t("Not available in this working copy: {0}", e.localFullPath.fsPath)
    );
    return false;
  }
  if (!stat.isFile()) {
    window.showErrorMessage(l10n.t("This target is not a file"));
    return false;
  }
  return true;
}

export function getLimit(): number {
  const limit = Number.parseInt(
    configuration.get<string>("log.length") || "50",
    10
  );
  if (isNaN(limit) || limit <= 0) {
    throw new Error("Invalid log.length setting value");
  }
  return limit;
}

/**
 * Append one more page to a cached log.
 *
 * `pageSize` overrides the user's `svn.log.length`: "Load all revisions" walks
 * the whole history and asks for bigger batches, which is the difference
 * between one round trip per 500 revisions and one per 50. Completion is
 * decided against the same size that was requested (`needFetch`), so a short
 * page still ends the walk.
 */
/// @note: cached.svnTarget should be valid
export async function fetchMore(
  cached: ICachedLog,
  pageSize?: number,
  signal?: AbortSignal
) {
  let rfrom = cached.persisted.commitFrom;
  const entries = cached.entries;
  if (entries.length) {
    rfrom = entries[entries.length - 1].revision;
    rfrom = (Number.parseInt(rfrom, 10) - 1).toString();
  }
  const limit = pageSize ?? getLimit();
  const moreCommits = await cached.repo.log(
    rfrom,
    "1",
    limit,
    cached.svnTarget,
    undefined,
    signal
  );
  cached.failure = undefined;
  if (!needFetch(entries, moreCommits, limit)) {
    cached.isComplete = true;
  }
  entries.push(...moreCommits);
}

const gravatarCache: Map<string, Uri> = new Map();

function md5(s: string): string {
  const data = createHash("md5");
  data.write(s);
  return data.digest().toString("hex");
}

export function getCommitIcon(
  author: string,
  size: number = 16
): Uri | { light: Uri; dark: Uri } | ThemeIcon {
  if (
    (!configuration.get("gravatars.enabled", true) as boolean) ||
    author === undefined
  ) {
    return new ThemeIcon("git-commit");
  }

  let gravatar = gravatarCache.get(author);
  if (gravatar !== undefined) {
    return gravatar;
  }

  const gravitarUrl = configuration
    .get("gravatar.icon_url", "")
    .replace("<AUTHOR>", author)
    .replace("<AUTHOR_MD5>", md5(author))
    .replace("<SIZE>", size.toString());

  gravatar = Uri.parse(gravitarUrl);

  gravatarCache.set(author, gravatar);

  return gravatar;
}

export function getCommitDescription(commit: ISvnLogEntry): string {
  const date = new Date(commit.date);
  return [
    `r${commit.revision}`,
    commit.author,
    Number.isNaN(date.getTime()) ? undefined : getCommitRelativeDate(date)
  ]
    .filter(Boolean)
    .join(" · ");
}

export function getCommitLabel(commit: ISvnLogEntry): string {
  return commit.msg?.split(/\r?\n/, 1)[0] || l10n.t("<blank>");
}

export function getCommitToolTip(commit: ISvnLogEntry): MarkdownString {
  const markdown = new MarkdownString("", true);

  markdown.appendMarkdown("$(git-commit) **");
  markdown.appendText(`r${commit.revision}`);
  markdown.appendMarkdown("**");
  if (commit.author) {
    markdown.appendMarkdown(" · $(account) ");
    markdown.appendText(commit.author);
  }
  if (commit.date && !isNaN(Date.parse(commit.date))) {
    markdown.appendMarkdown(" · $(history) ");
    markdown.appendText(formatCommitDate(new Date(commit.date)));
  }
  markdown.appendMarkdown("\n\n");
  markdown.appendText(commit.msg || l10n.t("<blank>"));

  // File stats with colored action counts
  if (commit.paths && commit.paths.length > 0) {
    const added = commit.paths.filter(p => p.action === "A").length;
    const modified = commit.paths.filter(p => p.action === "M").length;
    const deleted = commit.paths.filter(p => p.action === "D").length;
    const replaced = commit.paths.filter(p => p.action === "R").length;

    const parts: string[] = [];
    if (added > 0) {
      parts.push(
        `<span style="color:var(--vscode-scmGraph-historyItemHoverAdditionsForeground);">${l10n.t("{0} added", added)}</span>`
      );
    }
    if (modified > 0) {
      parts.push(
        `<span style="color:var(--vscode-descriptionForeground);">${l10n.t("{0} modified", modified)}</span>`
      );
    }
    if (deleted > 0) {
      parts.push(
        `<span style="color:var(--vscode-scmGraph-historyItemHoverDeletionsForeground);">${l10n.t("{0} deleted", deleted)}</span>`
      );
    }
    if (replaced > 0) {
      parts.push(`<span>${l10n.t("{0} replaced", replaced)}</span>`);
    }

    if (parts.length > 0) {
      markdown.appendMarkdown("\n\n---\n\n");
      markdown.supportHtml = true;
      markdown.appendMarkdown(parts.join(" · "));
    }
  }

  return markdown;
}

/** Simple relative time formatter for commit tooltips */
function getCommitRelativeDate(date: Date): string {
  const now = Date.now();
  const diffMs = now - date.getTime();

  if (diffMs < 0) {
    return l10n.t("just now");
  }

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) {
    return l10n.t("{0} seconds ago", seconds);
  }

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return minutes === 1
      ? l10n.t("1 minute ago")
      : l10n.t("{0} minutes ago", minutes);
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return hours === 1 ? l10n.t("1 hour ago") : l10n.t("{0} hours ago", hours);
  }

  const days = Math.floor(hours / 24);
  if (days < 30) {
    return days === 1 ? l10n.t("1 day ago") : l10n.t("{0} days ago", days);
  }

  const months = Math.floor(days / 30);
  if (days < 365) {
    return months === 1
      ? l10n.t("1 month ago")
      : l10n.t("{0} months ago", months);
  }

  const years = Math.floor(days / 365);
  return years === 1 ? l10n.t("1 year ago") : l10n.t("{0} years ago", years);
}

/** Format a date to a localized string */
function formatCommitDate(date: Date): string {
  return date.toLocaleString(env.language || undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export async function downloadFile(
  repo: IRemoteRepository,
  arg: Uri,
  revision: string
): Promise<Uri> {
  if (revision === "BASE") {
    // Only a working-copy repository can answer "what is on disk"; a remote
    // one (an added `svn://` log source) has no local files at all.
    const nm = repo.getPathNormalizer();
    const ri = nm.parse(arg.toString(true));
    const localPath = ri.localFullPath;
    if (localPath === undefined || !(await exists(localPath.path))) {
      const errorMsg = l10n.t(
        "BASE revision doesn't exist for {0}",
        localPath ? localPath.path : l10n.t("remote path")
      );
      window.showErrorMessage(errorMsg);
      throw new Error(errorMsg);
    }
    return localPath;
  }
  let out;
  try {
    out = await repo.show(arg, revision);
  } catch (e) {
    window.showErrorMessage(l10n.t("Failed to open path"));
    throw e;
  }
  return tempSvnFs.createTempSvnRevisionFile(arg, revision, out);
}

export async function openDiff(
  repo: IRemoteRepository,
  arg1: Uri,
  r1: string,
  r2: string,
  arg2?: Uri
) {
  const uri1 = await downloadFile(repo, arg1, r1);
  const uri2 = await downloadFile(repo, arg2 || arg1, r2);
  const opts: TextDocumentShowOptions = {
    preview: true
  };
  const title = `${path.basename(arg1.path)} (${r1} : ${r2})`;
  return commands.executeCommand<void>("vscode.diff", uri1, uri2, title, opts);
}

export async function openFileRemote(
  repo: IRemoteRepository,
  arg: Uri,
  against: string
) {
  let out;
  try {
    out = await repo.show(arg, against);
  } catch {
    window.showErrorMessage(l10n.t("Failed to open path"));
    return;
  }
  const localUri = await tempSvnFs.createTempSvnRevisionFile(arg, against, out);
  const opts: TextDocumentShowOptions = {
    preview: true
  };
  return commands.executeCommand<void>("vscode.open", localUri, opts);
}

/**
 * The revision, at or before `revision`, in which `path` last changed.
 *
 * Returns `undefined` for a path that has no history there — added later, or
 * already deleted — which callers render as "file did not exist" rather than
 * as a diff against an unrelated commit.
 *
 * `inclusiveEnd` changes what a hit exactly at `revision` means. For a
 * modification diff the caller wants the content *before* the commit, so a
 * hit at `revision` steps one further down (`revision - 1`). For a deletion
 * diff the wanted content is the state *at* `revision - 1` — and a file that
 * was modified exactly there already IS that state; stepping down once more
 * diffs against one change too many.
 */
export async function findPreviousRevision(
  repo: IRemoteRepository,
  path: string,
  revision: string,
  inclusiveEnd = false
): Promise<string | undefined> {
  const parsed = Number.parseInt(revision, 10);

  if (isNaN(parsed)) {
    return undefined;
  }

  // `svn log --xml` reports paths relative to the *repository root*
  // (`/trunk/src/a.ts`), not to the working copy. Handed to `svn` as-is on
  // Windows that resolves to `C:\trunk\src\a.ts`, which is not a working
  // copy: `svn log` exits non-zero and `lastChangedRevision` reads the
  // failure as "no history", so every diff showed an empty left side.
  // Turning it into the repository URL is unambiguous on every platform.
  const target = repoUrlFor(repo, path);

  const prev = await repo.lastChangedRevision(target, revision);

  // A path that changed *in* `revision` has that revision as its own last
  // change; the previous content comes from the revision before it.
  if (
    !inclusiveEnd &&
    prev !== undefined &&
    Number.parseInt(prev, 10) === parsed
  ) {
    if (parsed <= 1) {
      return undefined;
    }
    return String(parsed - 1);
  }

  return prev;
}

/**
 * The repository URL for a path reported by `svn log`.
 *
 * Accepts the two forms a log entry's path arrives in — repository-relative
 * (`/trunk/a.ts`, what `svn log -v` reports) and already absolute
 * (`svn://host/repo/trunk/a.ts`, a caller that built it) — and leaves
 * anything else alone. A relative path with no repository root to anchor it
 * is returned unchanged rather than guessed at.
 */
function repoUrlFor(repo: IRemoteRepository, path: string): string {
  if (!path.startsWith("/")) {
    return path;
  }

  const root = repo.getRepositoryRoot?.();
  if (root === undefined) {
    return path;
  }

  // The path starts with "/" and the root may or may not end with one.
  return root.replace(/\/+$/, "") + path;
}

/**
 * An empty document standing in for "the file did not exist yet".
 *
 * `svn diff -r 1:2` for a file added in r2 would fail, so a file-creation
 * diff is built from an empty left-hand side instead.
 */
function createEmptyRevisionFile(name: string): Uri {
  const folder = Uri.parse("tempsvnfs:/empty");
  const uri = Uri.parse(`tempsvnfs:/empty/${encodeURIComponent(name)}`, true);

  try {
    tempSvnFs.stat(folder);
  } catch {
    tempSvnFs.createDirectory(folder);
  }

  tempSvnFs.writeFile(uri, Buffer.from(""), {
    create: true,
    overwrite: true
  });

  return uri;
}

/**
 * Decide the two sides of a log-entry diff.
 *
 * Split out from `openEntryDiff` so the rules are testable without an editor:
 *
 * - **A (added)** — nothing existed before, so the change is a file creation.
 * - **D (deleted)** — the path does not exist *in* `revision` (it was removed
 *   there), so the history query starts at `revision - 1` and the right side
 *   is empty.
 * - **M / R (modified, replaced)** — compare against the path's own previous
 *   change.
 */
export interface IEntryDiffSides {
  leftRevision: string | undefined;
  leftIsEmpty: boolean;
  rightRevision: string | undefined;
  rightIsEmpty: boolean;
}

export async function resolveEntryDiffSides(
  repo: IRemoteRepository,
  path: string,
  revision: string,
  action: string
): Promise<IEntryDiffSides> {
  if (action === "A") {
    return {
      leftRevision: undefined,
      leftIsEmpty: true,
      rightRevision: revision,
      rightIsEmpty: false
    };
  }

  if (action === "D") {
    const before = Number.parseInt(revision, 10) - 1;
    // Inclusive: the left side is the content *at* the revision before the
    // deletion. A file modified exactly there must not step down once more.
    const previous =
      Number.isNaN(before) || before < 1
        ? undefined
        : await findPreviousRevision(repo, path, String(before), true);

    return {
      leftRevision: previous,
      leftIsEmpty: previous === undefined,
      rightRevision: revision,
      rightIsEmpty: true
    };
  }

  const previous = await findPreviousRevision(repo, path, revision);

  return {
    leftRevision: previous,
    leftIsEmpty: previous === undefined,
    rightRevision: revision,
    rightIsEmpty: false
  };
}

/**
 * Show a diff for one path of a log entry.
 *
 * A path with no previous revision is rendered as a file-creation diff (empty
 * vs `revision`) rather than showing the file alone, which would hide exactly
 * what the user opened the log to see.
 */
export async function openEntryDiff(
  repo: IRemoteRepository,
  path: string,
  revision: string,
  action: string
): Promise<void> {
  const parsedPath = repo.getPathNormalizer().parse(path);
  const baseName = path.replace(/^.*\//, "");
  const sides = await resolveEntryDiffSides(repo, path, revision, action);

  if (sides.leftIsEmpty && sides.rightIsEmpty) {
    window.showWarningMessage(l10n.t("Cannot find previous commit"));
    return;
  }

  let left: Uri;
  try {
    left =
      sides.leftIsEmpty || sides.leftRevision === undefined
        ? createEmptyRevisionFile(`before-${baseName}`)
        : await downloadFile(
            repo,
            parsedPath.remoteFullPath,
            sides.leftRevision
          );
  } catch {
    return;
  }

  let right: Uri;
  if (sides.rightIsEmpty || sides.rightRevision === undefined) {
    right = createEmptyRevisionFile(`after-${baseName}`);
  } else {
    try {
      right = await downloadFile(
        repo,
        parsedPath.remoteFullPath,
        sides.rightRevision
      );
    } catch {
      return;
    }
  }

  const opts: TextDocumentShowOptions = { preview: true };
  const leftLabel = sides.leftRevision ?? "new";
  const rightLabel = sides.rightIsEmpty ? "deleted" : revision;
  const title = `${baseName} (${leftLabel} : ${rightLabel})`;
  return commands.executeCommand<void>("vscode.diff", left, right, title, opts);
}

/**
 * Copy the content of `path` at `revision` into the working copy file.
 *
 * TortoiseSVN's "revert to this revision": the file on disk becomes the
 * revision's version and is left as a local modification, to be committed by
 * the user. Refuses directories (there is no single file to write) and paths
 * outside this checkout (a remote log source has no disk file).
 */
export async function revertFileToRevision(
  repo: IRemoteRepository,
  commitPath: string,
  revision: string,
  localPath: Uri
): Promise<void> {
  const parsedPath = repo.getPathNormalizer().parse(commitPath);

  // Never overwrite a file whose editor holds unsaved changes: the next save
  // would silently wipe the restored content and the user would commit the
  // old text believing it is the reverted one.
  const dirtyDocument = workspace.textDocuments.find(
    document =>
      document.uri.toString() === localPath.toString() && document.isDirty
  );
  if (dirtyDocument) {
    throw new Error(
      l10n.t(
        "{0} has unsaved changes; save or revert them before restoring a revision.",
        path.basename(localPath.fsPath)
      )
    );
  }

  // Raw bytes end to end. The previous implementation read through `show()`
  // (a decoded string) and wrote it back with a guessed encoding: binary
  // files came out roughly double size and were destroyed, GBK/BOM text was
  // re-encoded. `showBuffer` keeps `svn cat` output byte-identical.
  const content = await repo.showBuffer(parsedPath.remoteFullPath, revision);
  await workspace.fs.writeFile(localPath, content);
}

/**
 * Which of the two recoverable `svn merge -c -REV` failures this is.
 *
 * Matching on the message is deliberate: `svn` reports these as plain
 * E195020/E195019 errors without a machine-readable cause of their own, and
 * the fix differs (update first vs. clear the blocking paths).
 */
export type ReverseMergeFailure =
  | "mixed-revisions"
  | "local-changes"
  | "unknown";

export function classifyReverseMergeError(stderr: string): ReverseMergeFailure {
  if (/E195020|mixed-revision/i.test(stderr)) {
    return "mixed-revisions";
  }

  if (/E195019|Skip the merge|local modifications/i.test(stderr)) {
    return "local-changes";
  }

  return "unknown";
}
