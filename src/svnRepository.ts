import * as path from "path";
import * as cp from "child_process";
import * as tmp from "tmp";
import { l10n, Uri, workspace } from "vscode";
import {
  ConstructorPolicy,
  ICpOptions,
  IExecutionResult,
  IFileStatus,
  ISvnInfo,
  ISvnLogEntry,
  Status,
  SvnDepth,
  ISvnPathChange,
  ISvnPath,
  ISvnListItem,
  SvnKindType,
  ISvnBlameInfo,
  ISvnTextConflictInputs
} from "./common/types";
import { sequentialize } from "./decorators";
import * as encodeUtil from "./encoding";
import { exists, writeFile, stat, readdir } from "./fs";
import { getBranchName } from "./helpers/branch";
import { configuration } from "./helpers/configuration";
import { getSvnTimeout } from "./helpers/timeouts";
import { runHook, runPostHook } from "./helpers/hooks";
import { getTextConflictInputs, parseInfoXml } from "./parser/infoParser";
import { parseSvnList } from "./parser/listParser";
import { parseSvnLog } from "./parser/logParser";
import { parseStatusXml } from "./parser/statusParser";
import { Svn, BufferResult } from "./svn";
import SvnError from "./svnError";
import {
  fixPathSeparator,
  fixPegRevision,
  isDescendant,
  normalizePath,
  unwrap
} from "./util";
import * as xml2js from "xml2js";
import { xml2jsParseSettings } from "./common/constants";
import { matchAll } from "./util/globMatch";
import { parseDiffXml } from "./parser/diffParser";

const URL_TARGET_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

function isUrlTarget(file: string): boolean {
  return URL_TARGET_PATTERN.test(file);
}

function isWorkingCopyKeyword(revision: string): boolean {
  return ["BASE", "COMMITTED", "PREV"].includes(revision.toUpperCase());
}

/**
 * Percent-encode one path segment of a repository URL. A Windows drive
 * segment (`C:` in `file:///C:/...`) is kept verbatim: encoding the colon can
 * make SVN treat the URL as a different repository on a lower-case drive.
 */
function encodeUrlSegment(segment: string, alreadyEncoded: boolean): string {
  if (segment === "") {
    return "";
  }
  if (/^[A-Za-z]:$/.test(segment)) {
    return segment;
  }
  let decoded = segment;
  if (alreadyEncoded) {
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // A malformed `%` sequence is a literal character in the file name.
    }
  }
  return encodeURIComponent(decoded);
}

/**
 * Re-encode a repository URL string. `rawUrl` is already percent-encoded (it
 * comes from `svn info` or a URI string), so each segment is decoded once
 * before encoding: this turns a literal `%20` in a file name (`%2520` in the
 * URL) back into `%2520`, while spaces, `@` and `#` are encoded the way SVN
 * expects (`@` must not be left raw, or SVN splits it off as a peg revision).
 */
function encodeUrlString(rawUrl: string): string {
  const match = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*)(.*)$/);
  if (!match) {
    return rawUrl;
  }
  const prefix = match[1];
  const segments = match[2]
    .split("/")
    .map(segment => encodeUrlSegment(segment, true));
  return prefix + segments.join("/");
}

/**
 * Encode a `Uri` that represents a repository URL. `Uri.path` is already
 * decoded by VS Code, so segments are encoded without decoding again (a file
 * name containing a literal `%20` stays `%2520`).
 */
export function encodeUriAsUrl(uri: Uri): string {
  const prefix = `${uri.scheme}://${uri.authority}`;
  // `Uri.parse` splits a raw `#` or `?` in a file name off as fragment/query.
  // `SvnRI.remoteFullPath` is built by concatenating a repository root with
  // a `svn log` path, so such a file name arrives split and belongs back in
  // the path before encoding.
  const rawPath =
    uri.path +
    (uri.query ? `?${uri.query}` : "") +
    (uri.fragment ? `#${uri.fragment}` : "");
  const segments = rawPath
    .split("/")
    .map(segment => encodeUrlSegment(segment, false));
  return prefix + segments.join("/");
}

function encodeRelativePath(relative: string): string {
  return relative
    .replace(/\\/g, "/")
    .split("/")
    .map(segment => encodeUrlSegment(segment, false))
    .join("/");
}

function appendUrlPeg(url: string, peg: string): string {
  return `${url}@${peg}`;
}

/**
 * True when SVN could not find the path at the requested revision/URL, which
 * is the only case worth retrying through the local working-copy path (SVN
 * follows an uncommitted move there). Auth, lock and timeout failures must
 * surface as-is.
 */
function isPathNotFoundError(stderr: string | undefined): boolean {
  if (!stderr) {
    return false;
  }
  return /W160013|E160013|E195012|W155010|E155010|E200009/.test(stderr);
}

/**
 * Peg revisions to try for a repository URL. A range (`1:3`) is resolved
 * against its end first, then its start: a file deleted at the end of the
 * range still exists at the start. An empty peg revision means HEAD and is
 * always written explicitly (`@HEAD`) so a literal `@` in the path cannot be
 * parsed as the peg separator.
 */
function urlPegs(revision?: string): string[] {
  if (!revision) {
    return ["HEAD"];
  }
  if (isWorkingCopyKeyword(revision)) {
    // Working-copy keywords are invalid for a URL; let SVN report the same
    // keyword error while still guarding the path with a valid peg.
    return ["HEAD"];
  }
  const parts = revision
    .split(":")
    .map(part => part.trim())
    .filter(Boolean);
  const pegs: string[] = [];
  const add = (peg: string) => {
    if (peg && !pegs.includes(peg)) {
      pegs.push(peg);
    }
  };
  if (parts.length > 1) {
    add(parts[parts.length - 1]);
    add(parts[0]);
    add("HEAD");
  } else if (parts.length === 1) {
    add(parts[0]);
  } else {
    add("HEAD");
  }
  return pegs;
}

interface IResolvedTarget {
  uri: Uri;
  kind: "child" | "local" | "url";
  /** Local path/relative path SVN can read, with `@` protected. */
  localTarget?: string;
  /** Unmodified working-copy relative path for URL construction. */
  relativePath?: string;
  /** Encoded repository URL without a peg revision. */
  encodedUrl?: string;
  documentPath?: string;
}

export class Repository {
  private _infoCache: {
    [index: string]: ISvnInfo;
  } = {};
  private _info?: ISvnInfo;

  public username?: string;
  public password?: string;

  constructor(
    private svn: Svn,
    public root: string,
    public workspaceRoot: string,
    policy: ConstructorPolicy
  ) {
    if (policy === ConstructorPolicy.LateInit) {
      return (async (): Promise<Repository> => {
        return this;
      })() as unknown as Repository;
    }
    return (async (): Promise<Repository> => {
      await this.updateInfo();
      return this;
    })() as unknown as Repository;
  }

  public async updateInfo() {
    const result = await this.exec([
      "info",
      "--xml",
      fixPegRevision(this.workspaceRoot ? this.workspaceRoot : this.root)
    ]);

    const parsed = await parseInfoXml(result.stdout);
    this._info = parsed;
    this._infoCache[""] = parsed;
  }

  public async exec(
    args: string[],
    options: ICpOptions = {}
  ): Promise<IExecutionResult> {
    options.username = this.username;
    options.password = this.password;

    return this.svn.exec(this.workspaceRoot, args, options);
  }

  public async execBuffer(
    args: string[],
    options: ICpOptions = {}
  ): Promise<BufferResult> {
    options.username = this.username;
    options.password = this.password;

    return this.svn.execBuffer(this.workspaceRoot, args, options);
  }

  public removeAbsolutePath(file: string) {
    return fixPegRevision(this.relativeTarget(file));
  }

  private relativeTarget(file: string) {
    file = fixPathSeparator(file);

    file = path.relative(this.workspaceRoot, file);

    if (file === "") return ".";
    // -q 等文件名会被解析成选项，丢失唯一目标时 SVN 还会默认操作当前目录。
    // exec 会在目标后追加通用参数，因此不能在此插入选项结束符 --。
    if (file.startsWith("-") || file.startsWith(`^${path.sep}`)) {
      file = `.${path.sep}${file}`;
    }
    return file;
  }

