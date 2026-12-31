import * as path from "path";
import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  Memento,
  Uri,
  l10n,
  window,
  workspace
} from "vscode";
import {
  RepositoryChangeEvent,
  ISvnLogEntry,
  ISvnLogEntryPath
} from "../common/types";
import { exists } from "../fs";
import { confirmAction } from "../input/confirm";
import { SourceControlManager } from "../source_control_manager";
import { IRemoteRepository } from "../remoteRepository";
import { Repository } from "../repository";
import { dispose, fixPegRevision, toDisposable, unwrap } from "../util";
import { LogPageStorage } from "./logPageStorage";
import {
  freshJoinsStored,
  mergeFreshPage,
  storedPageMatches
} from "./logCacheStore";
import {
  checkIfFile,
  classifyReverseMergeError,
  copyCommitToClipboard,
  downloadFile,
  fetchMore,
  ICachedLog,
  ILogPage,
  ILogSourceInfo,
  ILogTreeItem,
  LogAction,
  LogTreeItemKind,
  openEntryDiff,
  openFileRemote,
  revertFileToRevision,
  SvnPath
} from "./common";
import SvnError from "../svnError";
import { handleSvnError } from "../svnErrorHandler";
import { LineStats, parseDiffStats } from "../diffStats";
import { resolveWorkingCopyPath } from "./logPaths";
import { LogTablePanel } from "./logTablePanel";

/**
 * Repository log data and the commands that act on it.
 *
 * This used to *be* a tree view (repository → commit → changed paths) with the
 * table as a second renderer of the same cache. The tree is gone: it and the
 * table showed the same revisions, the table adds sorting, filtering and a
 * pager, and the only thing the tree could do that the table could not —
 * managing log sources — now lives in the table's toolbar. What remains here
 * is the shared core: the cache, loading, and the row commands the table
 * dispatches (dressed up as tree nodes, which is how those commands were
 * written and why `ILogTreeItem` is still the argument shape).
 */
export class RepoLogProvider implements Disposable {
  // TODO on-disk cache?
  private readonly logCache: Map<string, ICachedLog> = new Map();
  /**
   * Per changed-file line counts, keyed by source then revision. A `null`
   * entry records a failed diff for that revision, so selecting it again does
   * not repeat the failing `svn diff`. SVN revisions are immutable, so the
   * cache survives a refresh; it is dropped with the source itself.
   */
  private revisionStats = new Map<
    string,
    Map<string, Record<string, LineStats> | null>
  >();
  /** In-flight stats requests, so two table hosts selecting one row share one diff. */
  private statsRequests = new Map<string, Promise<void>>();
  private _dispose: Disposable[] = [];

  /**
   * Fires whenever the log data behind a source changes (paging, refresh, a
   * source added or removed).
   *
   * The table view cannot read `logCache` without `svn log` pages being
   * loaded, so it renders what the tree has and redraws on this signal instead
   * of starting a second, competing fetch.
   */
  private _onDidChangeLogData: EventEmitter<string | undefined> =
    new EventEmitter<string | undefined>();
  public readonly onDidChangeLogData: Event<string | undefined> =
    this._onDidChangeLogData.event;

  /**
   * Fires when a user action explicitly targets one log source — adding it,
   * or asking for the log of a path whose source already exists.
   *
   * Table hosts select that source on this signal. Without it an explicit
   * "show log for X" only *added* the source while the view kept showing
   * whatever was selected before, which read as the command doing nothing.
   */
  private _onDidAddSource: EventEmitter<string> = new EventEmitter<string>();
  public readonly onDidAddSource: Event<string> = this._onDidAddSource.event;

  private getCached(maybeItem?: ILogTreeItem): ICachedLog {
    const item = unwrap(maybeItem);
    if (item.data instanceof SvnPath) {
      return unwrap(this.logCache.get(item.data.toString()));
    }
    return this.getCached(item.parent);
  }

  private readonly storage: LogPageStorage;

