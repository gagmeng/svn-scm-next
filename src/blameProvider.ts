import { posix as path } from "path";
import {
  commands,
  DecorationOptions,
  Disposable,
  l10n,
  MarkdownString,
  Range,
  TextEditor,
  TextEditorDecorationType,
  Uri,
  window,
  ThemeColor
} from "vscode";
import { ISvnBlameInfo, ISvnLogEntryPath, SvnUriAction } from "./common/types";
import { SourceControlManager } from "./source_control_manager";
import { toSvnUri, fromSvnUri } from "./uri";
import SvnError from "./svnError";
import { Repository } from "./repository";
import { createBlameHover } from "./blameHover";
import { openEntryDiff } from "./historyView/common";
import { ResourceKind } from "./pathNormalizer";

/**
 * Consecutive revisions alternate between a shaded and an unshaded line
 * background supplied by the theme, instead of assigning one of many
 * hard-coded colors. The revision number stays visible as text either way,
 * so the shading only has to group neighbouring lines, and it follows the
 * user's colour theme (including high contrast) for free.
 */
const BLAME_COLOR_LINE_LIMIT = 5000;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Compare two repository paths (`/trunk/a b.txt` from `svn log -v` and an
 * encoded or backslash form built from a local file URI), ignoring leading
 * slashes, encoding and platform path-case.
 */
function sameRepoPath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    safeDecode(value).replace(/\\/g, "/").replace(/^\/+/, "");
  const a = normalize(left);
  const b = normalize(right);
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

interface BlameSession {
  documentUri: Uri; // The svn:// URI of the blame document, used to re-find the editor
  blameData: ISvnBlameInfo[];
  decorationTypes: Map<string, TextEditorDecorationType>;
  fileUri: Uri;
  revision?: string;
  ready: boolean; // Whether decorations have been applied
  /** True while a `svn log` enrichment is in flight for this session. */
  enriching?: boolean;
}

export class BlameProvider implements Disposable {
  private _disposables: Disposable[] = [];
  private _sessions: Map<string, BlameSession> = new Map(); // key: document URI string
  private _restoring: Set<string> = new Set(); // URIs currently being restored
  private _sourceControlManager: SourceControlManager;
  private _applying = false; // Guard against re-entrant applyDecorations
  /** Commit messages keyed by repository root + revision. */
  private _messageCache = new Map<string, string>();
  /** Failed lookup marker: revision has no message or the log call failed. */
  private _messageFailures = new Set<string>();

  constructor(sourceControlManager: SourceControlManager) {
    this._sourceControlManager = sourceControlManager;

    this._disposables.push(
      window.onDidChangeActiveTextEditor(() => this.onEditorChanged()),
      window.onDidChangeVisibleTextEditors(() =>
        this.onVisibleEditorsChanged()
      ),
      window.onDidChangeTextEditorSelection(e => {
        const session = this.getSessionForEditor(e.textEditor);
        if (session) {
          this.updateStatusBar(e.textEditor, session);
        }
      })
    );
  }

  private getSessionForEditor(editor: TextEditor): BlameSession | undefined {
    return this._sessions.get(editor.document.uri.toString());
  }

  private updateStatusBar(editor: TextEditor, session: BlameSession): void {
    const line = editor.selection.active.line;
    const blameInfo = session.blameData[line];
    if (blameInfo && blameInfo.revision) {
      commands.executeCommand(
        "setContext",
        "svnBlameCurrentRevision",
        blameInfo.revision
      );
    } else {
      commands.executeCommand("setContext", "svnBlameCurrentRevision", "");
    }
  }

  /**
   * Toggle blame annotations for the active editor
   */
  public async toggleBlame(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (session) {
      this.clearSession(session.documentUri.toString());
      return;
    }

    await this.showBlame(editor.document.uri);
  }