  public async getStatus(params: {
    includeIgnored?: boolean;
    includeExternals?: boolean;
    checkRemoteChanges?: boolean;
  }): Promise<IFileStatus[]> {
    params = Object.assign(
      {},
      {
        includeIgnored: false,
        includeExternals: true,
        checkRemoteChanges: false
      },
      params
    );

    const args = ["stat", "--xml"];

    if (params.includeIgnored) {
      args.push("--no-ignore");
    }
    if (!params.includeExternals) {
      args.push("--ignore-externals");
    }
    if (params.checkRemoteChanges) {
      args.push("--show-updates");
    }

    // A status scan drives the SCM view: if its process hangs (a working copy
    // lock held elsewhere, or `--show-updates` against an unreachable server),
    // the operation never ends and automatic refresh stops for the session.
    // The timeout comes from the "status" category (svn.timeout.status, or
    // svn.timeout.network with --show-updates): a plain `status` scan is local,
    // while `--show-updates` talks to the repository server.
    const timeoutKind = params.checkRemoteChanges ? "network" : "status";
    const result = await this.exec(args, {
      timeout: getSvnTimeout(timeoutKind)
    });

    const status: IFileStatus[] = await parseStatusXml(result.stdout);

    for (const s of status) {
      if (s.status === Status.EXTERNAL) {
        try {
          const info = await this.getInfo(s.path);
          s.repositoryUuid = info.repository.uuid;
        } catch (error) {
          console.error(error);
        }
      }
    }

    return status;
  }

  /**
   * Live recursive status of specific working-copy targets
   * (`--depth infinity --no-ignore`), with move/rename paths resolved to
   * workspace-relative form and the deleted side of a moved entry kept.
   *
   * Used by Explorer context-menu commands instead of the cached SCM model,
   * which can hide unversioned entries, lags behind edits, and only lists
   * paths in a different shape than `svn status` needs. Folders are scanned
   * recursively so every changed child (including unversioned ones) is
   * available; the SCM model's `hideUnversioned` setting must not hide
   * targets the user explicitly selected in the Explorer.
   */
  public async getStatusForPaths(
    paths: string[],
    depth: "empty" | "infinity" = "infinity"
  ): Promise<IFileStatus[]> {
    if (!paths || paths.length === 0) {
      return [];
    }

    const targets = [
      ...new Set(paths.map(file => this.removeAbsolutePath(file)))
    ];
    const result = await this.exec(
      ["status", "--xml", "--depth", depth, "--no-ignore", ...targets],
      { timeout: getSvnTimeout("status") }
    );

    return parseStatusXml(result.stdout, {
      keepMovedDeleted: true,
      resolveMovedPaths: true,
      workspaceRoot: this.workspaceRoot
    });
  }

  public get info(): ISvnInfo {
    return unwrap(this._info);
  }

  /**
   * Drop the cached `svn info`.
   *
   * With a `file`, only that path's entry is cleared. With no argument the
   * *whole* cache goes: the previous `delete this._infoCache[""]` only ever
   * removed the working-copy-root entry, so after an update or a commit every
   * file kept reporting its pre-operation revision for up to two minutes.
   */
  public resetInfoCache(file?: string) {
    if (file === undefined) {
      this._infoCache = {};
      return;
    }

    // `getInfo` stores under the separator-normalised path; deleting the raw
    // form would leave the entry in place for a path written with another
    // separator style.
    delete this._infoCache[file];
    delete this._infoCache[fixPathSeparator(file)];
  }

  @sequentialize
  public async getInfo(
    file: string = "",
    revision?: string,
    skipCache: boolean = false,
    isUrl: boolean = false
  ): Promise<ISvnInfo> {
    let cacheKey = file;
    if (file) {
      // ^/ 是 SVN 相对仓库 URL，Windows 也必须保留正斜杠。
      if (!isUrl && !file.startsWith("^/")) {
        file = fixPathSeparator(file);
      }
      cacheKey = file;
    }

    if (!skipCache && this._infoCache[cacheKey]) {
      return this._infoCache[cacheKey];
    }

    const args = ["info", "--xml"];

    if (revision) {
      args.push("-r", revision);
    }

    if (file) {
      args.push(file);
    }

    const result = await this.exec(args);
    const parsed = await parseInfoXml(result.stdout);

    this._infoCache[cacheKey] = parsed;

    // The working copy's own `svn info` is also the repository state the
    // status bar and branch display read. After update/commit the cache is
    // reset, so refresh `_info` too; otherwise `svnInfo.revision` stayed at
    // the revision captured when the repository was opened.
    if (cacheKey === "" && !revision && !isUrl) {
      this._info = parsed;
    }

    // Cache for 2 minutes
    setTimeout(
      () => {
        this.resetInfoCache(cacheKey);
      },
      2 * 60 * 1000
    );

    return parsed;
  }

  /**
   * Get the last changed revision number in the working copy.
   * Uses `svnversion -c` which outputs last committed (changed) revisions,
   * e.g. "4123:4168MS". This ensures the returned revision exists in `svn log`
   * output for the current directory, even when the working copy has been
   * updated to a HEAD revision that didn't modify files under this directory.
   */
  public async getMaxRevision(): Promise<string> {
    const svnversionExe =
      process.platform === "win32" ? "svnversion.exe" : "svnversion";

    // Some distributions (e.g. SlikSVN minimal) do not ship svnversion next to
    // svn.exe. Try the sibling path first, then fall back to PATH lookup.
    const candidates = [
      path.join(path.dirname(this.svn.svnPath), svnversionExe),
      svnversionExe
    ];

    for (const svnversionPath of candidates) {
      try {
        const output = await new Promise<string>((resolve, reject) => {
          cp.execFile(
            svnversionPath,
            ["-c", this.workspaceRoot],
            {
              encoding: "utf8",
              timeout: getSvnTimeout("local")
            },
            (err, stdout) => {
              if (err) {
                reject(err);
              } else {
                resolve(stdout);
              }
            }
          );
        });

        // Parse output like "4123:4168MS", "4168M", "4123", etc.
        // Extract all numbers and take the max
        const numbers = output.match(/\d+/g);
        if (numbers && numbers.length > 0) {
          return String(Math.max(...numbers.map(Number)));
        }
      } catch {
        // Try next candidate
      }
    }

    // Fallback to single info revision
    const info = await this.getInfo();
    return info.revision;
  }

  public async getChanges(): Promise<ISvnPathChange[]> {
    // First, check to see if this branch was copied from somewhere.
    let args = [
      "log",
      "-r1:HEAD",
      "--limit=1",
      "--stop-on-copy",
      "--xml",
      "--with-all-revprops",
      "--verbose"
    ];
    let result = await this.exec(args);
    const entries = await parseSvnLog(result.stdout);

    if (entries.length === 0 || entries[0].paths.length === 0) {
      return [];
    }

    const copyCommitPath = entries[0].paths[0];

    if (
      typeof copyCommitPath.copyfromRev === "undefined" ||
      typeof copyCommitPath.copyfromPath === "undefined" ||
      typeof copyCommitPath._ === "undefined" ||
      copyCommitPath.copyfromRev.trim().length === 0 ||
      copyCommitPath.copyfromPath.trim().length === 0 ||
      copyCommitPath._.trim().length === 0
    ) {
      return [];
    }

    const copyFromPath = copyCommitPath.copyfromPath;
    const copyFromRev = copyCommitPath.copyfromRev;
    const copyToPath = copyCommitPath._;
    const copyFromUrl = this.info.repository.root + copyFromPath;
    const copyToUrl = this.info.repository.root + copyToPath;

    // Get last merge revision from path that this branch was copied from.
    args = ["mergeinfo", "--show-revs=merged", copyFromUrl, copyToUrl];
    result = await this.exec(args);
    const revisions = result.stdout.trim().split("\n");
    let latestMergedRevision: string = "";

    if (revisions.length) {
      latestMergedRevision = revisions[revisions.length - 1];
    }

    if (latestMergedRevision.trim().length === 0) {
      latestMergedRevision = copyFromRev;
    }

    // Now, diff the source branch at the latest merged revision with the current branch's revision
    const info = await this.getInfo(copyToUrl, undefined, true, true);
    args = [
      "diff",
      `${copyFromUrl}@${latestMergedRevision}`,
      copyToUrl,
      "--ignore-properties",
      "--xml",
      "--summarize"
    ];
    result = await this.exec(args);
    let paths: ISvnPath[];
    try {
      paths = await parseDiffXml(result.stdout);
    } catch {
      return [];
    }

    const changes: ISvnPathChange[] = [];

    // Now, we have all the files that this branch changed.
    for (const path of paths) {
      changes.push({
        oldPath: Uri.parse(path._),
        newPath: Uri.parse(path._.replace(copyFromUrl, copyToUrl)),
        oldRevision: latestMergedRevision.replace("r", ""),
        newRevision: info.revision,
        item: path.item,
        props: path.props,
        kind: path.kind,
        repo: Uri.parse(this.info.repository.root),
        localPath: Uri.parse(path._.replace(copyFromUrl, ""))
      });
    }

    return changes;
  }

