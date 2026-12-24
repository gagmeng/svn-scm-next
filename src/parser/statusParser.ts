import * as path from "path";
import * as xml2js from "xml2js";
import { xml2jsParseSettings } from "../common/constants";
import { IEntry, IFileStatus, IWcStatus } from "../common/types";

export interface IStatusParseOptions {
  /**
   * Keep the old side of a moved/renamed entry (`deleted` with `moved-to`).
   * The SCM model hides it because the added side carries the rename;
   * Explorer actions need both sides to commit a move and to act on a
   * deleted (keep-local) target.
   */
  keepMovedDeleted?: boolean;
  /**
   * Resolve SVN's relative `moved-from` / `moved-to` values against the
   * target(s) that produced them. `svn status` reports paths inside the
   * target subtree relative to the working copy, but paths outside it
   * relative to the target itself (which may be a file).
   */
  resolveMovedPaths?: boolean;
  /** Working-copy root used to resolve and normalise moved paths. */
  workspaceRoot?: string;
}

interface IRawEntry {
  entry: IEntry;
  targetPath?: string;
  changelist?: string;
}

function pathKey(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function toAbsolute(value: string, workspaceRoot: string): string {
  return path.isAbsolute(value)
    ? path.normalize(value)
    : path.resolve(workspaceRoot, value);
}

function toWorkspaceRelative(absolute: string, workspaceRoot: string): string {
  const relative = path.relative(workspaceRoot, absolute);
  if (relative === "") {
    return ".";
  }
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    // Outside the working copy: the absolute path is the only unambiguous
    // representation.
    return absolute;
  }
  return relative;
}

function isParentRelative(value: string): boolean {
  const normalized = value.replace(/[\\/]/g, path.sep);
  return normalized === ".." || normalized.startsWith(`..${path.sep}`);
}

function isSamePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isUnderOrEqual(base: string, candidate: string): boolean {
  const normalizedBase = base.endsWith(path.sep) ? base : base + path.sep;
  return (
    isSamePath(base, candidate) ||
    (process.platform === "win32"
      ? candidate.toLowerCase().startsWith(normalizedBase.toLowerCase())
      : candidate.startsWith(normalizedBase))
  );
}

interface IResolveContext {
  workspaceRoot: string;
  /** Absolute target paths passed to this status run. */
  targetBases: string[];
  /** Absolute paths of every entry in this status run. */
  entryPaths: Set<string>;
}

function resolveMovedPath(
  raw: string,
  entryPath: string,
  targetPath: string | undefined,
  context: IResolveContext
): string {
  const { workspaceRoot, targetBases, entryPaths } = context;
  if (path.isAbsolute(raw)) {
    return toWorkspaceRelative(path.normalize(raw), workspaceRoot);
  }

  const normalizedRaw = raw.replace(/[\\/]/g, path.sep);
  if (!isParentRelative(normalizedRaw)) {
    // SVN reports paths inside the target subtree relative to the working
    // copy (the command's working directory).
    return toWorkspaceRelative(
      path.resolve(workspaceRoot, normalizedRaw),
      workspaceRoot
    );
  }

  const entryAbs = toAbsolute(entryPath, workspaceRoot);
  const resolveAgainst = (base: string) =>
    path.normalize(path.resolve(base, normalizedRaw));

  if (targetPath !== undefined) {
    return toWorkspaceRelative(
      resolveAgainst(toAbsolute(targetPath, workspaceRoot)),
      workspaceRoot
    );
  }

  // Changelist entries are emitted outside `<target>`, so their relative base
  // is whichever target produced them. Prefer the deepest target containing
  // the entry, and among those one whose counterpart is another entry in this
  // same status run.
  const candidates = targetBases
    .filter(base => isUnderOrEqual(base, entryAbs))
    .sort((left, right) => right.length - left.length);

  for (const base of candidates) {
    const resolved = resolveAgainst(base);
    if (entryPaths.has(pathKey(resolved))) {
      return toWorkspaceRelative(resolved, workspaceRoot);
    }
  }

  const base = candidates[0] ?? entryAbs;
  return toWorkspaceRelative(resolveAgainst(base), workspaceRoot);
}