  /**
   * @param storageDir Where fetched log pages are remembered between sessions
   * (`globalStorageUri.fsPath`). Undefined disables the cache, which is what
   * the tests and an extension host without a storage URI get.
   */
  constructor(
    private sourceControlManager: SourceControlManager,
    storageDir?: string
  ) {
    // Register everything *before* touching repository state: a failure while
    // scanning repositories (an uninitialised `svn info`, an unreachable
    // repository) must not leave the commands unregistered. Constructing this
    // provider used to call `refresh()` first, so one thrown error silently
    // took out every `svn.repolog.*` command while leaving the view empty.
    this.storage = new LogPageStorage(storageDir);
    this._dispose.push(
      toDisposable(() => {
        void this.storage.flush();
      }),
      commands.registerCommand(
        "svn.repolog.copymsg",
        async (item: ILogTreeItem) => copyCommitToClipboard("msg", item)
      ),
      commands.registerCommand(
        "svn.repolog.copyrevision",
        async (item: ILogTreeItem) => copyCommitToClipboard("revision", item)
      ),
      commands.registerCommand(
        "svn.repolog.addrepolike",
        this.addRepolikeGui,
        this
      ),
      // 命令面板入口：无参调用时移除日志视图当前选中的源。工具栏的“−”
      // 按钮走的是表格消息，不走这条命令。
      commands.registerCommand(
        "svn.repolog.remove",
        this.removeActiveSourceCmd,
        this
      ),
      commands.registerCommand(
        "svn.repolog.openFileRemote",
        this.openFileRemoteCmd,
        this
      ),
      commands.registerCommand("svn.repolog.openDiff", this.openDiffCmd, this),
      commands.registerCommand(
        "svn.repolog.openFileLocal",
        this.openFileLocal,
        this
      ),
      commands.registerCommand("svn.repolog.refresh", this.refresh, this),
      commands.registerCommand(
        "svn.repolog.openRepoLog",
        this.openRepoLogCmd,
        this
      ),
      commands.registerCommand(
        "svn.repolog.showPathLog",
        this.showPathLogCmd,
        this
      ),
      commands.registerCommand(
        "svn.repolog.revertRevision",
        this.revertRevisionCmd,
        this
      ),
      commands.registerCommand("svn.repolog.updateTo", this.updateToCmd, this),
      commands.registerCommand(
        "svn.repolog.revertPathTo",
        this.revertPathToCmd,
        this
      ),
      commands.registerCommand(
        "svn.repolog.compareWith",
        this.compareWithCmd,
        this
      ),
      commands.registerCommand(
        "svn.repolog.blameAtRevision",
        this.blameAtRevisionCmd,
        this
      ),
      // The docked view's title button opens the editor tab.
      //
      // `openTableInEditor` has no menu entry of its own — it is the tab host
      // *implementation*, reached through `viewInEditor` on the docked view.
      // It stays a normal command so the palette and tests can call it
      // directly, and so a second host (a key binding, a URI handler) would
      // have something to call.
      commands.registerCommand("svn.repolog.openTableInEditor", () => {
        LogTablePanel.show(this);
      }),
      // Test hook, in the same spirit as `svn.forceCommitMessageTest`: the
      // webview renders in another process, so the only observable proof that
      // the table received a state is the panel's own record of it. Not
      // contributed in package.json, so it never appears in the palette, and
      // registered only under SVN_TEST so production builds do not expose it.
      ...(process.env.SVN_TEST === "1"
        ? [
            commands.registerCommand("svn.repolog.getTableStateForTest", () =>
              LogTablePanel.current?.lastStateForTest()
            )
          ]
        : []),
      this.sourceControlManager.onDidChangeRepository(
        async (_e: RepositoryChangeEvent) => {
          // A file change says the working copy moved on, not that loaded log
          // pages became wrong. Only repository *membership* is re-synced;
          // expanded commits keep their entries so a save does not collapse
          // the tree the user is reading.
          this.safeSyncRepositories();
        }
      ),
      // Membership has its own events, and they are the only signal for a
      // working copy opened *after* activation — `onDidChangeRepository` fires
      // on file changes, which a fresh checkout has none of yet. Without
      // these two the log view stays empty until something in the working
      // copy changes, which reads as "the SVN Log view does not work".
      //
      // The table view is the only log view now, so these keep it working
      // after a repository is opened.
      this.sourceControlManager.onDidOpenRepository(() =>
        this.safeSyncRepositories()
      ),
      this.sourceControlManager.onDidCloseRepository(() =>
        this.safeSyncRepositories()
      )
    );

    this.safeSyncRepositories();
  }

  /**
   * `syncRepositories` for callers that must not fail: a log view that is
   * empty is a degraded state, an exception during activation is a broken
   * extension. The message names the view so a support report can tell which
   * component left the log commands unregistered.
   */
  private safeSyncRepositories(): void {
    try {
      this.syncRepositories();
    } catch (error) {
      console.error(
        "SVN: failed to sync repository log sources; the SVN Log view may be empty.",
        error
      );
    }
  }

  public dispose() {
    dispose(this._dispose);
    this._onDidChangeLogData.dispose();
    this._onDidAddSource.dispose();
  }

  /** The log sources this view is showing, in display order. */
  public getSources(): ILogSourceInfo[] {
    return Array.from(this.logCache.entries())
      .sort(([_lk, lv], [_rk, rv]): number => {
        if (lv.persisted.userAdded !== rv.persisted.userAdded) {
          return lv.persisted.userAdded ? 1 : -1;
        }
        return lv.order - rv.order;
      })
      .map(([key, cached]) => ({
        key,
        userAdded: Boolean(cached.persisted.userAdded),
        from: cached.persisted.commitFrom,
        loaded: cached.entries.length,
        isComplete: cached.isComplete
      }));
  }

  /**
   * Entries already loaded for one source, plus the base revision used to
   * place the BASE marker. Read-only: loading a page stays the tree's job,
   * which the table triggers through `refresh`/paging rather than racing it.
   */
  public getPage(key: string): ILogPage | undefined {
    const cached = this.logCache.get(key);
    if (!cached) {
      return undefined;
    }

    return {
      key,
      entries: cached.entries,
      isComplete: cached.isComplete,
      loading: cached.loading,
      failure: cached.failure,
      loadingAll: this.loadAllControllers.has(key)
    };
  }

  public getBaseRevision(key: string): number | undefined {
    return this.logCache.get(key)?.persisted.baseRevision;
  }

  /**
   * The cached source behind a key: its repository and target URI.
   *
   * Read-only access for actions that need to talk to SVN directly (the log
   * table's "compare two revisions"), without the provider exposing whether
   * the source is a working copy or a bare URL.
   */
  public getCachedLog(key: string): ICachedLog | undefined {
    return this.logCache.get(key);
  }

