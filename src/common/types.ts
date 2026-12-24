import { SpawnOptions } from "child_process";
import { Disposable, SourceControlResourceGroup, Uri } from "vscode";
import { Repository } from "../repository";
import { Resource } from "../resource";

/** Marker for constructors returning Promise<this> */
export enum ConstructorPolicy {
  Async,
  LateInit
}

export interface IBranchItem {
  name: string;
  path: string;
  isNew?: boolean;
}

export interface ICommandOptions {
  repository?: boolean;
  diff?: boolean;
}

export interface IConflictOption {
  label: string;
  description: string;
}

export interface ISvnInfo {
  kind: string;
  path: string;
  revision: string;
  url: string;
  relativeUrl: string;
  repository: {
    root: string;
    uuid: string;
  };
  wcInfo?: {
    wcrootAbspath?: string;
    uuid: string;
  };
  commit: {
    revision: string;
    author: string;
    date: string;
  };
  /**
   * Present for conflicted working copy entries; holds the conflict artifacts
   * that `svn info --xml` reports. A file can carry several conflicts, so the
   * parser keeps the raw shape (single object or array).
   */
  conflict?: ISvnConflict | ISvnConflict[];
  /** Present when the file carries an SVN file lock. */
  lock?: {
    token?: string;
    owner?: string;
    comment?: string;
    created?: string;
  };
}

export interface ISvnConflict {
  operation?: string;
  type?: string;
  prevBaseFile?: string;
  prevWcFile?: string;
  curBaseFile?: string;
}

export interface ISvnTextConflictInputs {
  base: string;
  current: string;
  incoming: string;
}

export interface ISvnPath {
  props: PropStatus;
  kind: SvnKindType;
  item: Status;
  _: string;
}

export interface ISvnPathChange {
  oldPath: Uri;
  newPath: Uri;
  oldRevision: string;
  newRevision: string;
  props: PropStatus;
  kind: SvnKindType;
  item: Status;
  repo: Uri;
  localPath: Uri;
}

export interface ISvnListItem {
  kind: SvnKindType;
  name: string;
  size: string;
  commit: {
    revision: string;
    author: string;
    date: string;
  };
}

export enum SvnKindType {
  FILE = "file",
  DIR = "dir"
}

export interface RepositoryChangeEvent {
  repository: Repository;
  uri: Uri;
}

export interface IOriginalResourceChangeEvent {
  repository: Repository;
  uri: Uri;
}

export interface IOpenRepository extends Disposable {
  repository: Repository;
}

export enum RepositoryState {
  Idle,
  Disposed
}

export enum Operation {
  Add = "Add",
  AddChangelist = "AddChangelist",
  ApplyPatch = "ApplyPatch",
  Changes = "Changes",
  CleanUp = "CleanUp",
  Commit = "Commit",
  CurrentBranch = "CurrentBranch",
  Info = "Info",
  Ignore = "Ignore",
  Lock = "Lock",
  Log = "Log",
  Merge = "Merge",
  NewBranch = "NewBranch",
  Patch = "Patch",
  Remove = "Remove",
  RemoveChangelist = "RemoveChangelist",
  Rename = "Rename",
  Resolve = "Resolve",
  Resolved = "Resolved",
  Revert = "Revert",
  Show = "Show",
  Status = "Status",
  StatusRemote = "StatusRemote",
  SwitchBranch = "SwitchBranch",
  Update = "Update",
  List = "List",
  Blame = "Blame",
  Shelve = "Shelve",
  Unshelve = "Unshelve"
}

export interface ISvnResourceGroup extends SourceControlResourceGroup {
  resourceStates: Resource[];
  repository?: Repository;
}

export interface IWcStatus {
  /** Working-copy lock (`wc-locked="true"`): the copy needs `svn cleanup`. */
  locked: boolean;
  switched: boolean;
  /** `tree-conflicted="true"` on wc-status: a tree conflict, not a text one. */
  treeConflicted: boolean;
}

export interface IFileStatus {
  status: string;
  props: string;
  path: string;
  changelist?: string;
  /**
   * For an added entry taking part in a move/rename: the old path. For a
   * deleted entry kept for Explorer actions (`keepMovedDeleted`): the new
   * path. Workspace-relative when move resolution was requested.
   */
  rename?: string;
  /** Resolved old path of a move, when SVN reports `moved-from`. */
  movedFrom?: string;
  /** Resolved new path of a move, when SVN reports `moved-to`. */
  movedTo?: string;
  wcStatus: IWcStatus;
  commit?: {
    revision: string;
    author: string;
    date: string;
  };
  repositoryUuid?: string;
  reposStatus?: {
    props: string;
    item: string;
    /** Present when the repository side of this entry carries a file lock. */
    lock?: Record<string, unknown>;
  };
  [key: number]: IFileStatus;
}

