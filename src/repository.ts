import * as path from "path";
import { clearInterval, setInterval } from "timers";
import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  Memento,
  ProgressLocation,
  scm,
  SecretStorage,
  SourceControl,
  SourceControlInputBox,
  TextDocument,
  Uri,
  l10n,
  window,
  workspace
} from "vscode";
import {
  IAuth,
  IFileStatus,
  IOperations,
  ISvnInfo,
  ISvnResourceGroup,
  Operation,
  RepositoryState,
  Status,
  SvnDepth,
  SvnUriAction,
  ISvnPathChange,
  IStoredAuth,
  ISvnListItem,
  ISvnBlameInfo,
  ISvnLogEntry
} from "./common/types";
import { isCancellationError } from "./cancellation";
import { debounce, globalSequentialize, memoize, throttle } from "./decorators";
import { exists } from "./fs";
import { configuration } from "./helpers/configuration";
import OperationsImpl from "./operationsImpl";
import { PathNormalizer } from "./pathNormalizer";
import { IRemoteRepository } from "./remoteRepository";
import { Resource } from "./resource";
import {
  classifyStatuses,
  withoutExternalChildren
} from "./statusClassification";
import { StatusBarCommands } from "./statusbar/statusBarCommands";
import { operationTitle } from "./statusbar/syncStatusBar";
import { SvnDecorations } from "./decorationProvider";
import { SvnHistoryProvider } from "./historyProvider";
import { isUnsupportedApiProposal } from "./helpers/optionalApi";
import { svnErrorCodes } from "./svn";
import { Repository as BaseRepository } from "./svnRepository";
import { toSvnUri } from "./uri";
// i18n migrated to l10n
import {
  anyEvent,
  dispose,
  eventToPromise,
  filterEvent,
  getSvnDir,
  isDescendant,
  isReadOnly,
  normalizePath,
  timeout,
  toDisposable
} from "./util";
import { match } from "./util/globMatch";
import { RepositoryFilesWatcher } from "./watchers/repositoryFilesWatcher";

/** Polling can be disabled independently of a manual check and its result. */
export type RemoteCheck =
  | { kind: "unchecked" | "checking" | "checked" }
  | { kind: "failed"; message: string; hasResult: boolean };

/** Count each working-copy path once, not XML entries or server-side locks. */
function remotePaths(root: string, statuses: IFileStatus[]): IFileStatus[] {
  const paths = new Map<string, IFileStatus>();
  for (const status of statuses) {
    const remote = status.reposStatus;
    if (!remote) continue;
    if (
      (remote.item === Status.NONE || remote.item === Status.NORMAL) &&
      remote.props !== Status.MODIFIED
    ) {
      continue;
    }

    const absolute = path.resolve(root, status.path.replace(/\\/g, "/"));
    if (!isDescendant(root, absolute)) continue;
    const relative = path.relative(root, absolute) || ".";
    paths.set(normalizePath(relative), { ...status, path: relative });
  }
  return [...paths.values()];
}

function shouldShowProgress(operation: Operation): boolean {
  switch (operation) {
    case Operation.CurrentBranch:
    case Operation.Show:
    case Operation.Info:
    case Operation.Patch:
    case Operation.Blame:
      return false;
    default:
      return true;
  }
}

export class Repository implements IRemoteRepository {
  public sourceControl: SourceControl;
  public statusBar: StatusBarCommands;
  public historyProvider: SvnHistoryProvider | undefined;
  public changes: ISvnResourceGroup;
  public stagedChanges: ISvnResourceGroup;
  public stagedUris: Set<string> = new Set();
  public unversioned: ISvnResourceGroup;
  public changelists: Map<string, ISvnResourceGroup> = new Map();
  public conflicts: ISvnResourceGroup;
  private workspaceState: Memento;
  /** Per-workspace persistent state, for one-time notices and user choices. */
  public get memento(): Memento {
    return this.workspaceState;
  }
  public statusIgnored: IFileStatus[] = [];
  public statusExternal: IFileStatus[] = [];
  private disposables: Disposable[] = [];
  public currentBranch = "";
  /** Working-copy revision as last reported by `svn info` (for status bar). */
  public currentRevision = "";
  public remoteChangeStatuses: IFileStatus[] = [];
  private snapshotUrl?: string;
  public get remoteSnapshotUrl(): string | undefined {
    return this.snapshotUrl;
  }

  private clearRemoteSnapshot() {
    const hadChanges = this.remoteChangedFiles > 0;
    this.snapshotUrl = undefined;
    this.remoteChangeStatuses = [];
    this._remoteCheck = { kind: "unchecked" };
    if (hadChanges) this._onDidChangeRemoteChangedFiles.fire();
    this._onDidChangeRemoteCheck.fire();
  }
  public get remoteChangedFiles(): number {
    return this.remoteChangeStatuses.length;
  }
  private _remoteCheck: RemoteCheck = { kind: "unchecked" };
  public get remoteCheck(): RemoteCheck {
    return this._remoteCheck;
  }
  public get remotePollingEnabled(): boolean {
    return configuration.get<number>("remoteChanges.checkFrequency", 300) > 0;
  }
  public isIncomplete: boolean = false;
  public needCleanUp: boolean = false;
  private remoteChangedUpdateInterval?: ReturnType<typeof setInterval>;
  /** A file change arrived while a status scan was running; scan again after. */
  private statusPendingAfterCurrent = false;
  private deletedUris: Uri[] = [];
  private canSaveAuth: boolean = false;

  private lastPromptAuth?: Thenable<IAuth | undefined>;

  private _fsWatcher: RepositoryFilesWatcher;
  public get fsWatcher() {
    return this._fsWatcher;
  }

  private _onDidChangeRepository = new EventEmitter<Uri>();
  public readonly onDidChangeRepository: Event<Uri> =
    this._onDidChangeRepository.event;

  private _onDidChangeState = new EventEmitter<RepositoryState>();
  public readonly onDidChangeState: Event<RepositoryState> =
    this._onDidChangeState.event;

  private _onDidChangeStatus = new EventEmitter<void>();
  public readonly onDidChangeStatus: Event<void> =
    this._onDidChangeStatus.event;

  private _onDidChangeRemoteCheck = new EventEmitter<void>();
  public readonly onDidChangeRemoteCheck = this._onDidChangeRemoteCheck.event;

  private _onDidChangeRemoteChangedFiles = new EventEmitter<void>();
  public readonly onDidChangeRemoteChangedFile: Event<void> =
    this._onDidChangeRemoteChangedFiles.event;

  private _onRunOperation = new EventEmitter<Operation>();
  public readonly onRunOperation: Event<Operation> = this._onRunOperation.event;

  private _onDidRunOperation = new EventEmitter<Operation>();
  public readonly onDidRunOperation: Event<Operation> =
    this._onDidRunOperation.event;