  /**
   * Show blame for a specific file URI, optionally at a specific revision
   * @param fileUri The original file:// URI of the file to blame
   * @param blameRevision The revision range for blame (e.g. "1:123"), or undefined for HEAD
   */
  public async showBlame(fileUri: Uri, blameRevision?: string): Promise<void> {
    const repository = this._sourceControlManager.getRepository(fileUri);
    if (!repository) {
      window.showWarningMessage(
        l10n.t("No SVN repository found for this file.")
      );
      return;
    }

    // Clear existing session for this specific document if any
    // (will be replaced after opening the new tab)

    // Open in a new tab using svn:// URI with modified path (like OpenHeadFile)
    let editor: TextEditor | undefined;
    const basename = path.basename(fileUri.path);
    const basedir = path.dirname(fileUri.path);

    // Determine the revision label for the tab title
    // and the single revision for svn cat (file content display)
    let revisionLabel: string;
    let catRevision: string | undefined;
    if (blameRevision) {
      // blameRevision is like "1:123", extract the end revision
      const endRev = blameRevision.includes(":")
        ? blameRevision.split(":")[1]
        : blameRevision;
      revisionLabel = `Blame r${endRev}`;
      catRevision = endRev; // svn cat needs a single revision, not a range
    } else {
      revisionLabel = "Blame HEAD";
      catRevision = undefined;
    }

    // Use single revision for svn cat (file content), range is only for svn blame
    const svnUri = toSvnUri(
      fileUri,
      SvnUriAction.SHOW,
      catRevision ? { ref: catRevision } : {}
    );
    const uri = svnUri.with({
      path: path.join(basedir, `${basename} (${revisionLabel})`)
    });
    // Clean up existing session for the same URI (e.g. re-tracing same revision)
    const existingUriStr = uri.toString();
    const oldSession = this._sessions.get(existingUriStr);
    if (oldSession) {
      for (const [, decorationType] of oldSession.decorationTypes) {
        decorationType.dispose();
      }
      oldSession.decorationTypes.clear();
    }

    // Pre-register a placeholder session to prevent tryRestoreBlameSession from duplicating
    const session: BlameSession = {
      documentUri: uri,
      blameData: [],
      decorationTypes: new Map(),
      fileUri,
      revision: blameRevision,
      ready: false
    };
    this._sessions.set(existingUriStr, session);

    const cleanupSession = () => {
      if (this._sessions.get(existingUriStr) === session) {
        this._sessions.delete(existingUriStr);
        this.updateBlameContext();
      }
    };

    try {
      await commands.executeCommand<void>("vscode.open", uri, {
        preview: true
      });
      editor = window.activeTextEditor;

      if (!editor) {
        cleanupSession();
        return;
      }

      // Use the full range for blame, single revision for file content
      const blameData = await repository.blame(fileUri, blameRevision);

      commands.executeCommand("setContext", "svnBlameActive", true);

      session.blameData = blameData;

      this.applyDecorations(editor, blameData, session);
      this.enrichMessages(session, repository);
    } catch (err) {
      // A failed blame must not leave the placeholder session behind:
      // `isBlameActive`, the editor context keys and the restore logic all
      // key off `_sessions`, and would treat an empty tab as an active blame.
      cleanupSession();
      let msg: string;
      if (err instanceof SvnError) {
        msg = err.stderrFormated || err.stderr || err.message;
      } else {
        msg = err instanceof Error ? err.message : String(err);
      }
      window.showErrorMessage(l10n.t("SVN blame failed: {0}", msg));
    }
  }

  /**
   * Resolve the file and revision a trace action should use. The hover links
   * pass the hovered line's revision as an argument (a hover can be read on a
   * line other than the cursor's); without one, fall back to the cursor line
   * of the active blame tab. Returns `undefined` (after telling the user why)
   * when the line has no committed revision.
   */
  private resolveTraceTarget(args?: {
    revision?: string;
    file?: string;
  }): { fileUri: Uri; revision: string } | undefined {
    const editor = window.activeTextEditor;
    const session = editor ? this.getSessionForEditor(editor) : undefined;
    const argRevision =
      args && typeof args.revision === "string" && args.revision.trim()
        ? args.revision.trim()
        : undefined;

    if (argRevision) {
      let fileUri: Uri | undefined;
      if (args?.file) {
        try {
          fileUri = Uri.parse(args.file);
        } catch {
          fileUri = undefined;
        }
      }
      if (!fileUri) {
        fileUri = session?.fileUri;
      }
      if (!fileUri && editor?.document.uri.scheme === "file") {
        fileUri = editor.document.uri;
      }
      if (!fileUri) {
        return;
      }
      return { fileUri, revision: argRevision };
    }

    if (!editor || !session) {
      return;
    }

    const blameInfo = session.blameData[editor.selection.active.line];
    if (!blameInfo || !blameInfo.revision) {
      window.showInformationMessage(l10n.t("No revision info for this line."));
      return;
    }

    return { fileUri: session.fileUri, revision: blameInfo.revision };
  }