  /**
   * Classify a `cat`/`blame` target into a working-copy child, an external
   * local path, or a repository URL, and build the strings SVN needs.
   *
   * A `file:` `Uri` that is not inside the working copy is a repository URL
   * (`SvnRI.remoteFullPath` for a local `file://` repository); `blame` keeps
   * treating such a `Uri` as a local path because its callers always pass
   * working-copy files.
   */
  private resolveTarget(
    file: string | Uri,
    fileUriOutsideWorkspaceIsLocal: boolean
  ): IResolvedTarget {
    if (file instanceof Uri) {
      if (file.scheme === "file") {
        if (isDescendant(this.workspaceRoot, file.fsPath)) {
          return this.childTarget(file, file.fsPath);
        }
        if (fileUriOutsideWorkspaceIsLocal) {
          return {
            uri: file,
            kind: "local",
            localTarget: fixPegRevision(file.fsPath),
            documentPath: file.fsPath
          };
        }
        return {
          uri: file,
          kind: "url",
          encodedUrl: encodeUriAsUrl(file)
        };
      }
      return {
        uri: file,
        kind: "url",
        encodedUrl: encodeUriAsUrl(file)
      };
    }

    if (isUrlTarget(file)) {
      return {
        uri: Uri.parse(file, true),
        kind: "url",
        encodedUrl: encodeUrlString(file)
      };
    }

    const uri = Uri.file(file);
    const localPath = fixPathSeparator(file);
    if (this.workspaceRoot && isDescendant(this.workspaceRoot, localPath)) {
      return this.childTarget(uri, localPath);
    }
    return {
      uri,
      kind: "local",
      localTarget: fixPegRevision(localPath),
      documentPath: uri.fsPath
    };
  }

  private childTarget(uri: Uri, localPath: string): IResolvedTarget {
    const relative = this.workspaceRelativePath(localPath);
    return {
      uri,
      kind: "child",
      relativePath: relative,
      localTarget:
        relative !== undefined
          ? fixPegRevision(relative)
          : this.removeAbsolutePath(localPath),
      documentPath: uri.fsPath
    };
  }