  @memoize
  get onDidChangeOperations(): Event<void> {
    return anyEvent(
      this.onRunOperation as Event<any>,
      this.onDidRunOperation as Event<any>
    );
  }

  private _operations = new OperationsImpl();
  get operations(): IOperations {
    return this._operations;
  }

  private _state = RepositoryState.Idle;
  get state(): RepositoryState {
    return this._state;
  }
  set state(state: RepositoryState) {
    this._state = state;
    this._onDidChangeState.fire(state);

    this.changes.resourceStates = [];
    this.stagedChanges.resourceStates = [];
    this.unversioned.resourceStates = [];
    this.conflicts.resourceStates = [];
    this.changelists.forEach((group, _changelist) => {
      group.resourceStates = [];
    });

    this.isIncomplete = false;
    this.needCleanUp = false;
  }

  get root(): string {
    return this.repository.root;
  }

  get workspaceRoot(): string {
    return this.repository.workspaceRoot;
  }

  /** 'svn://repo.x/branches/b1' e.g. */
  get branchRoot(): Uri {
    return Uri.parse(this.repository.info.url);
  }

  /** 'svn://repo.x' — the repository root, above every branch (TortoiseSVN's
   * "Show log" default when the working copy is a whole branch checkout). */
  get repositoryRoot(): Uri {
    return Uri.parse(this.repository.info.repository.root);
  }

  /** Parsed `svn info` for the working copy itself. */
  get svnInfo(): ISvnInfo {
    return this.repository.info;
  }

  get inputBox(): SourceControlInputBox {
    return this.sourceControl.inputBox;
  }

  get username(): string | undefined {
    return this.repository.username;
  }

  set username(username: string | undefined) {
    this.repository.username = username;
  }

  get password(): string | undefined {
    return this.repository.password;
  }

  set password(password: string | undefined) {
    this.repository.password = password;
  }

  private get stagedStateKey(): string {
    return `svn.stagedUris.${this.repository.workspaceRoot}`;
  }

  /**
   * Normalize a file path for use as a staged-set key.
   *
   * Windows paths are case-insensitive: the same file can arrive as
   * `C:\wc\Foo.ts` from the explorer and `c:\wc\foo.ts` from a CLI invocation.
   * Without normalization the staged state would silently drop when the
   * casing changes between sessions.
   */
  public normalizeStageKey(fsPath: string): string {
    return process.platform === "win32" ? fsPath.toLowerCase() : fsPath;
  }

  private loadStagedUris(): Set<string> {
    const stored = this.workspaceState.get<string[]>(this.stagedStateKey, []);
    // Migrate keys written before case normalization was introduced.
    return new Set(stored.map(k => this.normalizeStageKey(k)));
  }

  public saveStagedUris() {
    this.workspaceState.update(
      this.stagedStateKey,
      Array.from(this.stagedUris)
    );
  }

  constructor(
    public repository: BaseRepository,
    private secrets: SecretStorage,
    workspaceState: Memento
  ) {
    this._fsWatcher = new RepositoryFilesWatcher(repository.root);
    this.disposables.push(this._fsWatcher);

    this._fsWatcher.onDidAny(this.onFSChange, this, this.disposables);
    this._fsWatcher.onDidSvnAny(
      async (e: Uri) => {
        await this.onDidAnyFileChanged(e);
      },
      this,
      this.disposables
    );

    this.sourceControl = scm.createSourceControl(
      "svn",
      "SVN",
      Uri.file(repository.workspaceRoot)
    );

    this.sourceControl.count = 0;
    this.sourceControl.inputBox.placeholder = l10n.t(
      "Commit message ({0} to commit staged changes)",
      process.platform === "darwin" ? "⌘ Enter" : "Ctrl+Enter"
    );
    this.sourceControl.acceptInputCommand = {
      command: "svn.commitWithMessage",
      title: "commit",
      arguments: [this.sourceControl]
    };
    this.sourceControl.quickDiffProvider = this;
    this.disposables.push(this.sourceControl);

    // Register History Provider for SCM Graph view. This uses a proposed API,
    // which hosts such as Cursor refuse; a failure here must not prevent the
    // repository itself from opening, so it is isolated.
    try {
      this.historyProvider = new SvnHistoryProvider(repository);
      // 提供者已开始异步查询；即使宿主拒绝注册，也必须随工作副本一起释放。
      this.disposables.push(this.historyProvider);
      this.sourceControl.historyProvider = this.historyProvider;
    } catch (error) {
      if (isUnsupportedApiProposal(error, "scmHistoryProvider")) {
        // 宿主未开放该提案 API：功能降级，不应当作扩展实现错误记录堆栈。
        console.info(
          "SVN: SCM history API is unavailable in this host; history integration is disabled."
        );
      } else {
        console.warn("Unable to register the SCM history provider", error);
      }
    }

    this.statusBar = new StatusBarCommands(this);
    this.disposables.push(this.statusBar, this._onDidChangeRemoteCheck);
    this.sourceControl.statusBarCommands = this.statusBar.commands;
    this.statusBar.onDidChange(
      () => (this.sourceControl.statusBarCommands = this.statusBar.commands),
      null,
      this.disposables
    );

    this.workspaceState = workspaceState;
    this.stagedUris = this.loadStagedUris();

    this.stagedChanges = this.sourceControl.createResourceGroup(
      "staged",
      l10n.t("Staged Changes")
    ) as ISvnResourceGroup;
    this.changes = this.sourceControl.createResourceGroup(
      "changes",
      l10n.t("Changes")
    ) as ISvnResourceGroup;
    this.conflicts = this.sourceControl.createResourceGroup(
      "conflicts",
      l10n.t("Conflicts")
    ) as ISvnResourceGroup;
    this.unversioned = this.sourceControl.createResourceGroup(
      "unversioned",
      l10n.t("Unversioned")
    ) as ISvnResourceGroup;

    this.changes.hideWhenEmpty = true;
    this.stagedChanges.hideWhenEmpty = false;
    this.unversioned.hideWhenEmpty = true;
    this.conflicts.hideWhenEmpty = true;

    this.disposables.push(this.changes);
    this.disposables.push(this.stagedChanges);
    this.disposables.push(this.conflicts);

    // The this.unversioned can recreated by update state model
    this.disposables.push(toDisposable(() => this.unversioned.dispose()));

    // Dispose the setInterval of Remote Changes
    this.disposables.push(
      toDisposable(() => {
        if (this.remoteChangedUpdateInterval) {
          clearInterval(this.remoteChangedUpdateInterval);
        }
      })
    );

    // For each deleted file, append to list
    this._fsWatcher.onDidWorkspaceDelete(
      uri => this.deletedUris.push(uri),
      this,
      this.disposables
    );

    // Only check deleted files after the status list is fully updated
    this.onDidChangeStatus(this.actionForDeletedFiles, this, this.disposables);

    this.createRemoteChangedInterval();

    this.updateRemoteChangedFiles();

    // On change config, dispose current interval and create a new. Pushed into
    // `disposables`: otherwise the listener survives dispose() and can start a
    // fresh interval for a repository that no longer exists.
    this.disposables.push(
      configuration.onDidChange(e => {
        if (e.affectsConfiguration("svn.remoteChanges.checkFrequency")) {
          if (this.remoteChangedUpdateInterval) {
            clearInterval(this.remoteChangedUpdateInterval);
          }

          this.createRemoteChangedInterval();
          this._onDidChangeRemoteCheck.fire();
          this.updateRemoteChangedFiles();
        }
      })
    );

    this.status();

    // Register file decoration provider for explorer/editor decorations
    const svnDecorations = new SvnDecorations(() => {
      const groups: ISvnResourceGroup[] = [
        this.changes,
        this.stagedChanges,
        this.conflicts,
        this.unversioned
      ];
      this.changelists.forEach(group => groups.push(group));
      return groups;
    }, this.onDidChangeStatus);
    this.disposables.push(svnDecorations);

    this.disposables.push(
      workspace.onDidSaveTextDocument(document => {
        this.onDidSaveTextDocument(document);
      })
    );
  }