  /**
   * Trace (blame) at a specific revision from the current blame view
   */
  public async traceRevision(args?: {
    revision?: string;
    file?: string;
  }): Promise<void> {
    const target = this.resolveTraceTarget(args);
    if (!target) {
      return;
    }

    if (target.revision === "1" || target.revision === "0") {
      window.showInformationMessage(
        l10n.t("Already at the earliest revision.")
      );
      return;
    }

    // Blame the file up to this revision (full file content at that revision)
    await this.showBlame(target.fileUri, `1:${target.revision}`);
  }

  /**
   * Trace from the previous revision of the selected line
   * e.g. line is r123 → blame up to r122 (see what the file looked like before r123 changed it)
   */
  public async tracePreviousRevision(args?: {
    revision?: string;
    file?: string;
  }): Promise<void> {
    const target = this.resolveTraceTarget(args);
    if (!target) {
      return;
    }

    const revision = parseInt(target.revision, 10);

    if (isNaN(revision) || revision <= 1) {
      window.showInformationMessage(
        l10n.t("Already at the earliest revision.")
      );
      return;
    }

    // Blame up to revision-1 (the state before this revision's changes)
    await this.showBlame(target.fileUri, `1:${revision - 1}`);
  }

  /**
   * Apply blame decorations to the editor
   */
  private applyDecorations(
    editor: TextEditor,
    blameData: ISvnBlameInfo[],
    session: BlameSession
  ): void {
    if (!blameData.length || this._applying) {
      return;
    }

    this._applying = true;
    try {
      // If decoration types already exist, reuse them (just re-set decorations)
      // This avoids flickering when switching tabs
      if (session.decorationTypes.size > 0) {
        this.reapplyDecorations(editor, blameData, session);
        return;
      }

      // First time: create decoration types
      // Calculate max widths for alignment
      let maxAuthorLen = 0;
      for (const info of blameData) {
        if (info.author && info.author.length > maxAuthorLen) {
          maxAuthorLen = info.author.length;
        }
      }

      // --- Decoration 1: Revision column ---
      // Every line starts with `r123` in the line-number colour, so the column
      // reads as an extension of the gutter rather than a second foreground.
      const revDecoType = window.createTextEditorDecorationType({
        before: {
          contentText: "",
          color: new ThemeColor("editorLineNumber.foreground"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__rev__", revDecoType);

      const revDecorations: DecorationOptions[] = blameData.map((info, i) => ({
        range: new Range(i, 0, i, 0),
        hoverMessage: this.createHoverMessage(info, session),
        renderOptions: {
          before: {
            contentText: info.revision ? `r${info.revision}` : "–"
          }
        }
      }));
      editor.setDecorations(revDecoType, revDecorations);

      // --- Decoration 2: Author column (fixed width) ---
      // Descriptions sit a step back from the revision so the eye follows
      // revision → author → code. Long names are clipped; the full author is
      // in the hover.
      const authorDecoType = window.createTextEditorDecorationType({
        before: {
          width: `${Math.max(4, Math.min(20, maxAuthorLen))}ch`,
          contentText: "",
          color: new ThemeColor("descriptionForeground"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__author__", authorDecoType);

      const authorDecorations: DecorationOptions[] = blameData.map(
        (info, i) => ({
          range: new Range(i, 0, i, 0),
          renderOptions: {
            before: {
              contentText: info.author
                ? info.author.length > 20
                  ? `${info.author.slice(0, 19)}…`
                  : info.author
                : ""
            }
          }
        })
      );
      editor.setDecorations(authorDecoType, authorDecorations);

      // --- Decoration 3: Separator column ---
      // A thin rule in the indent-guide colour marks where the code starts.
      const sepDecoType = window.createTextEditorDecorationType({
        before: {
          contentText: "",
          color: new ThemeColor("editorIndentGuide.background1"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__sep__", sepDecoType);

      const sepDecorations: DecorationOptions[] = blameData.map((_, i) => ({
        range: new Range(i, 0, i, 0),
        renderOptions: {
          before: {
            contentText: "\u2502"
          }
        }
      }));
      editor.setDecorations(sepDecoType, sepDecorations);

      // --- Decoration 4: Line shading per revision group ---
      // Skipped for very large files: shading each group is cheap, but the
      // thousands of DecorationOptions it implies do not scale.
      if (blameData.length <= BLAME_COLOR_LINE_LIMIT) {
        const stripeDecoType = window.createTextEditorDecorationType({
          isWholeLine: true,
          backgroundColor: new ThemeColor("tree.tableOddRowsBackground")
        });
        session.decorationTypes.set("__stripe__", stripeDecoType);

        const stripes: Range[] = [];
        let shaded = false;
        blameData.forEach((info, i) => {
          if (i > 0 && blameData[i - 1].revision !== info.revision) {
            shaded = !shaded;
          }
          if (shaded) {
            stripes.push(new Range(i, 0, i, 0));
          }
        });
        editor.setDecorations(stripeDecoType, stripes);
      }

      session.ready = true;
    } finally {
      this._applying = false;
    }
  }

  /**
   * Re-apply decorations using existing decoration types (no dispose/create cycle)
   * Called when VSCode loses decorations after tab switch
   */
  private reapplyDecorations(
    editor: TextEditor,
    blameData: ISvnBlameInfo[],
    session: BlameSession
  ): void {
    // Re-apply revision decorations
    const revDecoType = session.decorationTypes.get("__rev__");
    if (revDecoType) {
      const revDecorations: DecorationOptions[] = blameData.map((info, i) => ({
        range: new Range(i, 0, i, 0),
        hoverMessage: this.createHoverMessage(info, session),
        renderOptions: {
          before: {
            contentText: info.revision ? `r${info.revision}` : "–"
          }
        }
      }));
      editor.setDecorations(revDecoType, revDecorations);
    }

    // Re-apply author decorations
    const authorDecoType = session.decorationTypes.get("__author__");
    if (authorDecoType) {
      const authorDecorations: DecorationOptions[] = blameData.map(
        (info, i) => ({
          range: new Range(i, 0, i, 0),
          renderOptions: {
            before: {
              contentText: info.author
                ? info.author.length > 20
                  ? `${info.author.slice(0, 19)}…`
                  : info.author
                : ""
            }
          }
        })
      );
      editor.setDecorations(authorDecoType, authorDecorations);
    }

    // Re-apply separator decorations
    const sepDecoType = session.decorationTypes.get("__sep__");
    if (sepDecoType) {
      const sepDecorations: DecorationOptions[] = blameData.map((_, i) => ({
        range: new Range(i, 0, i, 0),
        renderOptions: {
          before: {
            contentText: "\u2502"
          }
        }
      }));
      editor.setDecorations(sepDecoType, sepDecorations);
    }

    // Re-apply group shading (skipped for large files, as in applyDecorations)
    const stripeDecoType = session.decorationTypes.get("__stripe__");
    if (stripeDecoType) {
      const stripes: Range[] = [];
      let shaded = false;
      blameData.forEach((info, i) => {
        if (i > 0 && blameData[i - 1].revision !== info.revision) {
          shaded = !shaded;
        }
        if (shaded) {
          stripes.push(new Range(i, 0, i, 0));
        }
      });
      editor.setDecorations(stripeDecoType, stripes);
    }
  }

  /**
   * Create a hover message with command links.
   */
  private createHoverMessage(
    info: ISvnBlameInfo,
    session: BlameSession
  ): MarkdownString {
    const merged = this.withMessage(info, session);
    return createBlameHover(merged, {
      fileUri: session.fileUri,
      includeTraceLinks: true
    });
  }

  /** Copy of `info` with the cached commit message attached, if known. */
  private withMessage(
    info: ISvnBlameInfo,
    session: BlameSession
  ): ISvnBlameInfo {
    if (info.message !== undefined || !info.revision) {
      return info;
    }
    const repository = this._sourceControlManager.getRepository(
      session.fileUri
    );
    if (!repository) {
      return info;
    }
    const key = this.messageKey(repository, info.revision);
    const cached = this._messageCache.get(key);
    if (cached === undefined) {
      return info;
    }
    return { ...info, message: cached };
  }

  private messageKey(repository: Repository, revision: string): string {
    return `${repository.root}\u0000${revision}`;
  }

  /**
   * Fetch commit messages for the revisions in a blame session in one
   * `svn log` call and refresh the hover decorations when they arrive.
   *
   * Blame XML carries date and author but not the message; fetching one log
   * entry per line would be hundreds of calls for a large file, so all
   * distinct revisions are requested together and cached per repository.
   */
  private enrichMessages(session: BlameSession, repository: Repository): void {
    if (session.enriching) {
      return;
    }

    const revisions = new Set<string>();
    for (const info of session.blameData) {
      if (!info.revision) {
        continue;
      }
      const key = this.messageKey(repository, info.revision);
      if (!this._messageCache.has(key) && !this._messageFailures.has(key)) {
        revisions.add(info.revision);
      }
    }

    if (revisions.size === 0) {
      return;
    }

    session.enriching = true;
    const list = [...revisions];
    // `svn log` accepts repeated -r options; keep batches bounded for very
    // large histories.
    const batches: string[][] = [];
    for (let i = 0; i < list.length; i += 100) {
      batches.push(list.slice(i, i + 100));
    }

    (async () => {
      try {
        for (const batch of batches) {
          try {
            // Blame only knows the local file, but `svn log` needs the
            // repository root URL to return every revision's message (and to
            // reach revisions that no longer exist at HEAD).
            const entries = await repository.logRevisions(
              batch,
              repository.getRepositoryRoot() ?? undefined
            );
            const found = new Set<string>();
            for (const entry of entries) {
              this._messageCache.set(
                this.messageKey(repository, entry.revision),
                entry.msg ?? ""
              );
              found.add(entry.revision);
            }
            for (const revision of batch) {
              if (!found.has(revision)) {
                this._messageFailures.add(
                  this.messageKey(repository, revision)
                );
              }
            }
          } catch {
            for (const revision of batch) {
              this._messageFailures.add(this.messageKey(repository, revision));
            }
          }
        }
      } finally {
        session.enriching = false;
      }

      // Re-apply hover decorations so the message shows without waiting for
      // the user to switch tabs.
      for (const editor of window.visibleTextEditors) {
        if (this.getSessionForEditor(editor) === session) {
          this.reapplyDecorations(editor, session.blameData, session);
        }
      }
    })();
  }

  /**
   * Open the diff that a blame line's revision introduced (`svn diff -c REV`).
   * Invoked from the blame hover (and inline blame hover) via the trusted
   * `svn.blame.openRevisionDiff` command link.
   */
  public async openRevisionDiff(args?: {
    revision?: string;
    file?: string;
  }): Promise<void> {
    let revision = args?.revision;
    let fileUri: Uri | undefined = args?.file
      ? Uri.parse(args.file)
      : undefined;

    if (!revision) {
      const editor = window.activeTextEditor;
      if (!editor) {
        return;
      }
      const session = this.getSessionForEditor(editor);
      if (session) {
        const line = editor.selection.active.line;
        const info = session.blameData[line];
        revision = info?.revision;
        fileUri = fileUri ?? session.fileUri;
      }
    }

    if (!revision) {
      window.showInformationMessage(l10n.t("No revision info for this line."));
      return;
    }

    if (!fileUri) {
      fileUri = window.activeTextEditor?.document.uri;
    }
    if (!fileUri) {
      return;
    }

    const repository = this._sourceControlManager.getRepository(fileUri);
    if (!repository) {
      window.showWarningMessage(
        l10n.t("No SVN repository found for this file.")
      );
      return;
    }

    try {
      const parsed = repository
        .getPathNormalizer()
        .parse(fileUri.fsPath, ResourceKind.LocalFull);
      // `/trunk/src/a.ts`: the form `svn log -v` reports and `openEntryDiff`
      // expects. Derived from the file's remote URL so percent-encoded
      // characters (spaces, Chinese file names) decode to the real path.
      const repoRootPath = safeDecode(
        Uri.parse(repository.getRepositoryRoot() ?? "").path
      )
        .replace(/\\/g, "/")
        .replace(/\/+$/, "");
      const remotePath = safeDecode(parsed.remoteFullPath.path).replace(
        /\\/g,
        "/"
      );
      const normalizedRemote =
        process.platform === "win32" ? remotePath.toLowerCase() : remotePath;
      const normalizedRoot =
        process.platform === "win32"
          ? repoRootPath.toLowerCase()
          : repoRootPath;
      let repoRelative =
        normalizedRoot && normalizedRemote.startsWith(normalizedRoot)
          ? remotePath.slice(repoRootPath.length)
          : remotePath;
      if (!repoRelative.startsWith("/")) {
        repoRelative = "/" + repoRelative;
      }

      // `svn log -v` on the repository root returns the paths touched by
      // REV. Passing the repository-relative path as the log target does not
      // work: svn interprets `/trunk/a.ts` as an absolute filesystem path on
      // Windows (E155007) and cannot find files deleted at HEAD (E160013).
      const entries = await repository.logRevisions(
        [revision],
        repository.getRepositoryRoot() ?? undefined
      );
      const entry = entries.find(e => e.revision === revision);
      const changedPath = entry?.paths?.find((p: ISvnLogEntryPath) =>
        sameRepoPath(p._, repoRelative)
      );
      if (entry && entry.paths?.length && !changedPath) {
        window.showInformationMessage(
          l10n.t("No changes in r{0} for this file.", revision)
        );
        return;
      }
      const decodedPath = changedPath?._ ?? repoRelative;
      // `openEntryDiff` resolves the previous content through the path's own
      // history (handling files added in this revision with an empty side)
      // and opens a proper side-by-side diff editor.
      await openEntryDiff(
        repository,
        decodedPath,
        revision,
        changedPath?.action ?? "M"
      );
    } catch (error) {
      console.error("SVN: open revision diff failed", error);
      window.showErrorMessage(
        l10n.t(
          "Could not open the changes of r{0}: {1}",
          revision,
          error instanceof Error ? error.message : String(error)
        )
      );
    }
  }

  /**
   * Clear a specific blame session by document URI
   */
  private clearSession(docUriStr: string): void {
    const session = this._sessions.get(docUriStr);
    if (session) {
      for (const [, decorationType] of session.decorationTypes) {
        decorationType.dispose();
      }
      session.decorationTypes.clear();
      this._sessions.delete(docUriStr);
    }

    this.updateBlameContext();
  }

  /**
   * Clear all blame decorations
   */
  public clearBlame(): void {
    for (const [, session] of this._sessions) {
      for (const [, decorationType] of session.decorationTypes) {
        decorationType.dispose();
      }
      session.decorationTypes.clear();
    }
    this._sessions.clear();

    this.updateBlameContext();
  }

  private updateBlameContext(): void {
    const active = this._sessions.size > 0;
    commands.executeCommand("setContext", "svnBlameActive", active);
    if (!active) {
      commands.executeCommand("setContext", "svnBlameCurrentRevision", "");
    }
  }

  private onEditorChanged(): void {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (session) {
      // Always re-apply when switching back (VSCode may have lost decorations)
      this.applyDecorations(editor, session.blameData, session);
    } else {
      this.tryRestoreBlameSession(editor);
    }
  }

  private onVisibleEditorsChanged(): void {
    if (this._applying) {
      return;
    }

    for (const editor of window.visibleTextEditors) {
      const session = this.getSessionForEditor(editor);
      if (session) {
        // Always re-apply when becoming visible (VSCode may have lost decorations)
        this.applyDecorations(editor, session.blameData, session);
      } else {
        this.tryRestoreBlameSession(editor);
      }
    }
  }

  /**
   * Try to restore a blame session for an un-restored blame tab
   */
  private async tryRestoreBlameSession(editor: TextEditor): Promise<void> {
    const uri = editor.document.uri;
    if (uri.scheme !== "svn" || !uri.path.includes("(Blame")) {
      return;
    }

    const uriStr = uri.toString();
    // Skip if already has a session or is currently being restored
    if (this._sessions.has(uriStr) || this._restoring.has(uriStr)) {
      return;
    }

    this._restoring.add(uriStr);
    try {
      // Wait for SVN to be ready before attempting restore
      await this._sourceControlManager.isInitialized;

      // Double-check after await
      if (this._sessions.has(uriStr)) {
        return;
      }

      const params = fromSvnUri(uri);
      if (params.action !== SvnUriAction.SHOW) {
        return;
      }

      const fileUri = Uri.file(params.fsPath);
      const repository = this._sourceControlManager.getRepository(fileUri);
      if (!repository) {
        return;
      }

      const catRevision = params.extra?.ref;
      let blameRevision: string | undefined;
      if (catRevision) {
        blameRevision = `1:${catRevision}`;
      }

      const blameData = await repository.blame(fileUri, blameRevision);

      // Triple-check after await
      if (this._sessions.has(uriStr)) {
        return;
      }

      const session: BlameSession = {
        documentUri: uri,
        blameData,
        decorationTypes: new Map(),
        fileUri,
        revision: blameRevision,
        ready: false
      };
      this._sessions.set(uriStr, session);

      this.applyDecorations(editor, blameData, session);
      this.enrichMessages(session, repository);
      commands.executeCommand("setContext", "svnBlameActive", true);
    } catch {
      // Silently skip tabs that can't be restored
    } finally {
      this._restoring.delete(uriStr);
    }
  }

  public get isBlameActive(): boolean {
    return this._sessions.size > 0;
  }

  public get activeSession(): BlameSession | undefined {
    const editor = window.activeTextEditor;
    if (!editor) {
      return undefined;
    }
    return this.getSessionForEditor(editor);
  }

  public dispose(): void {
    this.clearBlame();
    this._disposables.forEach(d => d.dispose());
    this._disposables = [];
  }
}