  /**
   * A `Memento` for one-time AI disclosures on actions that target a log
   * source rather than a repository. A remote-only log source has no
   * `Repository` to ask; the workspace state is what `Repository.memento`
   * returns too, so the acknowledgement stays per-workspace either way.
   */
  public aiDisclosureMemento(): Memento | undefined {
    return this.sourceControlManager.workspaceState;
  }

  /**
   * Every revision whose line statistics were already counted for `key`.
   * A `null` value means the diff failed or is unavailable.
   */
  public getAllRevisionStats(
    key: string
  ): Record<string, Record<string, LineStats> | null> {
    const result: Record<string, Record<string, LineStats> | null> = {};
    const cached = this.revisionStats?.get(key);
    if (cached) {
      for (const [revision, stats] of cached) {
        result[revision] = stats;
      }
    }
    return result;
  }

  /** Whether `revision` has been attempted for `key` (success or failure). */
  public hasRevisionStats(key: string, revision: string): boolean {
    return Boolean(this.revisionStats?.get(key)?.has(revision));
  }

  /**
   * Count the changed lines of `revision` for source `key` with one
   * `svn diff -c REV` against the repository root, caching the result.
   * Failures are cached as `null`: statistics are decorative, so a failing
   * diff must never take the log table down or be retried on every click.
   */
  public async loadRevisionStats(key: string, revision: string): Promise<void> {
    const store = () => {
      if (!this.revisionStats) {
        this.revisionStats = new Map();
      }
      let map = this.revisionStats.get(key);
      if (!map) {
        map = new Map();
        this.revisionStats.set(key, map);
      }
      return map;
    };

    if (this.hasRevisionStats(key, revision)) {
      return;
    }

    const requestKey = `${key}\u0000${revision}`;
    const pending = this.statsRequests?.get(requestKey);
    if (pending) {
      await pending;
      return;
    }

    const source = this.logCache.get(key);
    if (!source) {
      return;
    }
    const target = source.repo.getRepositoryRoot?.() ?? source.svnTarget;
    if (!target) {
      store().set(revision, null);
      return;
    }

    const request = (async () => {
      try {
        const patch = await source.repo.diffRevision(revision, target);
        const stats = parseDiffStats(patch);
        if (this.logCache.get(key) === source) {
          store().set(revision, stats);
        }
      } catch {
        // Statistics are decorative; a failed diff leaves the row without them.
        if (this.logCache.get(key) === source) {
          store().set(revision, null);
        }
      } finally {
        this.statsRequests?.delete(requestKey);
      }
    })();
    if (!this.statsRequests) {
      this.statsRequests = new Map();
    }
    this.statsRequests.set(requestKey, request);
    await request;
  }

  public async loadMore(key: string): Promise<void> {
    await this.query(key, "loadMore");
  }

  public loadAll(key: string, batchSize = 500, maxPages = 40): Promise<number> {
    return this.query(key, "loadAll", batchSize, maxPages);
  }

  public async reload(key: string): Promise<void> {
    await this.query(key, "refreshSource");
  }

  // 树、侧栏和编辑器共享每个日志源的请求状态。失败后只允许显式重试。
  /** One in-flight "load all" walk per source, so it can be cancelled. */
  private loadAllControllers = new Map<string, AbortController>();

  /** Abort a running "load all" walk; the pages already loaded stay. */
  public cancelLoadAll(key: string): void {
    this.loadAllControllers.get(key)?.abort();
  }

  private async query(
    key: string,
    action: LogAction,
    batchSize?: number,
    maxPages = 1
  ): Promise<number> {
    const cached = this.logCache.get(key);
    const refresh = action === "refreshSource";
    if (!cached || cached.loading || (!refresh && cached.isComplete)) {
      return 0;
    }
    // 刷新先单独查询首页。在结果返回前，另一个视图仍能读取旧页。
    // 首页回来后与上次会话存下的页合并：新的在顶，旧的接在下面，重叠部分
    // 只保留一份，于是刷新一次就能看到上次加载过的整段历史。
    const target = refresh
      ? { ...cached, entries: [], isComplete: false }
      : cached;
    const stored = refresh ? this.storedEntries(key) : undefined;
    const before = target.entries.length;
    cached.loading = true;
    cached.failure = undefined;
    this._onDidChangeLogData.fire(key);

    const isLoadAll = action === "loadAll";
    let controller: AbortController | undefined;
    if (isLoadAll) {
      controller = new AbortController();
      this.loadAllControllers.set(key, controller);
    }

    try {
      for (let page = 0; page < maxPages && !target.isComplete; page++) {
        if (controller?.signal.aborted) {
          break;
        }
        await fetchMore(target, batchSize, controller?.signal);
        if (this.logCache.get(key) !== cached) break;
        if (refresh) {
          cached.entries = mergeFreshPage(stored ?? [], target.entries);
          // 合并后的页可能已经覆盖到 revision 1；那一页本身是否“完整”
          // 以磁盘记录为准，否则界面上会一直显示“还有更早的版本”。
          // 但继承的前提是 fresh 页与存下的行接得上：断档时 mergeFreshPage
          // 会丢弃旧行，“旧遍历曾到 r1”对剩下的行不再成立，否则列表停在
          // 新页底部却永远翻不下去。
          const joined =
            stored !== undefined && freshJoinsStored(stored, target.entries);
          cached.isComplete =
            target.isComplete || (joined && this.storedComplete(key));
        }
        if (page + 1 < maxPages && !target.isComplete)
          this._onDidChangeLogData.fire(key);
      }
      this.remember(key);
      return target.entries.length - before;
    } catch (error) {
      // A cancelled walk is not a failure: keep the pages already loaded and
      // leave `isComplete` false so the walk can be resumed later.
      if (controller?.signal.aborted) {
        this.remember(key);
        return target.entries.length - before;
      }
      const detail =
        error instanceof SvnError
          ? error.stderrFormated || error.message
          : error instanceof Error
            ? error.message
            : String(error);
      cached.failure = {
        action,
        message: l10n.t("Unable to load log: {0}", detail)
      };
      throw error;
    } finally {
      if (isLoadAll) {
        this.loadAllControllers.delete(key);
      }
      cached.loading = false;
      if (this.logCache.get(key) === cached) {
        this._onDidChangeLogData.fire(key);
      }
    }
  }