  @debounce(1000)
  private async onDidAnyFileChanged(e: Uri) {
    // 关闭工作副本时，文件监视器的防抖回调可能已经排队。
    if (this.isDisposed()) return;
    try {
      await this.repository.updateInfo();
    } catch (error) {
      if (this.isDisposed()) return;
      // This method runs from a debounced timer: an escaped rejection (for
      // example `svn info` hitting svn.timeout.local) would surface as an
      // unhandled promise rejection in the extension host.
      console.warn("SVN: unable to refresh repository info", error);
    }
    if (!this.isDisposed()) this._onDidChangeRepository.fire(e);
  }

  private createRemoteChangedInterval() {
    const updateFreq = configuration.get<number>(
      "remoteChanges.checkFrequency",
      300
    );

    if (updateFreq <= 0) {
      return;
    }

    this.remoteChangedUpdateInterval = setInterval(() => {
      this.updateRemoteChangedFiles();
    }, 1000 * updateFreq);
  }

  /**
   * Check all recently deleted files and compare with svn status "missing"
   */
  @debounce(1000)
  private async actionForDeletedFiles() {
    if (this.isDisposed() || !this.deletedUris.length) {
      return;
    }

    const allUris = this.deletedUris;
    this.deletedUris = [];

    const actionForDeletedFiles = configuration.get<string>(
      "delete.actionForDeletedFiles",
      "prompt"
    );

    if (actionForDeletedFiles === "none") {
      return;
    }

    const resources = allUris
      .map(uri => this.getResourceFromFile(uri))
      .filter(
        resource => resource && resource.type === Status.MISSING
      ) as Resource[];

    let uris = resources.map(resource => resource.resourceUri);

    if (!uris.length) {
      return;
    }

    const ignoredRulesForDeletedFiles = configuration.get<string[]>(
      "delete.ignoredRulesForDeletedFiles",
      []
    );
    const rules = ignoredRulesForDeletedFiles.map(ignored => match(ignored));

    if (rules.length) {
      uris = uris.filter(uri => {
        // Check first for relative URL (Better for workspace configuration)
        const relativePath = this.repository.removeAbsolutePath(uri.fsPath);

        // If some match, remove from list
        return !rules.some(
          rule => rule.match(relativePath) || rule.match(uri.fsPath)
        );
      });
    }

    if (!uris.length) {
      return;
    }

    if (actionForDeletedFiles === "remove") {
      return this.removeFiles(
        uris.map(uri => uri.fsPath),
        false
      );
    } else if (actionForDeletedFiles === "prompt") {
      return commands.executeCommand("svn.promptRemove", ...uris);
    }

    return;
  }

  @debounce(1000)
  public async updateRemoteChangedFiles() {
    if (this.isDisposed()) return;

    if (this.remotePollingEnabled) {
      // The view reports the failure in place, without polling notifications.
      // readModelState already updates the history provider after a scan.
      try {
        await this.refreshRemoteChangesNow();
      } catch (error) {
        if (!this.isDisposed() && !isCancellationError(error)) {
          console.warn(
            "SVN: remote change check failed",
            this.workspaceRoot,
            error
          );
        }
      }
    }
  }

  /**
   * Manual "refresh remote changes". Unlike the polling path this ignores the
   * configured check frequency and awaits the scan, so the caller can tell
   * the user when the list was actually refreshed — or that it failed and
   * the visible list is stale.
   */
  public async refreshRemoteChangesNow(): Promise<void> {
    await this.run(Operation.StatusRemote);
  }

  private onFSChange(_uri: Uri): void {
    const autorefresh = configuration.get<boolean>("autorefresh");

    if (!autorefresh) {
      return;
    }

    // Only a status scan already in flight makes this refresh redundant, and
    // even then the work must not be dropped: if this is the last change the
    // user makes, nothing else would pick it up and the SCM view would stay
    // stale. Remember it and run one more scan once the current one ends.
    if (this.operations.isRunning(Operation.Status)) {
      this.statusPendingAfterCurrent = true;
      return;
    }

    this.eventuallyUpdateWhenIdleAndWait();
  }

  @debounce(1000)
  private eventuallyUpdateWhenIdleAndWait(): void {
    this.updateWhenIdleAndWait().catch(() => {
      // Already reported by the operation itself; a failed refresh must not
      // surface as an unhandled rejection.
    });
  }

  @throttle
  private async updateWhenIdleAndWait(): Promise<void> {
    await this.whenIdleAndFocused();

    this.statusPendingAfterCurrent = false;
    await this.status();

    // Changes seen while this scan was running need another pass.
    if (this.statusPendingAfterCurrent) {
      this.eventuallyUpdateWhenIdleAndWait();
    }

    await timeout(5000);
  }

  public async whenIdleAndFocused(): Promise<void> {
    while (true) {
      if (!this.operations.isIdle()) {
        // Do not wait on `onDidRunOperation` alone: if the running operation
        // never finishes (a hung SVN process), that event never fires and the
        // refresh stays pending forever. Poll instead, so the refresh resumes
        // as soon as the operation ends.
        await this.waitForOperationToFinish();
        continue;
      }

      if (!window.state.focused) {
        const onDidFocusWindow = filterEvent(
          window.onDidChangeWindowState,
          e => e.focused
        );
        await eventToPromise(onDidFocusWindow);
        continue;
      }

      return;
    }
  }

  /** Resolve when no operation runs, or after a short poll, whichever first. */
  private waitForOperationToFinish(): Promise<void> {
    return new Promise<void>(resolve => {
      const listener = this.onDidRunOperation(() => {
        if (this.operations.isIdle()) {
          listener.dispose();
          clearInterval(poll);
          resolve();
        }
      });

      const poll = setInterval(() => {
        if (this.operations.isIdle()) {
          listener.dispose();
          clearInterval(poll);
          resolve();
        }
      }, 1000);
    });
  }