  private workspaceRelativePath(filePath: string): string | undefined {
    const relative = path.relative(this.workspaceRoot, filePath);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return undefined;
    }
    return relative;
  }

  private async branchUrlBase(
    relative: string | undefined
  ): Promise<string | undefined> {
    if (!relative) {
      return undefined;
    }
    let branchUrl: string | undefined;
    try {
      branchUrl = (await this.getInfo())?.url;
    } catch {
      branchUrl = undefined;
    }
    if (!branchUrl) {
      return undefined;
    }
    return `${branchUrl.replace(/\/+$/, "")}/${encodeRelativePath(relative)}`;
  }

  /**
   * Build the primary `svn cat` target and, for a working-copy child read at
   * a historical revision, a local fallback.
   *
   * - `BASE` / `COMMITTED` / `PREV` are working-copy keywords; SVN rejects
   *   them on a URL (E195002), so they keep the relative local path.
   * - Historical revisions are read through the branch URL with a peg
   *   revision. A deleted or renamed path no longer exists in the working
   *   copy, and without a peg SVN looks it up at HEAD (`W160013`). Each path
   *   segment is percent-encoded separately so spaces, `@`, `#` and literal
   *   `%20` file names all survive.
   * - A moved-but-uncommitted path does not exist in the repository at the
   *   new location yet; the caller retries the local relative path with `-r`
   *   (SVN follows the move history through the working copy).
   */
  private async catTarget(
    file: string | Uri,
    revision?: string
  ): Promise<{
    target: string;
    fallbackTarget?: string;
    uri: Uri;
    documentPath?: string;
  }> {
    const resolved = this.resolveTarget(file, false);
    if (resolved.kind === "url") {
      return {
        target: appendUrlPeg(resolved.encodedUrl!, urlPegs(revision)[0]),
        uri: resolved.uri
      };
    }
    if (resolved.kind === "local") {
      return {
        target: resolved.localTarget!,
        uri: resolved.uri,
        documentPath: resolved.documentPath
      };
    }

    if (revision === undefined || isWorkingCopyKeyword(revision)) {
      return {
        target: resolved.localTarget!,
        uri: resolved.uri,
        documentPath: resolved.documentPath
      };
    }

    const base = await this.branchUrlBase(resolved.relativePath);
    if (base) {
      return {
        target: appendUrlPeg(base, urlPegs(revision)[0]),
        fallbackTarget: resolved.localTarget,
        uri: resolved.uri,
        documentPath: resolved.documentPath
      };
    }
    return {
      target: resolved.localTarget!,
      uri: resolved.uri,
      documentPath: resolved.documentPath
    };
  }

  /**
   * Candidate `svn blame` targets, most specific URL first. A committed
   * delete/rename is only visible through a URL pegged at a revision where
   * the path still existed; an uncommitted move (or a locally replaced file)
   * is the opposite, needing the local working-copy path or the URL at HEAD.
   */
  private async blameTargets(
    file: string | Uri,
    revision?: string
  ): Promise<string[]> {
    const resolved = this.resolveTarget(file, true);
    if (resolved.kind === "url") {
      const base = resolved.encodedUrl!;
      return urlPegs(revision).map(peg => appendUrlPeg(base, peg));
    }
    if (resolved.kind === "local") {
      return [resolved.localTarget!];
    }

    const targets: string[] = [];
    const add = (target: string | undefined) => {
      if (target && !targets.includes(target)) {
        targets.push(target);
      }
    };

    if (revision === undefined || isWorkingCopyKeyword(revision)) {
      add(resolved.localTarget);
      if (revision === undefined) {
        const base = await this.branchUrlBase(resolved.relativePath);
        if (base) {
          // A locally replaced file has no pristine version; blame at HEAD
          // still describes the last committed content.
          add(appendUrlPeg(base, "HEAD"));
        }
      }
      return targets;
    }

    const base = await this.branchUrlBase(resolved.relativePath);
    if (base) {
      for (const peg of urlPegs(revision)) {
        add(appendUrlPeg(base, peg));
      }
    }
    add(resolved.localTarget);
    return targets;
  }

  public async show(file: string | Uri, revision?: string): Promise<string> {
    const args = ["cat"];
    const { target, fallbackTarget, uri, documentPath } = await this.catTarget(
      file,
      revision
    );

    if (revision) {
      args.push("-r", revision);
    }
    args.push(target);

    /**
     * ENCODE DETECTION
     * if TextDocuments exists and autoGuessEncoding is true,
     * try detect current encoding of content
     */
    const configs = workspace.getConfiguration("files", uri);

    // Only an explicitly configured encoding counts: the setting's default is
    // `utf8`, and reading it plainly always returns that, which would skip the
    // detection below entirely (a GBK file opened as mojibake).
    let encoding: string | undefined | null =
      encodeUtil.configuredEncoding(uri);
    let autoGuessEncoding: boolean = configs.get<boolean>(
      "autoGuessEncoding",
      false
    );

    const textDocument = documentPath
      ? workspace.textDocuments.find(
          doc => normalizePath(doc.uri.fsPath) === normalizePath(documentPath)
        )
      : undefined;

    if (textDocument) {
      // A language-specific `[lang].files.encoding` overrides the general one
      // for this document. Read it through `inspect` like the general value,
      // so the editor's default is not taken for a user choice.
      const languageConfigs = workspace.getConfiguration(
        `[${textDocument.languageId}]`,
        uri
      );
      const languageInspected = languageConfigs.inspect<string>("encoding");
      const languageValue =
        languageInspected?.workspaceLanguageValue ??
        languageInspected?.workspaceFolderLanguageValue ??
        languageInspected?.globalLanguageValue ??
        languageInspected?.workspaceValue ??
        languageInspected?.workspaceFolderValue ??
        languageInspected?.globalValue;
      if (languageValue !== undefined) {
        encoding = languageValue;
      }
      if (languageConfigs.inspect<boolean>("autoGuessEncoding") !== undefined) {
        autoGuessEncoding = languageConfigs.get<boolean>(
          "autoGuessEncoding",
          false
        );
      }

      if (autoGuessEncoding) {
        // The `getText` return a `utf-8` string
        const buffer = Buffer.from(textDocument.getText(), "utf-8");
        const detectedEncoding = encodeUtil.detectEncoding(buffer);
        if (detectedEncoding) {
          encoding = detectedEncoding;
        }
      }
    } else {
      const svnEncoding: string | undefined =
        configuration.get<string>("default.encoding");
      if (svnEncoding) {
        encoding = svnEncoding;
      }
    }

    const experimental = configuration.get<boolean>(
      "experimental.detect_encoding",
      false
    );
    if (experimental) {
      encoding = null;
    }

    let result;
    try {
      result = await this.exec(args, { encoding });
    } catch (error) {
      if (
        fallbackTarget === undefined ||
        !isPathNotFoundError(error instanceof SvnError ? error.stderr : "")
      ) {
        throw error;
      }
      // The URL could not resolve the path at this revision (for example a
      // moved-but-uncommitted file at its new location). The local working
      // copy follows move history through `-r`, so retry there.
      result = await this.exec(
        [args[0], ...args.slice(1, -1), fallbackTarget],
        { encoding }
      );
    }

    return result.stdout;
  }

  /**
   * Execute svn blame (annotate) on a file.
   * Returns an array of per-line blame information.
   */
  public async blame(
    file: string | Uri,
    revision?: string,
    force: boolean = false
  ): Promise<ISvnBlameInfo[]> {
    const args = ["blame", "--xml"];

    if (force) {
      args.push("--force");
    }
    if (revision) {
      args.push("-r", revision);
    }

    const targets = await this.blameTargets(file, revision);
    let lastError: unknown;

    for (const target of targets) {
      let result;
      try {
        result = await this.exec([...args, target]);
      } catch (error) {
        lastError = error;
        continue;
      }

      const blame = await this.parseBlameXml(result.stdout);

      // `svn blame` skips binary files unless --force is given, printing only
      // a warning to stderr and an empty XML document on stdout. Retrying with
      // --force makes blame (and the inline blame status bar) usable on binary
      // or misdetected files instead of silently coming back empty.
      if (
        blame.length === 0 &&
        !force &&
        /Skipping binary file/i.test(result.stderr || "")
      ) {
        return this.blame(file, revision, true);
      }

      return blame;
    }

    if (lastError) {
      throw lastError;
    }
    return [];
  }

  /**
   * Parse `svn blame --xml`.
   *
   * XML carries the commit date and message links that the plain-text format
   * makes awkward to split (author names and dates contain spaces). Every
   * `<entry line-number=...>` becomes one array slot; a line without a
   * committed revision (local edit) has no `<commit>` child.
   */
  private async parseBlameXml(output: string): Promise<ISvnBlameInfo[]> {
    if (!output || !output.includes("<blame")) {
      return [];
    }

    try {
      const xml: any = await new Promise((resolve, reject) => {
        xml2js.parseString(output, xml2jsParseSettings, (err, result) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(result);
        });
      });

      const targets = Array.isArray(xml?.target)
        ? xml.target
        : xml?.target
          ? [xml.target]
          : [];
      if (targets.length === 0) {
        return [];
      }

      const target = targets[0];
      const entries = Array.isArray(target.entry)
        ? target.entry
        : target.entry
          ? [target.entry]
          : [];
      const result: ISvnBlameInfo[] = [];
      for (const entry of entries) {
        const commit = Array.isArray(entry?.commit)
          ? entry.commit[0]
          : entry?.commit;
        const info: ISvnBlameInfo =
          !commit || !commit.revision
            ? { revision: undefined, author: undefined }
            : {
                revision: String(commit.revision),
                author: commit.author ? String(commit.author) : undefined,
                date: commit.date ? String(commit.date) : undefined
              };

        // Keep the array index aligned with the source line number: the XML
        // attributes `line-number` start at 1, and a target can theoretically
        // omit entries, which must not shift every following line.
        const lineNumber = Number(entry?.lineNumber);
        if (Number.isInteger(lineNumber) && lineNumber >= 1) {
          const index = lineNumber - 1;
          while (result.length < index) {
            result.push({ revision: undefined, author: undefined });
          }
          result[index] = info;
        } else {
          result.push(info);
        }
      }

      return result;
    } catch {
      return [];
    }
  }

  /**
   * Fetch log metadata (date + message) for several revisions in one call.
   * Used to enrich blame hover without one `svn log` per line.
   */
  public async logRevisions(
    revisions: string[],
    target?: string | Uri
  ): Promise<ISvnLogEntry[]> {
    const unique = [...new Set(revisions.filter(r => /^\d+$/.test(r)))];
    if (unique.length === 0) {
      return [];
    }

    const args = ["log", "--xml", "-v"];
    for (const revision of unique) {
      args.push("-r", revision);
    }
    if (target !== undefined) {
      args.push(
        fixPegRevision(target instanceof Uri ? target.toString(true) : target)
      );
    }

    const result = await this.exec(args);
    return parseSvnLog(result.stdout);
  }

  public async showBuffer(
    file: string | Uri,
    revision?: string
  ): Promise<Buffer> {
    const args = ["cat"];
    const { target, fallbackTarget } = await this.catTarget(file, revision);

    if (revision) {
      args.push("-r", revision);
    }
    args.push(target);

    let result = await this.execBuffer(args);
    if (
      result.exitCode !== 0 &&
      fallbackTarget !== undefined &&
      isPathNotFoundError(result.stderr)
    ) {
      result = await this.execBuffer([
        args[0],
        ...args.slice(1, -1),
        fallbackTarget
      ]);
    }

    // `execBuffer` does not reject on a non-zero exit, so a failed `svn cat`
    // would otherwise look like a successful read of empty output.
    if (result.exitCode !== 0) {
      throw new SvnError({
        message: "Failed to execute svn cat",
        stderr: result.stderr,
        stderrFormated: result.stderr.replace(/^svn: E\d+: +/gm, ""),
        exitCode: result.exitCode,
        svnCommand: "cat"
      });
    }

    return result.stdout;
  }

  public async commitFiles(
    message: string,
    files: string[],
    signal?: AbortSignal
  ) {
    // A failing preCommit hook must abort the commit: the hook is the user's
    // gate (lint, tests, policy checks), and committing anyway would defeat
    // its purpose. HookError propagates up to the command handler.
    await runHook("pre", "commit", files, this.workspaceRoot, this.svn.svnPath);
    const relativeFiles = files.map(file => this.removeAbsolutePath(file));

    const args = ["commit", ...relativeFiles];

    if (await exists(path.join(this.workspaceRoot, message))) {
      args.push("--force-log");
    }

    let tmpFile: tmp.FileResult | undefined;

    /**
     * For message with line break or non:
     * \x00-\x7F -> ASCII
     * \x80-\xFF -> Latin
     * Use a file for commit message
     */
    if (/\n|[^\x00-\x7F\x80-\xFF]/.test(message)) {
      tmp.setGracefulCleanup();

      tmpFile = tmp.fileSync({
        prefix: "svn-commit-message-"
      });

      await writeFile(tmpFile.name, message, "utf-8");

      args.push("-F", tmpFile.name);
      args.push("--encoding", "UTF-8");
    } else {
      args.push("-m", message);
    }

    // Prevents commit the files inside the folder
    args.push("--depth", "empty");

    try {
      // Cancelling is safe even mid-commit: the server applies a commit as
      // one transaction, so a killed client means no commit at all rather
      // than a half-committed one.
      const result = await this.exec(args, { signal });

      // A successful commit moves every committed path to a new revision, so
      // the cached `svn info` is stale from here on. Without this the next
      // `getInfo` (a permalink, a log refresh) reports the pre-commit
      // revision for the rest of the session.
      this.resetInfoCache();

      await runPostHook("commit", files, this.workspaceRoot, this.svn.svnPath);
      const revision = result.stdout.match(
        /^Committed revision (\d+)\./im
      )?.[1];
      if (!revision) return result.stdout;

      // 统计 SVN 实际报出的路径（包括目录和替换），不把选中数当作提交结果。
      const count =
        result.stdout.match(/^(?:Sending|Adding|Deleting|Replacing)[ \t]+/gm)
          ?.length ?? 0;
      if (!count) return l10n.t("Committed revision {0}.", revision);
      return count === 1
        ? l10n.t("1 path committed: revision {0}.", revision)
        : l10n.t("{0} paths committed: revision {1}.", count, revision);
    } finally {
      // Always clean up the temp file, even when svn commit fails: a leftover
      // file in %TEMP% would accumulate over failed commits.
      if (tmpFile) {
        tmpFile.removeCallback();
      }
    }
  }

  public async addFilesByIgnore(files: string[], ignoreList: string[]) {
    const allFiles = async (file: string): Promise<string[]> => {
      if ((await stat(file)).isDirectory()) {
        return (
          await Promise.all(
            (await readdir(file)).map(subfile => {
              const abspath = path.resolve(file + path.sep + subfile);
              const relpath = this.removeAbsolutePath(abspath);
              if (
                !matchAll(path.sep + relpath, ignoreList, {
                  dot: true,
                  matchBase: true
                })
              ) {
                return allFiles(abspath);
              }
              return [];
            })
          )
        ).reduce<string[]>((acc, cur) => acc.concat(cur), [file]);
      }
      return [file];
    };
    files = (await Promise.all(files.map(file => allFiles(file)))).flat();
    files = files.map(file => this.removeAbsolutePath(file));
    return this.exec(["add", "--depth=empty", ...files]);
  }

  public async addFiles(files: string[]) {
    await runHook("pre", "add", files, this.workspaceRoot, this.svn.svnPath);
    const ignoreList = configuration.get<string[]>("sourceControl.ignore");
    let result;
    if (ignoreList.length > 0) {
      result = await this.addFilesByIgnore(files, ignoreList);
    } else {
      const relativeFiles = files.map(file => this.removeAbsolutePath(file));
      result = await this.exec(["add", ...relativeFiles]);
    }
    await runPostHook("add", files, this.workspaceRoot, this.svn.svnPath);
    return result;
  }

  public addChangelist(files: string[], changelist: string) {
    files = files.map(file => this.removeAbsolutePath(file));
    return this.exec(["changelist", changelist, ...files]);
  }

  public removeChangelist(files: string[]) {
    files = files.map(file => this.removeAbsolutePath(file));
    return this.exec(["changelist", "--remove", ...files]);
  }

  public async getCurrentBranch(): Promise<string> {
    const info = await this.getInfo();

    const branch = getBranchName(info.url);

    if (branch) {
      const showFullName = configuration.get<boolean>("layout.showFullName");
      if (showFullName) {
        return branch.path;
      } else {
        return branch.name;
      }
    }

    return "";
  }

  public async getRepositoryUuid(): Promise<string> {
    const info = await this.getInfo();

    return info.repository.uuid;
  }

  public async getRepoUrl() {
    const info = await this.getInfo();

    const branch = getBranchName(info.url);

    if (!branch) {
      return info.repository.root;
    }

    const regex = new RegExp(branch.path + "$");

    return info.url.replace(regex, "").replace(/\/$/, "");
  }

  /**
   * Branches of this repository according to the configured layout regexes
   * (`layout.trunkRegex` / `layout.branchesRegex` / `layout.tagsRegex`).
   *
   * Walks the repository tree from the repository root, stopping at any
   * directory that `getBranchName` recognises as a branch (so a branch's
   * own sub-directories are never probed) and descending into container or
   * project directories up to a small depth. Returns repo-relative paths
   * ("trunk", "branches/foo", "tags/v1.0").
   */
  public async getBranches() {
    const repoUrl = await this.getRepoUrl();
    const branches: string[] = [];
    const visited = new Set<string>();
    const maxDepth = 4;
    const maxDirectories = 200;

    const walk = async (folder: string, depth: number): Promise<void> => {
      if (depth > maxDepth || visited.size >= maxDirectories) {
        return;
      }
      const key = folder || "";
      if (visited.has(key)) {
        return;
      }
      visited.add(key);

      let entries: ISvnListItem[] = [];
      try {
        const url = folder ? `${repoUrl}/${folder}` : repoUrl;
        const result = await this.exec(["list", url, "--xml"]);
        entries = await parseSvnList(result.stdout);
      } catch (error) {
        // A failure listing the repository root means the repository itself
        // is unreachable (network, auth, deleted) — propagate it so callers
        // can report the real error. Failures on individual subdirectories
        // (a branch container removed concurrently, say) are skipped.
        if (depth === 0) {
          throw error;
        }
        return;
      }

      for (const entry of entries) {
        if (entry.kind !== SvnKindType.DIR) {
          continue;
        }
        const childPath = folder ? `${folder}/${entry.name}` : entry.name;
        if (getBranchName(childPath)) {
          branches.push(childPath);
          continue;
        }
        await walk(childPath, depth + 1);
      }
    };

    await walk("", 0);

    return branches.sort((a, b) => a.localeCompare(b));
  }

  public async newBranch(
    name: string,
    commitMessage: string = "Created new branch"
  ) {
    const repoUrl = await this.getRepoUrl();
    const newBranch = repoUrl + "/" + name;
    const info = await this.getInfo();
    const currentBranch = info.url;

    await this.exec(["copy", currentBranch, newBranch, "-m", commitMessage]);

    await this.switchBranch(name);

    return true;
  }

  public async switchBranch(ref: string, force: boolean = false) {
    await runHook(
      "pre",
      "switch",
      [this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );
    const repoUrl = await this.getRepoUrl();
    const branchUrl = repoUrl + "/" + ref;

    await this.exec(
      ["switch", branchUrl].concat(force ? ["--ignore-ancestry"] : [])
    );

    this.resetInfoCache();
    await runPostHook(
      "switch",
      [this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );
    return true;
  }

  public async merge(
    ref: string,
    reintegrate: boolean = false,
    accept_action: string = "postpone",
    signal?: AbortSignal
  ) {
    await runHook(
      "pre",
      "merge",
      [this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );
    const repoUrl = await this.getRepoUrl();
    const branchUrl = repoUrl + "/" + ref;

    let args = ["merge", "--accept", accept_action];
    args = args.concat(reintegrate ? ["--reintegrate"] : []);
    args = args.concat([branchUrl]);

    // A cancelled merge leaves the working copy partially merged; that state
    // is ordinary and recoverable with `svn revert`, so cancelling is allowed.
    await this.exec(args, { signal });

    this.resetInfoCache();
    await runPostHook(
      "merge",
      [this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );
    return true;
  }

  /**
   * Undo one revision in the working copy: `svn merge -c -REV`.
   *
   * This is TortoiseSVN's "revert this revision". It is a *working-copy*
   * operation, not a history rewrite: SVN records the inverse change as
   * local modifications (and mergeinfo), which the user then commits. SVN
   * rejects it when the revision already has a merge record, when there are
   * local modifications to the affected paths, or when a previous merge is
   * still in progress — all of which surface as `SvnError` to the caller.
   */
  public async reverseMerge(revision: string, accept_action = "postpone") {
    const args = [
      "merge",
      "--accept",
      accept_action,
      "-c",
      `-${revision}`,
      this.workspaceRoot
    ];

    const result = await this.exec(args);

    this.resetInfoCache();
    return result.stdout;
  }

  /**
   * Update the working copy (or one path inside it) to an exact revision:
   * `svn update -r REV [PATH]`.
   *
   * `--accept postpone` keeps a conflict as a conflict instead of silently
   * choosing a side: an explicit "go to r123" is often the start of a manual
   * inspection, and auto-resolving would hide the parts that differ.
   */
  public async updateToRevision(path: string | undefined, revision: string) {
    const args = ["update", "-r", revision, "--accept", "postpone"];

    if (path) {
      args.push(this.removeAbsolutePath(path));
    }

    await runHook(
      "pre",
      "update",
      [path ?? this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );

    const result = await this.exec(args);

    this.resetInfoCache();

    await runPostHook(
      "update",
      [path ?? this.workspaceRoot],
      this.workspaceRoot,
      this.svn.svnPath
    );

    return result.stdout.trim().split(/\r?\n/).pop() ?? result.stdout;
  }

  public async revert(files: string[], depth: keyof typeof SvnDepth) {
    await runHook("pre", "revert", files, this.workspaceRoot, this.svn.svnPath);
    const relativeFiles = files.map(file => this.removeAbsolutePath(file));
    const result = await this.exec([
      "revert",
      "--depth",
      depth,
      ...relativeFiles
    ]);
    await runPostHook("revert", files, this.workspaceRoot, this.svn.svnPath);
    return result.stdout;
  }

  public async update(
    ignoreExternals: boolean = true,
    signal?: AbortSignal,
    paths?: string[],
    depth?: "empty"
  ): Promise<string> {
    if (paths && !paths.length) return "";
    const absolutePaths =
      paths && paths.length > 0
        ? paths.map(p => path.resolve(this.workspaceRoot, p))
        : [this.workspaceRoot];

    await runHook(
      "pre",
      "update",
      absolutePaths,
      this.workspaceRoot,
      this.svn.svnPath
    );
    const args = ["update"];
    // --parents 只补齐尚未检出的祖先；不递归更新目录中的其他传入变更。
    if (depth === "empty") args.push("--depth", depth, "--parents");

    if (ignoreExternals || depth === "empty") {
      args.push("--ignore-externals");
    }

    // An explicit path list updates only those targets (the Explorer context
    // menu's Update on a file/folder); no paths keeps the historical behaviour
    // of updating the whole working copy.
    if (paths && paths.length > 0) {
      for (const p of paths) {
        args.push(this.removeAbsolutePath(p));
      }
    }

    const result = await this.exec(args, { signal });

    this.resetInfoCache();

    await runPostHook(
      "update",
      absolutePaths,
      this.workspaceRoot,
      this.svn.svnPath
    );

    const message = result.stdout.trim().split(/\r?\n/).pop();

    if (message) {
      return message;
    }
    return result.stdout;
  }

  public async patch(files: string[]) {
    files = files.map(file => this.removeAbsolutePath(file));
    const result = await this.exec(["diff", "--internal-diff", ...files]);
    const message = result.stdout;
    return message;
  }

  public async patchBuffer(files: string[], depth?: "empty") {
    if (depth === "empty") {
      if (!files.length) return Buffer.alloc(0);
      // 显式给出比较两端时路径按字面传递，SVN 1.9 也不会把文件名里的 @ 当成 peg。
      // 每次只传一个目标：多个目标混在一起时，含 @ 的本地路径仍会被 1.9 误解析。
      // 新增或删除目录仍可能递归，调用方还需逐段核对目标。
      const chunks: Buffer[] = [];
      for (const file of files) {
        const target = this.relativeTarget(file);
        const result = await this.execBuffer([
          "diff",
          "--internal-diff",
          "--depth",
          "empty",
          `--old=${target}@BASE`,
          `--new=${target}@`
        ]);
        if (result.exitCode !== 0) {
          throw new SvnError({
            message: "Failed to execute svn diff",
            stderr: result.stderr,
            stderrFormated: result.stderr.replace(/^svn: E\d+: +/gm, ""),
            exitCode: result.exitCode,
            svnCommand: "diff"
          });
        }
        chunks.push(result.stdout);
      }
      return Buffer.concat(chunks);
    }
    const args = [
      "diff",
      "--internal-diff",
      ...files.map(file => this.removeAbsolutePath(file))
    ];
    const result = await this.execBuffer(args);
    // `execBuffer` does not reject on a non-zero exit, so a failed `svn diff`
    // would otherwise look exactly like "no differences" (empty stdout).
    if (result.exitCode !== 0) {
      throw new SvnError({
        message: "Failed to execute svn diff",
        stderr: result.stderr,
        stderrFormated: result.stderr.replace(/^svn: E\d+: +/gm, ""),
        exitCode: result.exitCode,
        svnCommand: "diff"
      });
    }
    const message = result.stdout;
    return message;
  }

  /**
   * Read a versioned property (`svn propget`). `--strict` keeps svn from
   * adding a trailing newline of its own, so the value round-trips exactly.
   */
  public async propget(propName: string, target: string): Promise<string> {
    const result = await this.exec([
      "propget",
      "--strict",
      propName,
      this.removeAbsolutePath(target)
    ]);
    return result.stdout;
  }

  /**
   * Like `propget`, but returns `undefined` when the property is not set on
   * the target. Only the "property not found" warning (W200017) counts as
   * unset; permission, network or versioning errors propagate so callers do
   * not mistake a failed read for an empty property.
   */
  public async propgetOptional(
    propName: string,
    target: string
  ): Promise<string | undefined> {
    try {
      return await this.propget(propName, target);
    } catch (error) {
      if (
        error instanceof SvnError &&
        typeof error.stderr === "string" &&
        /W200017|property '.*' not found/i.test(error.stderr)
      ) {
        return undefined;
      }
      throw error;
    }
  }

  public async propset(
    propName: string,
    value: string,
    target: string
  ): Promise<void> {
    const file = this.removeAbsolutePath(target);
    if (!value.startsWith("-")) {
      await this.exec(["propset", propName, value, file]);
      return;
    }
    // 保留的第一条外链可能以 -r42 开头，SVN 会将其解析成选项。
    // exec 还会追加全局选项，不能在属性值前直接放置 --。
    const input = tmp.fileSync({
      prefix: "svn-prop-",
      discardDescriptor: true
    });
    try {
      await writeFile(input.name, value, "utf-8");
      await this.exec([
        "propset",
        propName,
        "-F",
        input.name,
        "--encoding",
        "UTF-8",
        file
      ]);
    } finally {
      input.removeCallback();
    }
  }

  /** Remove a versioned property entirely (`svn propdel`). */
  public async propdel(propName: string, target: string): Promise<void> {
    await this.exec(["propdel", propName, this.removeAbsolutePath(target)]);
  }

  /**
   * Apply a unified-diff patch file to the working copy: `svn patch`.
   *
   * The patch file path is passed absolute and is deliberately *not* made
   * relative to the working copy — patch files commonly live outside it
   * (downloads, a shared exchange folder).
   */
  public async applyPatch(
    patchFile: string,
    signal?: AbortSignal,
    dryRun: boolean = false,
    affectedFiles?: string[]
  ) {
    const hookFiles =
      affectedFiles && affectedFiles.length > 0
        ? affectedFiles
        : [this.workspaceRoot];
    if (!dryRun) {
      await runHook(
        "pre",
        "patch",
        hookFiles,
        this.workspaceRoot,
        this.svn.svnPath
      );
    }
    const args = ["patch", patchFile, this.workspaceRoot];
    if (dryRun) {
      args.push("--dry-run");
    }
    const result = await this.exec(args, { signal });
    this.resetInfoCache();
    if (!dryRun) {
      await runPostHook(
        "patch",
        hookFiles,
        this.workspaceRoot,
        this.svn.svnPath
      );
    }
    return result.stdout;
  }

  public async patchChangelist(changelistName: string) {
    const result = await this.exec([
      "diff",
      "--internal-diff",
      "--changelist",
      changelistName
    ]);
    const message = result.stdout;
    return message;
  }

  public async removeFiles(files: string[], keepLocal: boolean) {
    await runHook("pre", "remove", files, this.workspaceRoot, this.svn.svnPath);
    const relativeFiles = files.map(file => this.removeAbsolutePath(file));
    const args = ["remove"];

    if (keepLocal) {
      args.push("--keep-local");
    }

    args.push(...relativeFiles);

    const result = await this.exec(args);

    await runPostHook("remove", files, this.workspaceRoot, this.svn.svnPath);
    return result.stdout;
  }

  public async resolve(files: string[], action: string) {
    files = files.map(file => this.removeAbsolutePath(file));

    const result = await this.exec(["resolve", "--accept", action, ...files]);

    return result.stdout;
  }

  public async plainLog(): Promise<string> {
    const logLength = configuration.get<string>("log.length") || "50";
    const result = await this.exec([
      "log",
      "-r",
      "HEAD:1",
      "--limit",
      logLength
    ]);

    return result.stdout;
  }

  public async plainLogBuffer(): Promise<Buffer> {
    const logLength = configuration.get<string>("log.length") || "50";
    const result = await this.execBuffer([
      "log",
      "-r",
      "HEAD:1",
      "--limit",
      logLength
    ]);

    return result.stdout;
  }

  public async plainLogByRevision(revision: number) {
    const result = await this.exec(["log", "-r", revision.toString()]);

    return result.stdout;
  }

  public async plainLogByRevisionBuffer(revision: number) {
    const result = await this.execBuffer(["log", "-r", revision.toString()]);

    return result.stdout;
  }

  public async plainLogByText(search: string) {
    const result = await this.exec(["log", "--search", search]);

    return result.stdout;
  }

  /**
   * Run `svn log --search` through the configured SVN executable, streaming
   * stdout chunks to the caller so the log view can fill in progressively.
   *
   * The previous implementation spawned a bare `svn` from PATH, which bypassed
   * the configured svn.path setting and dropped the stored credentials.
   */
  public async plainLogByTextStreaming(
    search: string,
    onStdout: (chunk: Buffer) => void,
    signal?: AbortSignal
  ) {
    const result = await this.exec(["log", "--search", search], {
      onStdout,
      signal
    });

    return result.stdout;
  }

  public async plainLogByTextBuffer(search: string) {
    const result = await this.execBuffer(["log", "--search", search]);

    return result.stdout;
  }

  /**
   * `svn log` with combined criteria: several search patterns plus an
   * optional revision/date range. Streamed like `plainLogByTextStreaming` so
   * the result document fills progressively.
   *
   * svn's `--search` chains OR — repeating it returns the *union* of the
   * matches, not the intersection the UI promises. The first pattern goes
   * out as `--search` and every following one as `--search-and`, which is
   * the documented way to require all patterns at once (SVN 1.8+).
   *
   * Either way the match is cross-field server-side (author, message and
   * changed paths all count), so callers needing field-precise semantics
   * must post-filter structured output — see `logAdvancedXml`.
   */
  public async plainLogAdvancedStreaming(
    searches: string[],
    range: string | undefined,
    onStdout: (chunk: Buffer) => void,
    signal?: AbortSignal,
    limit?: number
  ) {
    const args = ["log"];
    if (range) {
      args.push("-r", range);
    }
    if (limit && limit > 0) {
      args.push("-l", String(limit));
    }
    searches.forEach((search, index) => {
      args.push(index === 0 ? "--search" : "--search-and", search);
    });

    const result = await this.exec(args, { onStdout, signal });

    return result.stdout;
  }

  /**
   * The structured sibling of `plainLogAdvancedStreaming`: same server-side
   * narrowing (ANDed patterns, optional range/limit), but parsed XML, so the
   * caller can apply exact per-field semantics (author identity vs message
   * keyword) that a cross-field `--search` cannot express.
   */
  public async logAdvancedXml(
    searches: string[],
    range: string | undefined,
    signal?: AbortSignal,
    limit?: number
  ): Promise<ISvnLogEntry[]> {
    const args = ["log", "--xml", "-v"];
    if (range) {
      args.push("-r", range);
    }
    if (limit && limit > 0) {
      args.push("-l", String(limit));
    }
    searches.forEach((search, index) => {
      args.push(index === 0 ? "--search" : "--search-and", search);
    });

    const result = await this.exec(args, { signal });

    return parseSvnLog(result.stdout);
  }

  public async log(
    rfrom: string,
    rto: string,
    limit: number,
    target?: string | Uri,
    search?: string,
    signal?: AbortSignal
  ): Promise<ISvnLogEntry[]> {
    const args = [
      "log",
      "-r",
      `${rfrom}:${rto}`,
      `--limit=${limit}`,
      "--xml",
      "-v"
    ];

    // svn log --search filters author, message and changed paths server side
    // (SVN 1.8+). Filtering in the client would break paging: a page would come
    // back short and look like the end of history.
    if (search) {
      args.push("--search", search);
    }

    if (target !== undefined) {
      args.push(
        fixPegRevision(target instanceof Uri ? encodeUriAsUrl(target) : target)
      );
    }
    const result = await this.exec(args, { signal });

    return parseSvnLog(result.stdout);
  }

  /**
   * The revision in which a path last changed, at or before `revision`.
   *
   * `svn log -q --limit 1 -r REV:1 <path>` follows the path's own history, so
   * unlike "the next entry in the full log" it cannot return an unrelated
   * commit when the file was untouched for many revisions.
   *
   * The target carries an explicit peg revision. Without one, `svn` resolves
   * the URL against HEAD: a file deleted in the revision being inspected (or
   * in any later one) no longer exists there, and the whole query fails.
   * Returns `undefined` when the path does not exist at that revision at all
   * (added later, or deleted before it).
   */
  public async lastChangedRevision(
    target: string | Uri,
    revision: string
  ): Promise<string | undefined> {
    const base = target instanceof Uri ? target.toString(true) : target;
    // `svn` splits the target at its *last* `@`, so appending the revision is
    // unambiguous even when the path itself contains one (`a@2.ts@6` ->
    // path `a@2.ts`, peg `6`). Calling `fixPegRevision` on top of this would
    // add a second trailing `@` and turn the whole thing back into a path.
    const pegged = `${base}@${revision}`;

    const args = [
      "log",
      "-q",
      "--limit",
      "1",
      "-r",
      `${revision}:1`,
      "--xml",
      pegged
    ];

    // A path that does not exist at this revision makes `svn log` exit
    // non-zero. That is an expected answer here, not a failure.
    let stdout: string;
    try {
      const result = await this.exec(args);
      stdout = result.stdout;
    } catch {
      return undefined;
    }

    const entries = await parseSvnLog(stdout);

    return entries.length > 0 ? entries[0].revision : undefined;
  }

  public async logByUser(user: string) {
    const result = await this.exec(["log", "--xml", "-v", "--search", user]);

    return parseSvnLog(result.stdout);
  }

  /**
   * The patch between two revisions, as `svn diff` prints it.
   *
   * The log window's "compare selected revisions" shows this. The target
   * scopes the diff to one log source; without it `svn` diffs the working
   * copy root, which may not be the branch the log came from.
   */
  public async diffRange(
    from: string,
    to: string,
    target?: string | Uri
  ): Promise<string> {
    const args = ["diff", "-r", `${from}:${to}`, "--internal-diff"];

    if (target !== undefined) {
      args.push(
        fixPegRevision(target instanceof Uri ? encodeUriAsUrl(target) : target)
      );
    }

    const result = await this.exec(args);

    // `svn diff` exits 0 with no output when the range changed nothing; an
    // empty result is an answer, not a failure, and the caller says so.
    return result.stdout;
  }

  /**
   * The patch between two revisions as raw bytes, for callers that decode
   * per-file segments themselves (the AI analysis).
   *
   * `exec` decodes the whole stdout with one detected encoding, which
   * mojibakes a diff mixing GBK and UTF-8 files. Keeping the bytes intact
   * lets each `Index:` segment be decoded on its own. `signal` cancels the
   * spawned `svn` process; `execBuffer` reports a killed process as a non-zero
   * exit code, which becomes an `SvnError` like any other failure.
   */
  public async diffRangeBuffer(
    from: string,
    to: string,
    target?: string | Uri,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const args = ["diff", "-r", `${from}:${to}`, "--internal-diff"];

    if (target !== undefined) {
      args.push(
        fixPegRevision(target instanceof Uri ? encodeUriAsUrl(target) : target)
      );
    }

    const result = await this.execBuffer(args, signal ? { signal } : {});
    if (result.exitCode !== 0) {
      throw new SvnError({
        message: "Failed to execute svn diff",
        stderr: result.stderr,
        stderrFormated: result.stderr.replace(/^svn: E\d+: +/gm, ""),
        exitCode: result.exitCode,
        svnCommand: "diff"
      });
    }
    return result.stdout;
  }

  /**
   * The patch a single revision introduced (`svn diff -c REV`), with no
   * context and no property diff.
   *
   * The log table counts added/deleted/modified lines from this. `-U0`
   * removes context lines (which cost nothing to skip here and make parsing
   * smaller), and `--ignore-properties` drops the `Property changes on:`
   * sections that would otherwise share the file's `Index:` block and could
   * be mistaken for text lines.
   */
  public async diffRevision(
    revision: string,
    target: string | Uri
  ): Promise<string> {
    const result = await this.exec([
      "diff",
      "-c",
      revision,
      "-x",
      "-U0",
      "--internal-diff",
      "--ignore-properties",
      fixPegRevision(target instanceof Uri ? encodeUriAsUrl(target) : target)
    ]);

    return result.stdout;
  }

  public async countNewCommit(revision: string = "BASE:HEAD") {
    const result = await this.exec(["log", "-r", revision, "-q", "--xml"]);

    const matches = result.stdout.match(/<logentry/g);

    if (matches && matches.length > 0) {
      // Every return current commit
      return matches.length - 1;
    }

    return 0;
  }

  public async cleanup() {
    const result = await this.exec(["cleanup"]);

    return result.stdout;
  }

  public async removeUnversioned() {
    const result = await this.exec(["cleanup", "--remove-unversioned"]);

    this.svn.logOutput(result.stdout);

    return result.stdout;
  }

  public async finishCheckout() {
    const info = await this.getInfo();

    const result = await this.exec(["switch", info.url]);

    return result.stdout;
  }

  public async list(folder?: string) {
    let url = await this.getRepoUrl();

    if (folder) {
      url += "/" + folder;
    }

    const result = await this.exec(["list", url, "--xml"]);

    return parseSvnList(result.stdout);
  }

  public async ls(file: string): Promise<ISvnListItem[]> {
    const result = await this.exec(["list", file, "--xml"]);

    return parseSvnList(result.stdout);
  }

  public async getCurrentIgnore(directory: string) {
    directory = this.removeAbsolutePath(directory);

    let currentIgnore = "";

    try {
      const args = ["propget", "svn:ignore"];

      if (directory) {
        args.push(directory);
      }

      const currentIgnoreResult = await this.exec(args);

      currentIgnore = currentIgnoreResult.stdout.trim();
    } catch (error) {
      console.error(error);
    }

    const ignores = currentIgnore.split(/[\r\n]+/);

    return ignores;
  }

  public async addToIgnore(
    expressions: string[],
    directory: string,
    recursive: boolean = false
  ) {
    const ignores = await this.getCurrentIgnore(directory);

    directory = this.removeAbsolutePath(directory);

    ignores.push(...expressions);
    const newIgnore = [...new Set(ignores)]
      .filter(v => !!v)
      .sort()
      .join("\n");

    const args = ["propset", "svn:ignore", newIgnore];

    if (directory) {
      args.push(directory);
    } else {
      args.push(".");
    }
    if (recursive) {
      args.push("--recursive");
    }

    const result = await this.exec(args);

    return result.stdout;
  }

  public async rename(oldName: string, newName: string): Promise<string> {
    oldName = this.removeAbsolutePath(oldName);
    newName = this.removeAbsolutePath(newName);
    const args = ["rename", oldName, newName];

    const result = await this.exec(args);

    return result.stdout;
  }

  public async lock(
    files: string[],
    message: string = "Locking for changes",
    force: boolean = false
  ) {
    files = files.map(file => this.removeAbsolutePath(file));
    const args = ["lock"];
    // --force steals a lock held by someone else (or by this working copy at
    // another path).
    if (force) {
      args.push("--force");
    }
    args.push("-m", message, ...files);
    return this.exec(args);
  }

  public async unlock(files: string[], force: boolean = false) {
    files = files.map(file => this.removeAbsolutePath(file));
    const args = ["unlock"];
    // --force breaks a lock held by someone else.
    if (force) {
      args.push("--force");
    }
    args.push(...files);
    return this.exec(args);
  }

  public async getTextConflictInputs(
    file: string
  ): Promise<ISvnTextConflictInputs | undefined> {
    const target = this.removeAbsolutePath(file);
    // Bypass the info cache: conflict artifacts change while the user resolves
    // the file, so a cached snapshot would point at stale .mine/.rN files.
    const result = await this.exec(["info", "--xml", target]);
    return getTextConflictInputs(await parseInfoXml(result.stdout));
  }

  // ---------------------------------------------------------------------------
  // Shelve / Unshelve (SVN 1.10+)
  // ---------------------------------------------------------------------------

  /**
   * Shelve the given files under a name, with an optional log message.
   * The working copy changes are reverted after shelving.
   */
  public async shelve(
    name: string,
    files: string[],
    message?: string
  ): Promise<string> {
    const relativeFiles = files.map(file => this.removeAbsolutePath(file));
    const args = ["shelve", name, ...relativeFiles];
    if (message) {
      args.push("-m", message);
    }
    const result = await this.exec(args);
    return result.stdout;
  }

  /** Restore a previously shelved change set into the working copy. */
  public async unshelve(name: string): Promise<string> {
    const result = await this.exec(["unshelve", name]);
    this.resetInfoCache();
    return result.stdout;
  }

  /**
   * `svn mergeinfo --show-revs <kind>` between a source branch URL and this
   * working copy: which revisions are already merged vs still eligible.
   */
  public async mergeinfo(
    sourceUrl: string,
    kind: "merged" | "eligible"
  ): Promise<string[]> {
    const result = await this.exec([
      "mergeinfo",
      "--show-revs",
      kind,
      sourceUrl,
      this.workspaceRoot
    ]);
    return result.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => /^r?\d+$/.test(line));
  }

  /**
   * List every file lock held on the server side of this working copy.
   * `svn status --show-updates` reports a `<lock>` inside `repos-status` for
   * locked entries; the working-copy side alone does not know about locks
   * held by others.
   */
  public async listRepoLocks(): Promise<
    Array<{ path: string; owner?: string; created?: string; comment?: string }>
  > {
    const result = await this.exec(["stat", "--xml", "--show-updates"], {
      timeout: getSvnTimeout("network")
    });
    const status = await parseStatusXml(result.stdout);
    const locks: Array<{
      path: string;
      owner?: string;
      created?: string;
      comment?: string;
    }> = [];
    for (const s of status) {
      const lock = s.reposStatus?.lock as
        | { owner?: unknown; created?: unknown; comment?: unknown }
        | undefined;
      if (!lock) {
        continue;
      }
      locks.push({
        path: s.path,
        owner: typeof lock.owner === "string" ? lock.owner : undefined,
        created: typeof lock.created === "string" ? lock.created : undefined,
        comment: typeof lock.comment === "string" ? lock.comment : undefined
      });
    }
    return locks;
  }

  /** List all shelved change sets. Returns one name per line. */
  public async listShelves(): Promise<string[]> {
    const result = await this.exec(["shelve", "--list"]);
    return result.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0);
  }

  /** Permanently delete a shelved change set. */
  public async dropShelve(name: string): Promise<string> {
    const result = await this.exec(["shelve", "--delete", name]);
    return result.stdout;
  }
}