export interface IEntry {
  path: string;
  wcStatus: {
    item: string;
    revision: string;
    props: string;
    movedTo?: string;
    movedFrom?: string;
    wcLocked?: string;
    switched?: string;
    /** Raw `tree-conflicted` attribute after camel-casing, `"true"` when set. */
    treeConflicted?: string;
    commit: {
      revision: string;
      author: string;
      date: string;
    };
  };
  reposStatus?: {
    props: string;
    item: string;
    lock?: Record<string, unknown>;
  };
}

export enum Status {
  ADDED = "added",
  CONFLICTED = "conflicted",
  DELETED = "deleted",
  EXTERNAL = "external",
  IGNORED = "ignored",
  INCOMPLETE = "incomplete",
  MERGED = "merged",
  MISSING = "missing",
  MODIFIED = "modified",
  NONE = "none",
  NORMAL = "normal",
  OBSTRUCTED = "obstructed",
  REPLACED = "replaced",
  UNVERSIONED = "unversioned"
}

export enum PropStatus {
  CONFLICTED = "conflicted",
  MODIFIED = "modified",
  NONE = "none",
  NORMAL = "normal"
}

export interface ICpOptions extends SpawnOptions {
  cwd?: string;
  encoding?: string | null;
  log?: boolean;
  username?: string;
  password?: string;
  /**
   * Streamed raw stdout chunks. Used by progressive writers such as the log
   * search view; the full decoded output is still returned by the call.
   */
  onStdout?: (chunk: Buffer) => void;
  /**
   * Kills the spawned SVN process when aborted. The caller is expected to treat
   * the resulting non-zero exit as a cancellation rather than a failure.
   */
  signal?: AbortSignal;
  /**
   * Milliseconds before the spawned SVN process is killed and the call rejects
   * with `ETIMEDOUT`. When omitted, the timeout configured for the command's
   * category (`svn.timeout.local` / `svn.timeout.network` /
   * `svn.timeout.status`) applies; `0` disables it. An explicit value wins
   * over the configuration.
   */
  timeout?: number;
}

export interface ISvnErrorData {
  error?: Error;
  message?: string;
  stdout?: string;
  stderr?: string;
  stderrFormated?: string;
  exitCode?: number;
  svnErrorCode?: string;
  svnCommand?: string;
}

export interface ISvnOptions {
  svnPath: string;
  version: string;
}

export interface IExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ICacheRow {
  uri: Uri;
  timestamp: number;
}

export interface ICache {
  [uri: string]: ICacheRow;
}

export interface ISvn {
  path: string;
  version: string;
}

export enum SvnUriAction {
  LOG = "LOG",
  PATCH = "PATCH",
  SHOW = "SHOW",
  LOG_REVISION = "LOG_REVISION",
  LOG_SEARCH = "LOG_SEARCH"
}

export interface ISvnUriExtraParams {
  ref?: string;
  limit?: string;
  [key: string]: any;
  revision?: number;
  search?: string;
}

export interface ISvnUriParams {
  action: SvnUriAction;
  fsPath: string;
  extra: ISvnUriExtraParams;
}

export interface IDisposable {
  dispose(): void;
}

export interface IOperations {
  isIdle(): boolean;
  isRunning(operation: Operation): boolean;
  getRunningOperations(): Operation[];
}

export interface IAuth {
  username: string;
  password: string;
}

export interface IStoredAuth {
  account: string;
  password: string;
}
export interface ISvnLogEntryPath {
  /** full path from repo root */
  _: string;
  /** A | D | M | R */
  action: string;
  /** "file" | "dir" e.g. */
  kind: string;
  copyfromPath?: string;
  copyfromRev?: string;
}

/** produced by svn log */
export interface ISvnLogEntry {
  revision: string;
  author: string;
  date: string;
  msg: string;
  paths: ISvnLogEntryPath[];
}

export enum SvnDepth {
  empty = "only the target itself",
  files = "the target and any immediate file children thereof",
  immediates = "the target and any immediate children thereof",
  infinity = "the target and all of its descendants—full recursion"
}

export interface LineChange {
  readonly originalStartLineNumber: number;
  readonly originalEndLineNumber: number;
  readonly modifiedStartLineNumber: number;
  readonly modifiedEndLineNumber: number;
}

export interface ISvnBlameInfo {
  revision: string | undefined;
  author: string | undefined;
  /** Commit date (ISO 8601 from `svn blame --xml`). */
  date?: string;
  /** Commit log message, filled lazily from `svn log` for hover. */
  message?: string;
}