  /**
   * Entries remembered from a previous session, when they still describe this
   * source. `undefined` means "nothing usable", which the query treats as an
   * ordinary cold start.
   */
  private storedEntries(key: string): ISvnLogEntry[] | undefined {
    const cached = this.logCache.get(key);
    if (!cached) {
      return undefined;
    }
    const stored = this.storage.get(key);
    return storedPageMatches(stored, cached.persisted.commitFrom)
      ? stored!.entries
      : undefined;
  }

  private storedComplete(key: string): boolean {
    const cached = this.logCache.get(key);
    const stored = cached ? this.storage.get(key) : undefined;
    return Boolean(
      stored &&
      storedPageMatches(stored, cached!.persisted.commitFrom) &&
      stored.isComplete
    );
  }

  /** Remember what a source has loaded, for the next window. */
  private remember(key: string): void {
    const cached = this.logCache.get(key);
    if (!cached) {
      return;
    }
    this.storage.put(
      key,
      cached.persisted.commitFrom,
      cached.entries,
      cached.isComplete
    );
  }

  /**
   * The source a table host last selected.
   *
   * The palette's "Remove log source" is a single global command, but "which
   * source" belongs to a view: the docked view and the editor tab each pick
   * their own. Recording the most recent pick here — every `select` reports
   * it — gives the command one source to act on without asking the user to
   * point at a row that may be in a webview it cannot see.
   */
  private activeKey: string | undefined;

  public get activeSource(): string | undefined {
    return this.activeKey;
  }

  private revealSource(key: string): void {
    // 首次从资源管理器打开时，日志视图可能还未创建，不能只依赖事件。
    this.activeKey = key;
    this._onDidAddSource.fire(key);
  }

  /** Reported by a table host whenever it changes the selected source. */
  public noteActiveSource(key: string | undefined): void {
    this.activeKey = key;
  }

  /** Remove a source: the toolbar's "−" and the palette command both land here. */
  public removeSource(key: string): void {
    this.logCache.delete(key);
    this.revisionStats?.delete(key);
    this.storage.remove(key);
    if (this.activeKey === key) {
      this.activeKey = undefined;
    }
    this._onDidChangeLogData.fire(undefined);
  }

  /**
   * `svn.repolog.remove` from the palette (no argument): remove the source the
   * log view is showing.
   *
   * Only user-added sources can go — an automatic source is derived from an
   * open working copy and the next repository event would put it back.
   */
  private removeActiveSourceCmd() {
    const key = this.activeKey;

    if (key === undefined) {
      window.showWarningMessage(
        l10n.t("No log source is selected. Open the log view and pick one.")
      );
      return;
    }

    const cached = this.logCache.get(key);
    if (!cached) {
      window.showWarningMessage(
        l10n.t("The selected log source no longer exists.")
      );
      return;
    }

    if (!cached.persisted.userAdded) {
      window.showWarningMessage(
        l10n.t(
          "This source belongs to an open working copy and cannot be removed."
        )
      );
      return;
    }

    this.removeSource(key);
  }

  public async addSourceByUrl(repoLike: string, from = "HEAD"): Promise<void> {
    await this.addRepolike(repoLike, from);
  }

  /**
   * Add or remove the auto entries for open repositories, leaving user-added
   * sources and already-loaded entries untouched.
   */
  private syncRepositories(): void {
    const live = new Set<string>();

    // `Repository.branchRoot` unwraps the cached `svn info`; a repository
    // whose info was not read yet (or failed to read) throws. Skipping that
    // one repository keeps the others usable instead of blanking the view.
    const repositories: Repository[] = [];
    for (const repo of this.sourceControlManager.repositories) {
      try {
        live.add(repo.branchRoot.toString(true));
        repositories.push(repo);
      } catch (error) {
        console.warn(
          "SVN: repository has no URL yet, skipping in log view",
          error
        );
      }
    }

    for (const [key, cached] of this.logCache) {
      if (!cached.persisted.userAdded && !live.has(key)) {
        this.logCache.delete(key);
        this.revisionStats?.delete(key);
      }
    }

    for (const repo of repositories) {
      const repoUrl = repo.branchRoot.toString(true);
      if (this.logCache.has(repoUrl)) {
        continue;
      }
      this.logCache.set(repoUrl, {
        entries: [],
        isComplete: false,
        repo,
        svnTarget: repo.branchRoot,
        persisted: {
          commitFrom: "HEAD",
          baseRevision: parseInt(repo.svnInfo.revision, 10)
        },
        order: this.logCache.size
      });
    }

    this._onDidChangeLogData.fire(undefined);
  }