  public updateModelState(checkRemoteChanges = false): Promise<void> {
    // Coalesce like requests only. A local refresh must neither replace a
    // queued remote scan nor fail a successful update if that scan goes offline.
    // readModelState still serializes access to the shared SCM model.
    return checkRemoteChanges
      ? this.updateRemoteModelState()
      : this.updateLocalModelState();
  }

  @throttle
  private updateLocalModelState(): Promise<void> {
    return this.readModelState(false);
  }

  @throttle
  private async updateRemoteModelState(): Promise<void> {
    // 节流队列中的请求可能在工作副本关闭后才轮到执行。
    if (this.isDisposed()) return;
    const previous = this._remoteCheck;
    const checking = { kind: "checking" } as const;
    this._remoteCheck = checking;
    this._onDidChangeRemoteCheck.fire();
    try {
      await this.readModelState(true, checking);
      if (this._remoteCheck !== checking) return;
      this._remoteCheck = this.isDisposed() ? previous : { kind: "checked" };
    } catch (error) {
      if (this._remoteCheck !== checking) throw error;
      this._remoteCheck =
        this.isDisposed() || isCancellationError(error)
          ? previous
          : {
              kind: "failed",
              hasResult:
                previous.kind === "checked" ||
                (previous.kind === "failed" && previous.hasResult),
              message: error instanceof Error ? error.message : String(error)
            };
      throw error;
    } finally {
      if (!this.isDisposed()) this._onDidChangeRemoteCheck.fire();
    }
  }

  private isDisposed(): boolean {
    return this.state === RepositoryState.Disposed;
  }

  @globalSequentialize("updateModelState")
  private async readModelState(
    checkRemoteChanges: boolean,
    checking?: RemoteCheck
  ) {
    // 扫描可能还在队列中或等待 SVN 返回时，用户已经关闭了工作副本。
    if (this.isDisposed()) return;
    const changes: any[] = [];
    const unversioned: any[] = [];
    const conflicts: any[] = [];
    const changelists: Map<string, Resource[]> = new Map();

    // Keep the existing routing and cleanup flags until status has succeeded.
    // Clearing them before a failing network check could redirect an external.
    const combineExternal = configuration.get<boolean>(
      "sourceControl.combineExternalIfSameServer",
      false
    );

    const statuses =
      (await this.retryRun(async () => {
        return this.repository.getStatus({
          includeIgnored: true,
          includeExternals: combineExternal,
          checkRemoteChanges
        });
      })) || [];
    if (this.isDisposed()) return;

    const ignoreFilesExclude = configuration.get<boolean>(
      "sourceControl.ignoreFilesExclude",
      false
    );

    const ignoreSearchExclude = configuration.get<boolean>(
      "sourceControl.ignoreSearchExclude",
      false
    );

    const excludeList: string[] = [];
    if (!ignoreFilesExclude) {
      const fileConfig = workspace.getConfiguration(
        "files",
        Uri.file(this.root)
      );
      const filesToExclude = fileConfig.get<any>("exclude");

      for (const pattern in filesToExclude) {
        if (filesToExclude.hasOwnProperty(pattern)) {
          const negate = !filesToExclude[pattern];
          excludeList.push((negate ? "!" : "") + pattern);
        }
      }
    }
    if (!ignoreSearchExclude) {
      const searchConfig = workspace.getConfiguration(
        "search",
        Uri.file(this.root)
      );
      const searchToExclude = searchConfig.get<any>("exclude");

      for (const pattern in searchToExclude) {
        if (searchToExclude.hasOwnProperty(pattern)) {
          const negate = !searchToExclude[pattern];
          excludeList.push((negate ? "!" : "") + pattern);
        }
      }
    }

    this.statusExternal = statuses.filter(
      status => status.status === Status.EXTERNAL
    );

    if (combineExternal && this.statusExternal.length) {
      const repositoryUuid = await this.repository.getRepositoryUuid();
      if (this.isDisposed()) return;
      this.statusExternal = this.statusExternal.filter(
        status => repositoryUuid !== status.repositoryUuid
      );
    }

    // 外部副本会把自己覆盖的整棵子树再报一遍，这里要把那些子条目滤掉。
    const statusesRepository = withoutExternalChildren(
      statuses,
      new Set(this.statusExternal.map(external => external.path))
    );

    const hideUnversioned = configuration.get<boolean>(
      "sourceControl.hideUnversioned"
    );

    const ignoreList = configuration.get<string[]>("sourceControl.ignore");

    // 冲突残留文件（foo.mine、foo.r123…）的判断要回答「foo 本身是否也在
    // 状态里」。逐条对全量状态做线性查找是 O(未版本化 × 全部)，未版本化
    // 文件多（node_modules、构建产物）时会拖慢整次刷新，因此先建索引。
    const statusPaths = new Set(statuses.map(status => status.path));

    // 分类规则本身在 `statusClassification.ts` 里，可以脱离工作副本测试。
    const classified = classifyStatuses(statusesRepository, {
      workspaceRoot: this.workspaceRoot,
      excludeList,
      ignoreList,
      hideUnversioned,
      statusPaths
    });

    this.isIncomplete = classified.isIncomplete;
    this.needCleanUp = classified.needCleanUp;
    this.statusIgnored = classified.ignored;

    changes.push(...classified.changes);
    conflicts.push(...classified.conflicts);
    unversioned.push(...classified.unversioned);
    classified.changelists.forEach((resources, changelist) => {
      const existing = changelists.get(changelist);

      if (existing) {
        existing.push(...resources);
      } else {
        changelists.set(changelist, resources);
      }
    });

    // Split changes into staged and unstaged
    const staged: Resource[] = [];
    const unstaged: Resource[] = [];
    for (const resource of changes) {
      if (
        this.stagedUris.has(this.normalizeStageKey(resource.resourceUri.fsPath))
      ) {
        staged.push(resource);
      } else {
        unstaged.push(resource);
      }
    }

    // Clean up stagedUris for files no longer tracked as changes. Files in a
    // changelist are reported under `changelists` instead of `changes`, so they
    // must count as still present: otherwise staging a file and then putting it
    // in a changelist would silently drop the staged state.
    const allChangesPaths = new Set(
      changes.map(r => this.normalizeStageKey(r.resourceUri.fsPath))
    );
    changelists.forEach(group =>
      group.forEach(resource =>
        allChangesPaths.add(this.normalizeStageKey(resource.resourceUri.fsPath))
      )
    );
    let stagedChanged = false;
    for (const uri of this.stagedUris) {
      if (!allChangesPaths.has(uri)) {
        this.stagedUris.delete(uri);
        stagedChanged = true;
      }
    }
    if (stagedChanged) {
      this.saveStagedUris();
    }

    this.changes.resourceStates = unstaged;
    this.stagedChanges.resourceStates = staged;
    this.conflicts.resourceStates = conflicts;

    const prevChangelistsSize = this.changelists.size;

    this.changelists.forEach((group, _changelist) => {
      group.resourceStates = [];
    });

    const counts = [this.changes, this.stagedChanges, this.conflicts];

    const ignoreOnStatusCountList = configuration.get<string[]>(
      "sourceControl.ignoreOnStatusCount"
    );

    changelists.forEach((resources, changelist) => {
      let group = this.changelists.get(changelist);
      if (!group) {
        // Prefix 'changelist-' to prevent double id with 'change' or 'external'
        group = this.sourceControl.createResourceGroup(
          `changelist-${changelist}`,
          l10n.t('Changelist "{0}"', changelist)
        ) as ISvnResourceGroup;
        group.hideWhenEmpty = true;
        this.disposables.push(group);

        // Drag-and-drop onto SCM resource groups is not supported by the VS
        // Code extension API: `SourceControlResourceGroup` exposes only label,
        // hideWhenEmpty, contextValue and resourceStates, and
        // `dragAndDropController` exists only on `TreeView`. Assigning a
        // controller here would be a no-op. Changelist assignment goes through
        // the `SVN: Set changelist` command (`svn.changelist`) instead.

        this.changelists.set(changelist, group);
      }

      group.resourceStates = resources;

      if (!ignoreOnStatusCountList.includes(changelist)) {
        counts.push(group);
      }
    });

    // Recreate unversioned group to move after changelists
    if (prevChangelistsSize !== this.changelists.size) {
      // Clear the resource list before disposing: the old Resource objects may
      // still be referenced by open editors or diff views, and disposing the
      // group with a live list would leave dangling references in the SCM view.
      this.unversioned.resourceStates = [];
      this.unversioned.dispose();

      this.unversioned = this.sourceControl.createResourceGroup(
        "unversioned",
        l10n.t("Unversioned")
      ) as ISvnResourceGroup;

      this.unversioned.hideWhenEmpty = true;
    }

    this.unversioned.resourceStates = unversioned;

    if (configuration.get<boolean>("sourceControl.countUnversioned", false)) {
      counts.push(this.unversioned);
    }

    this.sourceControl.count = counts.reduce(
      (a, b) => a + b.resourceStates.length,
      0
    );

    // Resolve branch and revision before notifying listeners: the status bar
    // renders `branch@rNNN` from these values and used to show the previous
    // branch until the next status change.
    const branch = await this.getCurrentBranch();
    if (this.isDisposed()) return;
    this.currentBranch = branch;
    try {
      this.currentRevision = this.svnInfo?.revision ?? "";
    } catch {
      this.currentRevision = "";
    }

    // 同一分支上的本地刷新或网络失败保留快照；切换分支后不能再使用旧路径。
    if (checkRemoteChanges && this._remoteCheck === checking) {
      this.snapshotUrl = this.svnInfo.url;
      const previousCount = this.remoteChangedFiles;
      this.remoteChangeStatuses = remotePaths(
        this.workspaceRoot,
        classified.remoteChanges
      );
      if (previousCount !== this.remoteChangedFiles) {
        this._onDidChangeRemoteChangedFiles.fire();
      }
    } else if (this.snapshotUrl && this.snapshotUrl !== this.svnInfo.url) {
      this.clearRemoteSnapshot();
    }

    this._onDidChangeStatus.fire();

    // Update history provider refs after model state is ready
    this.historyProvider?.updateRefs().catch(() => {});

    return Promise.resolve();
  }