function readRawEntries(xml: any): IRawEntry[] {
  const rawEntries: IRawEntry[] = [];

  const pushRaw = (entry: any, context: Partial<IRawEntry>) => {
    if (!entry) {
      return;
    }
    const entries: any[] = Array.isArray(entry) ? entry : [entry];
    for (const e of entries) {
      rawEntries.push({ entry: e, ...context });
    }
  };

  if (xml.target) {
    const targets = Array.isArray(xml.target) ? xml.target : [xml.target];
    for (const target of targets) {
      pushRaw(target.entry, { targetPath: target.path });
    }
  }

  if (xml.changelist) {
    const changelists = Array.isArray(xml.changelist)
      ? xml.changelist
      : [xml.changelist];
    for (const change of changelists) {
      pushRaw(change.entry, { changelist: change.name });
    }
  }

  return rawEntries;
}

function processEntry(
  raw: IRawEntry,
  options: IStatusParseOptions,
  resolveContext?: IResolveContext
): IFileStatus | undefined {
  const { entry, targetPath, changelist } = raw;

  // `locked` must mean *only* a working-copy lock (needs `svn cleanup`).
  // Folding `repos-status.lock` in here made classification treat a file
  // locked by someone else as if the working copy itself were locked, and the
  // entry — including its local modifications — vanished from the SCM view.
  // The server-side lock stays available on `reposStatus` for decoration.
  const wcStatus: IWcStatus = {
    locked: !!entry.wcStatus.wcLocked && entry.wcStatus.wcLocked === "true",
    switched: !!entry.wcStatus.switched && entry.wcStatus.switched === "true",
    treeConflicted:
      !!entry.wcStatus.treeConflicted &&
      entry.wcStatus.treeConflicted === "true"
  };

  const r: IFileStatus = {
    changelist,
    path: entry.path,
    status: entry.wcStatus.item,
    props: entry.wcStatus.props,
    wcStatus,
    reposStatus: entry.reposStatus
  };

  const movedTo =
    entry.wcStatus.movedTo && resolveContext
      ? resolveMovedPath(
          entry.wcStatus.movedTo,
          entry.path,
          targetPath,
          resolveContext
        )
      : entry.wcStatus.movedTo;
  const movedFrom =
    entry.wcStatus.movedFrom && resolveContext
      ? resolveMovedPath(
          entry.wcStatus.movedFrom,
          entry.path,
          targetPath,
          resolveContext
        )
      : entry.wcStatus.movedFrom;

  if (movedTo) {
    r.movedTo = movedTo;
  }
  if (movedFrom) {
    r.movedFrom = movedFrom;
  }

  if (movedTo && r.status === "deleted") {
    if (!options.keepMovedDeleted) {
      return undefined;
    }
    // The deleted side points at the new path so commit path expansion can
    // include both ends of the move.
    r.rename = movedTo;
  }
  if (movedFrom && r.status === "added") {
    r.rename = movedFrom;
  }
  if (entry.wcStatus.commit) {
    r.commit = {
      revision: entry.wcStatus.commit.revision,
      author: entry.wcStatus.commit.author,
      date: entry.wcStatus.commit.date
    };
  }

  return r;
}

function xmlToStatus(xml: any, options: IStatusParseOptions): IFileStatus[] {
  const statusList: IFileStatus[] = [];
  const rawEntries = readRawEntries(xml);

  let resolveContext: IResolveContext | undefined;
  if (options.resolveMovedPaths) {
    const workspaceRoot = options.workspaceRoot ?? process.cwd();
    const targetBases: string[] = [];
    if (xml.target) {
      const targets = Array.isArray(xml.target) ? xml.target : [xml.target];
      for (const target of targets) {
        if (typeof target.path === "string") {
          targetBases.push(toAbsolute(target.path, workspaceRoot));
        }
      }
    }
    const entryPaths = new Set<string>();
    for (const raw of rawEntries) {
      entryPaths.add(pathKey(toAbsolute(raw.entry.path, workspaceRoot)));
    }
    resolveContext = { workspaceRoot, targetBases, entryPaths };
  }

  for (const raw of rawEntries) {
    const status = processEntry(raw, options, resolveContext);
    if (status) {
      statusList.push(status);
    }
  }

  return statusList;
}

export async function parseStatusXml(
  content: string,
  options: IStatusParseOptions = {}
): Promise<IFileStatus[]> {
  return new Promise<IFileStatus[]>((resolve, reject) => {
    xml2js.parseString(content, xml2jsParseSettings, (err, result) => {
      if (err) {
        // Reject with the actual error: a bare `reject()` left every XML
        // parse failure indistinguishable from an empty status.
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const statusList = xmlToStatus(result, options);

      resolve(statusList);
    });
  });
}