  /**
   * Fill every source that has nothing loaded yet from the on-disk pages.
   *
   * Called after the first `syncRepositories()`: a large repository then shows
   * its previous history immediately, and only a source the store has never
   * seen pays for a first `svn log`. Read failures fall back to a cold start.
   */
  public async restoreStoredPages(): Promise<void> {
    await this.storage.load();

    for (const [key, cached] of this.logCache) {
      if (cached.entries.length > 0) {
        continue;
      }
      const stored = this.storage.get(key);
      if (!storedPageMatches(stored, cached.persisted.commitFrom)) {
        continue;
      }
      cached.entries = [...stored!.entries];
      cached.isComplete = stored!.isComplete;
    }

    this._onDidChangeLogData.fire(undefined);
  }

  /**
   * Log for an arbitrary URL, path, or `^/path`:
   * GUI wrapper around `addRepolike`.
   */
  public addRepolikeGui() {
    const box = window.createInputBox();
    box.prompt = l10n.t("SVN URL or local path");
    box.placeholder = "https://svn.example.com/repo/trunk · ^/branches/b1";
    box.onDidAccept(async () => {
      let repoLike = box.value.trim();
      if (
        !path.isAbsolute(repoLike) &&
        workspace.workspaceFolders &&
        !repoLike.startsWith("^") &&
        !/^[a-z]+?:\/\//.test(repoLike)
      ) {
        for (const wsf of workspace.workspaceFolders) {
          const joined = path.join(wsf.uri.fsPath, repoLike);
          if (await exists(joined)) {
            repoLike = joined;
            break;
          }
        }
      }
      box.dispose();
      const box2 = window.createInputBox();
      box2.prompt = l10n.t("Starting revision (optional)");
      box2.placeholder = "HEAD";
      box2.onDidAccept(async () => {
        const rev = box2.value.trim();
        box2.dispose();
        await this.addRepolike(repoLike, rev || "HEAD");
      }, undefined);
      box2.show();
    });
    box.show();
  }

  private async addRepolike(
    input: string | Uri,
    rev: string,
    local?: { repo: Repository; baseRevision: number }
  ) {
    // Uri 来自 svn info，已经是仓库 URL；只有手填文本可能是工作副本路径。
    const repoLike = typeof input === "string" ? input : input.toString(true);
    const item: ICachedLog = {
      entries: [],
      isComplete: false,
      svnTarget: undefined as unknown as Uri, // resolved below
      repo: undefined as unknown as IRemoteRepository, // resolved below
      persisted: {
        commitFrom: rev,
        userAdded: true
      },
      order: this.logCache.size
    };

    // The cache is keyed by the *normalized* URI (`toString(true)`), so the
    // raw input is only a cheap first guess; the authoritative duplicate check
    // happens below once the target URL is known.
    const existing = this.logCache.get(repoLike);
    if (existing) {
      // 同一 URL 可能先作为远端源打开，或来自另一份检出。以本次显式选择为准。
      if (local) {
        existing.repo = local.repo;
        existing.persisted.baseRevision = local.baseRevision;
      } else
        window.showWarningMessage(l10n.t("This log source already exists."));
      // Still switch the view to it: the user explicitly asked for this log.
      this.revealSource(repoLike);
      return;
    }

    if (rev !== "HEAD" && isNaN(parseInt(rev, 10))) {
      window.showWarningMessage(l10n.t("Enter a revision number or HEAD."));
      return;
    }

    try {
      const fileUri =
        typeof input === "string" && /^file:\/\//i.test(input)
          ? Uri.parse(input)
          : undefined;
      const localPath = fileUri?.fsPath ?? repoLike;
      const repo =
        typeof input === "string"
          ? this.sourceControlManager.getRepository(localPath)
          : null;
      let uri: Uri;
      if (repo === null) {
        if (input instanceof Uri) {
          uri = input;
        } else if (repoLike.startsWith("^/")) {
          const manager = this.sourceControlManager;
          const wsrepo =
            manager.getRepository(workspace.workspaceFolders?.[0]?.uri) ??
            (manager.repositories.length === 1
              ? manager.repositories[0]
              : undefined);
          if (!wsrepo) {
            throw new Error("No repository in workspace root");
          }
          const info = await wsrepo.getInfo(fixPegRevision(repoLike), rev);
          // `^/path` that does not exist at the requested revision yields an
          // empty `<info>` rather than an error.
          if (!info.url) {
            throw new Error("path has no URL at this revision");
          }
          uri = Uri.parse(info.url);
        } else if (path.isAbsolute(repoLike) || fileUri) {
          // 手填 file:// 既可能指向检出目录，也可能是版本库中的路径。
          const info =
            !fileUri || (await exists(localPath))
              ? await this.sourceControlManager.getInfoForLocalPath(localPath)
              : undefined;
          if (info) {
            uri = Uri.parse(info.url);
            item.persisted.baseRevision = parseInt(info.revision, 10);
          } else if (fileUri) {
            uri = fileUri;
          } else {
            throw new Error(
              "not a working copy, and no repository URL could be read"
            );
          }
        } else {
          uri = Uri.parse(repoLike);
          if (!uri.scheme || uri.scheme.length < 2) {
            throw new Error(
              "expected an SVN URL (svn://, https://, file://) or a local path"
            );
          }
        }
        item.repo =
          local?.repo ??
          (await this.sourceControlManager.getRemoteRepository(uri));
        if (local) item.persisted.baseRevision = local.baseRevision;
        item.svnTarget = uri;
      } else {
        const svninfo = await repo.getInfo(fixPegRevision(localPath), rev);
        if (!svninfo.url) {
          throw new Error("path has no URL at this revision");
        }
        item.repo = repo;
        item.svnTarget = Uri.parse(svninfo.url);
        item.persisted.baseRevision = parseInt(svninfo.revision, 10);
      }
    } catch (e) {
      window.showWarningMessage(
        l10n.t(
          "Unable to add log source: {0}",
          e instanceof Error ? e.message : String(e)
        )
      );
      return;
    }

    const repoName = item.svnTarget.toString(true);
    if (this.logCache.has(repoName)) {
      window.showWarningMessage(l10n.t("This log source already exists."));
      this.revealSource(repoName);
      return;
    }

    this.logCache.set(repoName, item);
    this._onDidChangeLogData.fire(undefined);
    this.revealSource(repoName);
    // First page is fetched lazily, when the node is expanded.
  }