  /**
   * Status of individual paths, without refreshing the SCM model.
   *
   * Explorer actions resolve their targets with this instead of reading the
   * cached model, which can hide unversioned entries and is empty before the
   * first scan finishes.
   */
  public async getStatusForPaths(
    paths: string[],
    depth: "empty" | "infinity" = "infinity"
  ): Promise<IFileStatus[]> {
    return this.repository.getStatusForPaths(paths, depth);
  }

  public getResourceFromFile(uri: string | Uri): Resource | undefined {
    if (typeof uri === "string") {
      uri = Uri.file(uri);
    }

    // A staged resource lives in `stagedChanges`, not in `changes`, so it must
    // be looked up there too: otherwise commands opened from the editor (or
    // from the file's context menu) cannot find a staged file at all.
    const groups = [
      this.stagedChanges,
      this.changes,
      this.conflicts,
      this.unversioned,
      ...this.changelists.values()
    ];

    const uriString = uri.toString();

    for (const group of groups) {
      for (const resource of group.resourceStates) {
        if (
          uriString === resource.resourceUri.toString() &&
          resource instanceof Resource
        ) {
          return resource;
        }
      }
    }

    return undefined;
  }

  public provideOriginalResource(uri: Uri): Uri | undefined {
    if (uri.scheme !== "file") {
      return;
    }

    const resource = this.getResourceFromFile(uri);
    if (resource && resource.type === Status.UNVERSIONED) {
      return;
    }

    // Not has original resource for content of ".svn" folder
    if (isDescendant(path.join(this.root, getSvnDir()), uri.fsPath)) {
      return;
    }

    return toSvnUri(uri, SvnUriAction.SHOW, {}, true);
  }

  public async getBranches() {
    return this.run(Operation.List, () => this.repository.getBranches());
  }

  @throttle
  public async status() {
    return this.run(Operation.Status);
  }

  public async show(
    filePath: string | Uri,
    revision?: string
  ): Promise<string> {
    return this.run<string>(Operation.Show, () => {
      return this.repository.show(filePath, revision);
    });
  }

  public async showBuffer(
    filePath: string | Uri,
    revision?: string
  ): Promise<Buffer> {
    return this.run<Buffer>(Operation.Show, () => {
      return this.repository.showBuffer(filePath, revision);
    });
  }

  public async blame(
    filePath: string | Uri,
    revision?: string,
    force: boolean = false
  ): Promise<ISvnBlameInfo[]> {
    return this.run<ISvnBlameInfo[]>(Operation.Blame, () => {
      return this.repository.blame(filePath, revision, force);
    });
  }

  /**
   * Log metadata for several revisions in one `svn log` call (blame hover).
   * `quiet` skips the SCM progress notification: the blame views call this in
   * the background after opening a file, where a flashing progress bar on
   * every editor switch is noise rather than feedback.
   */
  public async logRevisions(
    revisions: string[],
    target?: string | Uri,
    quiet = true
  ): Promise<ISvnLogEntry[]> {
    return this.run<ISvnLogEntry[]>(
      Operation.Log,
      () => this.repository.logRevisions(revisions, target),
      { showProgress: !quiet }
    );
  }

  public async addFiles(files: string[]) {
    return this.run(Operation.Add, () => this.repository.addFiles(files));
  }

  public async lock(files: string[], message?: string, force: boolean = false) {
    return this.run(Operation.Lock, () =>
      this.repository.lock(files, message, force)
    );
  }

  public async unlock(files: string[], force: boolean = false) {
    return this.run(Operation.Lock, () => this.repository.unlock(files, force));
  }

