import { Uri } from "vscode";
import { ISvnInfo, ISvnLogEntry } from "./common/types";
import { PathNormalizer } from "./pathNormalizer";
import { Svn } from "./svn";
import { encodeUriAsUrl, Repository as BaseRepository } from "./svnRepository";

export interface IRemoteRepository {
  branchRoot: Uri;

  /**
   * The repository root URL (`svn://host/repo`, no trailing slash).
   *
   * `svn log` reports paths relative to this root, so anything that feeds a
   * logged path back to `svn` has to anchor it here first.
   */
  getRepositoryRoot(): string | undefined;

  getPathNormalizer(): PathNormalizer;

  log(
    rfrom: string,
    rto: string,
    limit: number,
    target?: string | Uri,
    search?: string,
    signal?: AbortSignal
  ): Promise<ISvnLogEntry[]>;

  /** Revision where `target` last changed at or before `revision`. */
  lastChangedRevision(
    target: string | Uri,
    revision: string
  ): Promise<string | undefined>;

  show(filePath: string | Uri, revision?: string): Promise<string>;

  /**
   * Raw bytes of the file at `revision` (`svn cat`, undecoded). Only this
   * form is safe to write back to disk — the string variant round-trips
   * through encoding detection and corrupts binary and non-UTF-8 content.
   */
  showBuffer(filePath: string | Uri, revision?: string): Promise<Buffer>;

  /**
   * The unified patch between two revisions (`svn diff -r FROM:TO`).
   *
   * The log window's "compare selected revisions" shows this: one patch for
   * everything the range changed, which is what a `svn cat` pair cannot do —
   * that only covers a single file.
   */
  diffRange(from: string, to: string, target?: string | Uri): Promise<string>;

  /**
   * The same range patch as raw bytes, undecoded, so the caller can decode
   * each `Index:` segment with its own encoding. Used by the AI analysis,
   * which must not mojibake a GBK file next to a UTF-8 one.
   */
  diffRangeBuffer(
    from: string,
    to: string,
    target?: string | Uri,
    signal?: AbortSignal
  ): Promise<Buffer>;

  /**
   * The unified patch a single revision introduced (`svn diff -c REV`).
   *
   * Used by the log table to count lines per changed file. `target` is the
   * repository root so the patch's `Index:` paths are repository-root
   * relative and line up with `svn log`'s changed-path list.
   */
  diffRevision(revision: string, target: string | Uri): Promise<string>;
}

export class RemoteRepository implements IRemoteRepository {
  private info: ISvnInfo;
  private constructor(private repo: BaseRepository) {
    this.info = repo.info;
  }

  public static async open(svn: Svn, uri: Uri): Promise<RemoteRepository> {
    const repo = await svn.open(encodeUriAsUrl(uri), "");
    return new RemoteRepository(repo);
  }

  public getRepositoryRoot(): string | undefined {
    return this.info.repository?.root;
  }

  public getPathNormalizer(): PathNormalizer {
    return new PathNormalizer(this.info);
  }

  public get branchRoot(): Uri {
    return Uri.parse(this.info.url);
  }

  public async log(
    rfrom: string,
    rto: string,
    limit: number,
    target?: string | Uri,
    search?: string,
    signal?: AbortSignal
  ): Promise<ISvnLogEntry[]> {
    return this.repo.log(rfrom, rto, limit, target, search, signal);
  }

  public async lastChangedRevision(
    target: string | Uri,
    revision: string
  ): Promise<string | undefined> {
    return this.repo.lastChangedRevision(target, revision);
  }

  public async show(
    filePath: string | Uri,
    revision?: string
  ): Promise<string> {
    return this.repo.show(filePath, revision);
  }

  public async showBuffer(
    filePath: string | Uri,
    revision?: string
  ): Promise<Buffer> {
    return this.repo.showBuffer(filePath, revision);
  }

  public async diffRange(
    from: string,
    to: string,
    target?: string | Uri
  ): Promise<string> {
    return this.repo.diffRange(from, to, target);
  }

  public async diffRangeBuffer(
    from: string,
    to: string,
    target?: string | Uri,
    signal?: AbortSignal
  ): Promise<Buffer> {
    return this.repo.diffRangeBuffer(from, to, target, signal);
  }

  public async diffRevision(
    revision: string,
    target: string | Uri
  ): Promise<string> {
    return this.repo.diffRevision(revision, target);
  }
}