  public async openFileRemoteCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const ri = item.repo.getPathNormalizer().parse(commit._);
    if ((await checkIfFile(ri, false)) === false) {
      return;
    }
    const parent = (element.parent as ILogTreeItem).data as ISvnLogEntry;
    return openFileRemote(item.repo, ri.remoteFullPath, parent.revision);
  }

  public async openFileLocal(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const ri = item.repo.getPathNormalizer().parse(commit._);
    if (!(await checkIfFile(ri, true))) {
      return;
    }
    await commands.executeCommand("vscode.open", unwrap(ri.localFullPath));
  }

  /**
   * Row action: open blame for the file as it was at the row's revision, so
   * each blame line names who last touched it *up to that commit*.
   */
  public async blameAtRevisionCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const ri = item.repo.getPathNormalizer().parse(commit._);
    if (!(await checkIfFile(ri, true))) {
      return;
    }
    const parent = (element.parent as ILogTreeItem).data as ISvnLogEntry;
    await commands.executeCommand(
      "svn.blame",
      unwrap(ri.localFullPath),
      `1:${parent.revision}`
    );
  }

  /**
   * The working-copy repository behind a log source, or `undefined` with a
   * message when the source is a bare URL (no local files to operate on).
   *
   * The cache key is the source URL, not a checkout: two open working copies
   * of the same branch share one log source. Acting on whichever instance
   * happened to be cached first silently targeted the *other* checkout, and
   * a checkout whose folder was removed from the workspace stayed the target
   * even after disposal. Resolution therefore happens at action time against
   * the *live* repositories; several matches make the user choose, so the
   * target of a write is never ambiguous.
   */
  private async pickWorkingCopy(
    item: ICachedLog,
    action: string
  ): Promise<Repository | undefined> {
    const targetUrl = item.svnTarget.toString(true);
    const matches: Repository[] = [];

    const consider = (repo: Repository) => {
      if (!matches.includes(repo)) {
        matches.push(repo);
      }
    };

    // The instance the source was created from, while it is still open —
    // a source aimed at a *path inside* the checkout (its URL is deeper than
    // the branch root) is otherwise not matchable by branch root.
    if (
      item.repo instanceof Repository &&
      this.sourceControlManager.getOpenRepository(item.repo)
    ) {
      consider(item.repo);
    }

    for (const repo of this.sourceControlManager.repositories) {
      try {
        const branch = repo.branchRoot.toString(true);
        if (
          targetUrl === branch ||
          targetUrl.startsWith(branch.replace(/\/+$/, "") + "/")
        ) {
          consider(repo);
        }
      } catch {
        // Repository info not read yet — it cannot confirm its URL.
      }
    }

    if (matches.length === 0) {
      window.showWarningMessage(
        l10n.t(
          "{0} requires a checked-out working copy; this log source is a repository URL.",
          action
        )
      );
      return undefined;
    }

    if (matches.length === 1) {
      return matches[0];
    }

    const picked = await window.showQuickPick(
      matches.map(repo => ({
        label: path.basename(repo.workspaceRoot),
        description: repo.workspaceRoot,
        repo
      })),
      {
        placeHolder: l10n.t(
          "{0}: several working copies share this URL — pick the target",
          action
        )
      }
    );

    return picked?.repo;
  }

  /**
   * TortoiseSVN's "revert this revision": record the inverse of a commit in
   * the working copy. The change is not committed — SVN does not allow
   * rewriting history that way — it waits in the SCM view like any other edit.
   */
  public async revertRevisionCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = this.getCached(element);
    const repo = await this.pickWorkingCopy(item, l10n.t("Undoing a revision"));
    if (!repo) {
      return;
    }

    const confirmed = await confirmAction(
      l10n.t(
        "Apply the reverse of r{0} to the working copy at {1}? This creates only local, uncommitted changes. Repository history is not changed.",
        commit.revision,
        repo.workspaceRoot
      ),
      l10n.t("Apply reverse changes locally")
    );
    if (!confirmed) {
      return;
    }

    try {
      await repo.reverseMerge(commit.revision);
      window.showInformationMessage(
        l10n.t(
          "Applied the reverse of r{0} locally. Review the changes before committing.",
          commit.revision
        )
      );
      commands.executeCommand("workbench.view.scm");
    } catch (error) {
      await this.reportMergeFailure(error, repo);
    }
  }

  /**
   * `svn merge -c -REV` has two everyday failure modes with a specific fix,
   * and dumping the raw SVN error leaves the user to work that out: a
   * mixed-revision working copy must be updated first (E195020), and paths
   * with outstanding merges or local changes must be dealt with first.
   */
  private async reportMergeFailure(error: unknown, repo: Repository) {
    const stderr = String(
      (error as { stderrFormated?: string; stderr?: string; message?: string })
        ?.stderrFormated ??
        (error as { stderr?: string })?.stderr ??
        (error as Error)?.message ??
        error
    );

    switch (classifyReverseMergeError(stderr)) {
      case "mixed-revisions": {
        const update = await window.showErrorMessage(
          l10n.t(
            "The working copy has mixed revisions. Update it first, then undo the revision again."
          ),
          l10n.t("Update now")
        );
        if (update) {
          await commands.executeCommand("svn.update");
        }
        return;
      }
      case "local-changes":
        window.showErrorMessage(
          l10n.t(
            "Undoing this revision merges into files that have local modifications. Commit or revert them first."
          )
        );
        return;
      default:
        window.showErrorMessage(l10n.t("Undo revision failed: {0}", stderr));
        console.error("SVN: reverse merge failed", error, repo.root);
    }
  }

  /**
   * "Update to this revision" for a commit node: pins the whole working copy
   * to that revision (`svn update -r REV`).
   */
  public async updateToCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = this.getCached(element);
    const repo = await this.pickWorkingCopy(
      item,
      l10n.t("Updating to a revision")
    );
    if (!repo) {
      return;
    }

    const answer = await window.showWarningMessage(
      l10n.t(
        "Update the working copy at {1} to r{0}? Files newer than that revision will be temporarily reverted on disk.",
        commit.revision,
        repo.workspaceRoot
      ),
      { modal: true },
      l10n.t("Update to r{0}", commit.revision)
    );
    if (!answer) {
      return;
    }

    try {
      const result = await repo.updateToRevision(undefined, commit.revision);
      window.showInformationMessage(result);
    } catch (error) {
      await handleSvnError(error, "updateToRevision", repo.root);
    }
  }

  /**
   * "Revert this file to this revision": overwrite the working-copy file with
   * its content at the commit's revision, leaving it as a local modification.
   *
   * Unlike the whole-working-copy update above, this works on one path and
   * keeps the rest of the checkout where it is.
   */
  public async revertPathToCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const repo = await this.pickWorkingCopy(item, l10n.t("Reverting a file"));
    if (!repo) {
      return;
    }

    if (commit.kind === "dir") {
      window.showInformationMessage(
        l10n.t("{0} is a directory; select a file inside it instead.", commit._)
      );
      return;
    }

    const parent = (element.parent as ILogTreeItem).data as ISvnLogEntry;
    // Resolve against the *picked* working copy, not the cached instance the
    // source was created from — with two checkouts of one URL they differ.
    const localPath = resolveWorkingCopyPath(commit._, repo.svnInfo);

    if (!localPath) {
      window.showWarningMessage(
        l10n.t("{0} is not inside this working copy.", commit._)
      );
      return;
    }

    // A path deleted in this very revision has nothing to restore *at* it;
    // its content is the one from before the deletion.
    const revision =
      commit.action === "D"
        ? String(Number.parseInt(parent.revision, 10) - 1)
        : parent.revision;

    const answer = await window.showWarningMessage(
      l10n.t(
        "Overwrite {0} in {2} with its content at r{1}? The change is left uncommitted.",
        path.basename(localPath.fsPath),
        revision,
        repo.workspaceRoot
      ),
      { modal: true },
      l10n.t("Revert file")
    );
    if (!answer) {
      return;
    }

    try {
      await revertFileToRevision(repo, commit._, revision, localPath);
      window.showInformationMessage(
        l10n.t(
          "{0} now matches r{1} and is ready to commit.",
          path.basename(localPath.fsPath),
          revision
        )
      );
    } catch (error) {
      await handleSvnError(error, "revertFileToRevision", repo.root);
    }
  }

  /**
   * "Compare with…": diff the selected path at its commit against the same
   * path at a revision the user types, or against the path on disk.
   */
  public async compareWithCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const parent = (element.parent as ILogTreeItem).data as ISvnLogEntry;

    if (commit.kind === "dir") {
      window.showInformationMessage(
        l10n.t("{0} is a directory; select a file inside it instead.", commit._)
      );
      return;
    }

    const input = await window.showInputBox({
      prompt: l10n.t(
        "Compare r{0} with (revision, HEAD, or BASE)",
        parent.revision
      ),
      value: String(Math.max(1, Number.parseInt(parent.revision, 10) - 1)),
      placeHolder: "HEAD",
      validateInput: value => {
        const v = value.trim();
        return v === "" ||
          /^(HEAD|BASE|COMMITTED|PREV)$/i.test(v) ||
          /^\d+$/.test(v)
          ? undefined
          : l10n.t("Enter a revision number or HEAD, BASE, COMMITTED, PREV");
      }
    });

    if (!input) {
      return;
    }

    const other = input.trim().toUpperCase();
    const ri = item.repo.getPathNormalizer().parse(commit._);

    const left = await downloadFile(item.repo, ri.remoteFullPath, other);
    const right = await downloadFile(
      item.repo,
      ri.remoteFullPath,
      parent.revision
    );

    const title = `${path.basename(commit._)} (${other} : r${parent.revision})`;
    return commands.executeCommand("vscode.diff", left, right, title, {
      preview: true
    });
  }

  /**
   * Diff for one changed path of a commit.
   *
   * The previous revision is resolved by following the path's own history
   * (`svn log -q -l 1 -r REV:1 PATH`), not by taking "the second entry of the
   * full log with limit 2": for a file that was not touched for many
   * revisions that older entry belongs to an unrelated commit, and the diff
   * compared the wrong two revisions.
   */
  public async openDiffCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const parent = (element.parent as ILogTreeItem).data as ISvnLogEntry;

    // `svn cat` (what a diff is built from) refuses a directory, and a
    // directory has no meaningful line diff. `svn log -v` labels these with
    // `kind="dir"`; without this check the click fails with a raw SVN error.
    if (commit.kind === "dir") {
      window.showInformationMessage(
        l10n.t(
          "{0} is a directory; expand the commit to see the files it changed.",
          commit._
        )
      );
      return;
    }

    return openEntryDiff(item.repo, commit._, parent.revision, commit.action);
  }

  /**
   * Refresh one repository node, or the whole view when called with no
   * argument (from the view title button).
   */
  public async refresh(element?: ILogTreeItem, fetchMoreClick?: boolean) {
    if (element === undefined) {
      this.syncRepositories();
      for (const [key, source] of this.logCache) {
        if (source.entries.length || source.failure || source.isComplete) {
          await this.reload(key).catch(() => {
            /* 已在对应节点显示重试入口 */
          });
        }
      }
      return;
    }

    if (element.kind !== LogTreeItemKind.Repo) return;
    const key = (element.data as SvnPath).toString();
    try {
      if (
        fetchMoreClick &&
        this.logCache.get(key)?.failure?.action === "loadAll"
      ) {
        await this.loadAll(key);
      } else if (fetchMoreClick) {
        await this.loadMore(key);
      } else {
        await this.reload(key);
      }
    } catch {
      // query 已通知所有视图，树节点直接显示失败原因与重试操作。
    }
  }

  /**
   * Log for one local path (file or folder), as a separate source in the view.
   *
   * Adding rather than replacing keeps the repository-level log available;
   * the entry is marked user-added so removing it is a single context-menu
   * action instead of "refresh loses it".
   */
  private async showPathLogCmd(fsPath: string) {
    const repo = this.sourceControlManager.getRepository(fsPath);

    if (!repo) {
      window.showWarningMessage(
        l10n.t("{0} is not under version control", path.basename(fsPath))
      );
      return;
    }

    let info;
    try {
      // `svn info` resolves the URL for both files and folders, including
      // paths inside the working copy that are themselves externals.
      info = await repo.getInfo(fixPegRevision(fsPath));
    } catch (error) {
      await window.showWarningMessage(
        l10n.t(
          "Unable to read SVN info for {0}: {1}",
          path.basename(fsPath),
          String(error)
        )
      );
      return;
    }

    // A locally deleted file (or any path SVN does not track at HEAD) makes
    // `svn info` exit 0 with an empty `<info>` element, so the failure is an
    // absent `url`, not an exception. Passing `undefined` on would build a
    // log source out of nothing and fail later inside `Uri.parse`.
    if (!info.url) {
      window.showWarningMessage(
        l10n.t(
          "{0} has no URL at HEAD — it may be deleted or not under version control.",
          path.basename(fsPath)
        )
      );
      return;
    }

    const target = Uri.parse(info.url);
    const root = repo.branchRoot.toString(true).replace(/[/]+$/, "");
    const key = target.toString(true);
    // 外部检出可能指向其他仓库，不能把它关联到外层工作副本。
    const local =
      key === root || key.startsWith(root + "/")
        ? { repo, baseRevision: parseInt(info.revision, 10) }
        : undefined;
    await this.addRepolike(target, "HEAD", local);
    await commands.executeCommand("repologTable.focus");
  }

  /** The view title "Show log for repository root" command. */
  private async openRepoLogCmd(_element?: ILogTreeItem) {
    const repos = this.sourceControlManager.repositories;

    if (repos.length === 0) {
      window.showWarningMessage(l10n.t("No SVN repository is open"));
      return;
    }

    let target: Repository;
    if (repos.length === 1) {
      target = repos[0];
    } else {
      const picked = await window.showQuickPick(
        repos.map(r => ({
          label: path.basename(r.workspaceRoot),
          description: path.dirname(r.workspaceRoot),
          repo: r
        })),
        { placeHolder: l10n.t("Select a repository") }
      );
      if (!picked) {
        return;
      }
      target = picked.repo;
    }

    await this.addRepolike(target.repositoryRoot, "HEAD");
  }

  /**
   * The working-copy path for a logged path, when it is inside the checkout.
   * Exposed for tests and for callers that want to jump to the local file.
   */
  public workingCopyPathOf(
    element: ILogTreeItem,
    commitPath: ISvnLogEntryPath
  ): Uri | undefined {
    const cached = this.getCached(element);
    const repo = cached.repo;

    // Only a working-copy repository carries `svn info`; a remote one has no
    // local files.
    if (!(repo instanceof Repository)) {
      return undefined;
    }

    return resolveWorkingCopyPath(commitPath._, repo.svnInfo);
  }
}