  public async addChangelist(files: string[], changelist: string) {
    return this.run(Operation.AddChangelist, () =>
      this.repository.addChangelist(files, changelist)
    );
  }

  public async removeChangelist(files: string[]) {
    return this.run(Operation.RemoveChangelist, () =>
      this.repository.removeChangelist(files)
    );
  }

  public async getCurrentBranch() {
    return this.run(Operation.CurrentBranch, async () => {
      return this.repository.getCurrentBranch();
    });
  }

  public async newBranch(
    name: string,
    commitMessage: string = "Created new branch"
  ) {
    return this.run(Operation.NewBranch, async () => {
      await this.repository.newBranch(name, commitMessage);
      this.clearRemoteSnapshot();
      this.updateRemoteChangedFiles();
    });
  }

  public async switchBranch(name: string, force: boolean = false) {
    await this.run(Operation.SwitchBranch, async () => {
      await this.repository.switchBranch(name, force);
      this.clearRemoteSnapshot();
      this.updateRemoteChangedFiles();
    });
  }

  public async merge(
    name: string,
    reintegrate: boolean = false,
    accept_action: string = "postpone"
  ) {
    await this.run(
      Operation.Merge,
      async signal => {
        await this.repository.merge(name, reintegrate, accept_action, signal);
        this.updateRemoteChangedFiles();
      },
      { cancellable: true }
    );
  }

  public async updateRevision(
    ignoreExternals: boolean = false,
    cancellable: boolean = false,
    paths?: string[],
    depth?: "empty"
  ): Promise<string> {
    return this.run<string>(
      Operation.Update,
      async signal => {
        const response = await this.repository.update(
          ignoreExternals,
          signal,
          paths,
          depth
        );
        if (!signal?.aborted) {
          this.updateRemoteChangedFiles();
        }
        return response;
      },
      { cancellable }
    );
  }

  /**
   * Undo one revision, tortoisesvn's "revert this revision"
   * (`svn merge -c -REV`). Leaves the inverse change in the working copy.
   */
  public async reverseMerge(revision: string): Promise<string> {
    return this.run<string>(Operation.Merge, async () => {
      const response = await this.repository.reverseMerge(revision);
      this.updateRemoteChangedFiles();
      return response;
    });
  }

  /** `svn update -r REV`, for the whole working copy or one path in it. */
  public async updateToRevision(
    path: string | undefined,
    revision: string
  ): Promise<string> {
    return this.run<string>(Operation.Update, async () => {
      const response = await this.repository.updateToRevision(path, revision);
      this.updateRemoteChangedFiles();
      return response;
    });
  }

  public async resolve(files: string[], action: string) {
    return this.run(Operation.Resolve, () =>
      this.repository.resolve(files, action)
    );
  }

  public async commitFiles(
    message: string,
    files: string[],
    onCommitted?: () => void
  ) {
    return this.run(
      Operation.Commit,
      signal => this.repository.commitFiles(message, files, signal),
      {
        cancellable: true,
        refresh: async result => {
          if (!result.trim()) return this.updateModelState();
          // 修订已生成。先移除本次暂存快照，再扫描一次；刷新异常不能触发提交重试。
          try {
            onCommitted?.();
            await this.updateModelState();
          } catch (error) {
            console.warn("SVN: 提交后刷新状态失败", error);
            void window.showWarningMessage(
              l10n.t(
                "Commit succeeded, but the status of {0} could not be refreshed. Refresh Source Control instead of committing again.",
                this.workspaceRoot
              )
            );
          }
        }
      }
    );
  }

  public async revert(files: string[], depth: keyof typeof SvnDepth) {
    return this.run(Operation.Revert, () =>
      this.repository.revert(files, depth)
    );
  }

  public async info(path: string) {
    return this.run(Operation.Info, () => this.repository.getInfo(path));
  }

  public async getTextConflictInputs(path: string) {
    return this.run(Operation.Info, () =>
      this.repository.getTextConflictInputs(path)
    );
  }

  public async patch(files: string[]) {
    return this.run(Operation.Patch, () => this.repository.patch(files));
  }

  /**
   * The patch between two revisions. Used by the log window's compare action,
   * which works on remote-only log sources too, so the target is explicit.
   */
  public async diffRange(
    from: string,
    to: string,
    target?: string | Uri
  ): Promise<string> {
    return this.run(Operation.Patch, () =>
      this.repository.diffRange(from, to, target)
    );
  }

  /**
   * The patch between two revisions as raw bytes. Used by the AI analysis to
   * decode each file segment with its own encoding; `Operation.Patch` is
   * read-only, so this neither shows progress nor rescans the working copy.
   */
  public async diffRangeBuffer(
    from: string,
    to: string,
    target?: string | Uri,
    signal?: AbortSignal
  ): Promise<Buffer> {
    return this.run(Operation.Patch, () =>
      this.repository.diffRangeBuffer(from, to, target, signal)
    );
  }

  /**
   * The patch a single revision introduced. Used by the log table to count
   * added/deleted/modified lines per file; `Operation.Patch` is read-only, so
   * this neither shows progress nor rescans the working copy.
   */
  public async diffRevision(
    revision: string,
    target: string | Uri
  ): Promise<string> {
    return this.run(Operation.Patch, () =>
      this.repository.diffRevision(revision, target)
    );
  }

  public async patchBuffer(files: string[], depth?: "empty") {
    return this.run(Operation.Patch, () =>
      this.repository.patchBuffer(files, depth)
    );
  }

  public async patchChangelist(changelistName: string) {
    return this.run(Operation.Patch, () =>
      this.repository.patchChangelist(changelistName)
    );
  }

  public async applyPatch(
    patchFile: string,
    dryRun: boolean = false,
    affectedFiles?: string[]
  ) {
    return this.run(
      Operation.ApplyPatch,
      signal =>
        this.repository.applyPatch(patchFile, signal, dryRun, affectedFiles),
      { cancellable: true }
    );
  }

  public async propget(propName: string, target: string): Promise<string> {
    return this.run(Operation.Info, () =>
      this.repository.propget(propName, target)
    );
  }

  public async propgetOptional(
    propName: string,
    target: string
  ): Promise<string | undefined> {
    return this.run(Operation.Info, () =>
      this.repository.propgetOptional(propName, target)
    );
  }

  public async propset(
    propName: string,
    value: string,
    target: string
  ): Promise<void> {
    return this.run(Operation.Ignore, () =>
      this.repository.propset(propName, value, target)
    );
  }

  public async propdel(propName: string, target: string): Promise<void> {
    return this.run(Operation.Ignore, () =>
      this.repository.propdel(propName, target)
    );
  }

  public async removeFiles(files: string[], keepLocal: boolean) {
    return this.run(Operation.Remove, () =>
      this.repository.removeFiles(files, keepLocal)
    );
  }

  public async plainLog() {
    return this.run(Operation.Log, () => this.repository.plainLog());
  }

  public async plainLogBuffer() {
    return this.run(Operation.Log, () => this.repository.plainLogBuffer());
  }

  public async plainLogByRevision(revision: number) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogByRevision(revision)
    );
  }

  public async plainLogByRevisionBuffer(revision: number) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogByRevisionBuffer(revision)
    );
  }

  public async plainLogByText(search: string) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogByText(search)
    );
  }

  public async plainLogByTextStreaming(
    search: string,
    onStdout: (chunk: Buffer) => void,
    signal?: AbortSignal
  ) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogByTextStreaming(search, onStdout, signal)
    );
  }

  public async plainLogAdvancedStreaming(
    searches: string[],
    range: string | undefined,
    onStdout: (chunk: Buffer) => void,
    signal?: AbortSignal,
    limit?: number
  ) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogAdvancedStreaming(
        searches,
        range,
        onStdout,
        signal,
        limit
      )
    );
  }

  public async logAdvancedXml(
    searches: string[],
    range: string | undefined,
    signal?: AbortSignal,
    limit?: number
  ) {
    return this.run(Operation.Log, () =>
      this.repository.logAdvancedXml(searches, range, signal, limit)
    );
  }

  public async plainLogByTextBuffer(search: string) {
    return this.run(Operation.Log, () =>
      this.repository.plainLogByTextBuffer(search)
    );
  }

  public async log(
    rfrom: string,
    rto: string,
    limit: number,
    target?: string | Uri,
    search?: string,
    signal?: AbortSignal
  ) {
    return this.run(Operation.Log, () =>
      this.repository.log(rfrom, rto, limit, target, search, signal)
    );
  }

  public async lastChangedRevision(
    target: string | Uri,
    revision: string
  ): Promise<string | undefined> {
    return this.run(Operation.Log, () =>
      this.repository.lastChangedRevision(target, revision)
    );
  }

  public async logByUser(user: string) {
    return this.run(Operation.Log, () => this.repository.logByUser(user));
  }

  public async cleanup() {
    return this.run(Operation.CleanUp, () => this.repository.cleanup());
  }

  public async removeUnversioned() {
    return this.run(Operation.CleanUp, () =>
      this.repository.removeUnversioned()
    );
  }

  public async getInfo(path: string, revision?: string): Promise<ISvnInfo> {
    return this.run(Operation.Info, () =>
      this.repository.getInfo(path, revision, true)
    );
  }

  public async getChanges(): Promise<ISvnPathChange[]> {
    return this.run(Operation.Changes, () => this.repository.getChanges());
  }

  public async finishCheckout() {
    return this.run(Operation.SwitchBranch, () =>
      this.repository.finishCheckout()
    );
  }

  public async addToIgnore(
    expressions: string[],
    directory: string,
    recursive: boolean = false
  ) {
    return this.run(Operation.Ignore, () =>
      this.repository.addToIgnore(expressions, directory, recursive)
    );
  }

  public async rename(oldFile: string, newFile: string) {
    return this.run(Operation.Rename, () =>
      this.repository.rename(oldFile, newFile)
    );
  }

  public async list(filePath: string): Promise<ISvnListItem[]> {
    return this.run<ISvnListItem[]>(Operation.List, () => {
      return this.repository.ls(filePath);
    });
  }

  // ---------------------------------------------------------------------------
  // Shelve / Unshelve
  // ---------------------------------------------------------------------------

  public async shelve(
    name: string,
    files: string[],
    message?: string
  ): Promise<string> {
    return this.run(Operation.Revert, () =>
      this.repository.shelve(name, files, message)
    );
  }

  public async unshelve(name: string): Promise<string> {
    return this.run(Operation.Update, () => this.repository.unshelve(name));
  }

  public async listShelves(): Promise<string[]> {
    return this.run(Operation.Info, () => this.repository.listShelves());
  }

  public async listRepoLocks() {
    return this.run(Operation.Info, () => this.repository.listRepoLocks());
  }

  public async mergeinfo(
    sourceUrl: string,
    kind: "merged" | "eligible"
  ): Promise<string[]> {
    return this.run(Operation.Info, () =>
      this.repository.mergeinfo(sourceUrl, kind)
    );
  }

  public async getRepoUrl(): Promise<string> {
    return this.run(Operation.Info, () => this.repository.getRepoUrl());
  }

  public async dropShelve(name: string): Promise<string> {
    return this.run(Operation.Remove, () => this.repository.dropShelve(name));
  }

  public getRepositoryRoot(): string | undefined {
    return this.repository.info.repository?.root;
  }

  public getPathNormalizer(): PathNormalizer {
    return new PathNormalizer(this.repository.info);
  }

  protected getCredentialServiceName() {
    let key = "vscode.svn-scm";

    const info = this.repository.info;

    if (info.repository && info.repository.root) {
      key += ":" + info.repository.root;
    } else if (info.url) {
      key += ":" + info.url;
    }

    return key;
  }

  public async loadStoredAuths(): Promise<Array<IStoredAuth>> {
    // Prevent multiple prompts for auth
    if (this.lastPromptAuth) {
      await this.lastPromptAuth;
    }

    const secret = await this.secrets.get(this.getCredentialServiceName());

    if (typeof secret === "undefined") {
      return [];
    }

    // A corrupted secret (truncated write, manual edit) must not break the
    // whole auth retry chain — treat it as "no stored credentials".
    try {
      const credentials = JSON.parse(secret);
      if (!Array.isArray(credentials)) {
        return [];
      }
      return credentials.filter(
        (c): c is IStoredAuth =>
          c !== null &&
          typeof c === "object" &&
          typeof c.account === "string" &&
          typeof c.password === "string"
      );
    } catch {
      return [];
    }
  }

  /** Cap so the secret cannot grow without bound over the extension's life. */
  private static readonly MAX_STORED_AUTHS = 20;

  public async saveAuth(): Promise<void> {
    if (this.canSaveAuth && this.username && this.password) {
      // Replace any older entry for the same account instead of stacking
      // duplicates — otherwise every re-login grew the secret forever and a
      // changed password kept the stale one on record.
      const credentials = (await this.loadStoredAuths()).filter(
        c => c.account !== this.username
      );

      credentials.push({
        account: this.username,
        password: this.password
      });

      while (credentials.length > Repository.MAX_STORED_AUTHS) {
        credentials.shift();
      }

      await this.secrets.store(
        this.getCredentialServiceName(),
        JSON.stringify(credentials)
      );

      this.canSaveAuth = false;
    }
  }

  /** Remove one stored account. Returns whether anything was removed. */
  public async removeAuth(account: string): Promise<boolean> {
    const credentials = await this.loadStoredAuths();
    const remaining = credentials.filter(c => c.account !== account);
    if (remaining.length === credentials.length) {
      return false;
    }
    await this.secrets.store(
      this.getCredentialServiceName(),
      JSON.stringify(remaining)
    );
    return true;
  }

  /** Drop every stored credential for this repository. */
  public async clearAuths(): Promise<void> {
    await this.secrets.delete(this.getCredentialServiceName());
  }

  public async promptAuth(): Promise<IAuth | undefined> {
    // Prevent multiple prompts for auth
    if (this.lastPromptAuth) {
      return this.lastPromptAuth;
    }

    this.lastPromptAuth = commands.executeCommand("svn.promptAuth");
    const result = await this.lastPromptAuth;

    if (result) {
      this.username = result.username;
      this.password = result.password;
      this.canSaveAuth = true;
    }

    this.lastPromptAuth = undefined;
    return result;
  }

  public onDidSaveTextDocument(document: TextDocument) {
    const uriString = document.uri.toString();
    const conflict = this.conflicts.resourceStates.find(
      resource => resource.resourceUri.toString() === uriString
    );
    if (!conflict) {
      return;
    }

    // Only *text* conflicts carry merge markers. A tree or property conflict
    // never does, so the no-markers test must not auto-resolve it — saving
    // the file would otherwise silently mark it resolved with `--accept
    // working` while the structural conflict still stands.
    if (
      conflict instanceof Resource &&
      conflict.conflictKind !== undefined &&
      conflict.conflictKind !== "text"
    ) {
      return;
    }

    const text = document.getText();

    // Check for lines begin with "<<<<<<", "=======", ">>>>>>>"
    if (!/^<{7}[^]+^={7}[^]+^>{7}/m.test(text)) {
      commands.executeCommand("svn.resolved", conflict.resourceUri);
    }
  }

  private async run<T>(
    operation: Operation,
    runOperation: (signal?: AbortSignal) => Promise<T> = () =>
      Promise.resolve<any>(null),
    {
      cancellable = false,
      showProgress = true,
      refresh
    }: {
      cancellable?: boolean;
      showProgress?: boolean;
      /** 在重试范围之外处理已返回的结果，替代默认的状态扫描。 */
      refresh?: (result: T) => Promise<void>;
    } = {}
  ): Promise<T> {
    if (this.state !== RepositoryState.Idle) {
      throw new Error("Repository not initialized");
    }

    const run = async (signal?: AbortSignal) => {
      // `start` and the event belong inside the try: a listener that throws
      // synchronously would otherwise skip `finally` and leak the operation
      // count, leaving the repository permanently "busy".
      this._operations.start(operation);

      try {
        this._onRunOperation.fire(operation);

        const result = await this.retryRun(() => runOperation(signal));
        if (refresh) {
          await refresh(result);
          return result;
        }

        // A cancelled operation leaves the working copy in whatever state svn
        // reached; a status scan now would show a half-applied update as if it
        // were final. The next normal operation refreshes it.
        if (signal?.aborted) {
          return result;
        }

        const checkRemote = operation === Operation.StatusRemote;

        if (!isReadOnly(operation)) {
          await this.updateModelState(checkRemote);
        }

        return result;
      } catch (err: unknown) {
        // 用户取消：进程被杀，工作副本可能只更新了一半。这不是仓库消失，
        // 不做“仓库已关闭/不存在”的判断，原样上抛让命令层按取消处理。
        if (
          typeof err === "object" &&
          err !== null &&
          "svnErrorCode" in err &&
          (err as any).svnErrorCode === svnErrorCodes.Cancelled
        ) {
          throw err;
        }

        if (
          typeof err === "object" &&
          err !== null &&
          "svnErrorCode" in err &&
          (err as any).svnErrorCode === svnErrorCodes.NotASvnRepository
        ) {
          this.state = RepositoryState.Disposed;
        }

        const rootExists = await exists(this.workspaceRoot);
        if (!rootExists && !this.isDisposed()) {
          await commands.executeCommand("svn.close", this);
        }

        throw err;
      } finally {
        this._operations.end(operation);
        this._onDidRunOperation.fire(operation);
      }
    };

    if (!showProgress || !shouldShowProgress(operation)) {
      return run();
    }

    if (!cancellable) {
      return window.withProgress(
        { location: ProgressLocation.SourceControl },
        () => run()
      );
    }

    // Cancellation must run at Notification location: the SourceControl
    // progress slot renders no cancel button, so `cancellable: true` there
    // was a promise nobody could act on — the token never fired and killing
    // the svn process was impossible from the UI.
    return window.withProgress(
      {
        location: ProgressLocation.Notification,
        cancellable: true,
        title: operationTitle(operation)
      },
      async (_progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() =>
          controller.abort()
        );
        try {
          return await run(controller.signal);
        } finally {
          subscription.dispose();
        }
      }
    );
  }

  private async retryRun<T>(
    runOperation: () => Promise<T> = () => Promise.resolve<any>(null)
  ): Promise<T> {
    let attempt = 0;
    let accounts: IStoredAuth[] = [];
    // Bound the interactive auth prompts: a user who keeps entering wrong
    // credentials would otherwise loop forever, and a script driving the
    // extension host would hang indefinitely.
    let authPromptCount = 0;
    const MAX_AUTH_PROMPTS = 3;

    while (true) {
      try {
        attempt++;
        const result = await runOperation();
        this.saveAuth();
        return result;
      } catch (err: unknown) {
        const svnErr = err as any;
        if (
          svnErr.svnErrorCode === svnErrorCodes.RepositoryIsLocked &&
          attempt <= 10
        ) {
          // quatratic backoff
          await timeout(Math.pow(attempt, 2) * 50);
        } else if (
          svnErr.svnErrorCode === svnErrorCodes.AuthorizationFailed &&
          attempt <= 1 + accounts.length
        ) {
          // First attempt load all stored auths
          if (attempt === 1) {
            accounts = await this.loadStoredAuths();
          }

          // Each attempt tries a different account, newest first. `attempt`
          // counts the first (unauthenticated) try as 1, so attempt 2 maps to
          // the most recently stored account and the loop bound
          // `1 + accounts.length` exactly walks the whole list.
          const index = accounts.length - (attempt - 1);
          if (typeof accounts[index] !== "undefined") {
            this.username = accounts[index].account;
            this.password = accounts[index].password;
          }
        } else if (
          svnErr.svnErrorCode === svnErrorCodes.AuthorizationFailed &&
          authPromptCount < MAX_AUTH_PROMPTS
        ) {
          authPromptCount++;
          const result = await this.promptAuth();
          if (!result) {
            throw err;
          }
        } else {
          throw err;
        }
      }
    }
  }

  public dispose(): void {
    // Mark it first so anything still queued fails fast instead of running
    // against a repository whose watchers and timers are gone.
    this.state = RepositoryState.Disposed;

    if (this.remoteChangedUpdateInterval) {
      clearInterval(this.remoteChangedUpdateInterval);
      this.remoteChangedUpdateInterval = undefined;
    }

    this.disposables = dispose(this.disposables);
  }
}
