import { Stats } from "original-fs";
import * as path from "path";
import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  ExtensionContext,
  l10n,
  Memento,
  Uri,
  window,
  workspace,
  WorkspaceFoldersChangeEvent
} from "vscode";
import {
  ConstructorPolicy,
  RepositoryChangeEvent,
  IOpenRepository,
  ISvnInfo,
  RepositoryState
} from "./common/types";
import { debounce } from "./decorators";
import { readdir, stat } from "./fs";
import { configuration } from "./helpers/configuration";
import { parseInfoXml } from "./parser/infoParser";
import { RemoteRepository } from "./remoteRepository";
import { Repository } from "./repository";
import { Svn, svnErrorCodes } from "./svn";
import SvnError from "./svnError";
import {
  anyEvent,
  dispose,
  filterEvent,
  fixPegRevision,
  IDisposable,
  isDescendant,
  isSvnFolder,
  normalizePath,
  eventToPromise
} from "./util";
import { matchAll } from "./util/globMatch";

type State = "uninitialized" | "initialized";

export class SourceControlManager implements IDisposable {
  private _onDidOpenRepository = new EventEmitter<Repository>();
  public readonly onDidOpenRepository: Event<Repository> =
    this._onDidOpenRepository.event;

  private _onDidCloseRepository = new EventEmitter<Repository>();
  public readonly onDidCloseRepository: Event<Repository> =
    this._onDidCloseRepository.event;

  private _onDidChangeRepository = new EventEmitter<RepositoryChangeEvent>();
  public readonly onDidChangeRepository: Event<RepositoryChangeEvent> =
    this._onDidChangeRepository.event;

  private _onDidChangeStatusRepository = new EventEmitter<Repository>();
  public readonly onDidChangeStatusRepository: Event<Repository> =
    this._onDidChangeStatusRepository.event;

  public openRepositories: IOpenRepository[] = [];
  private disposables: Disposable[] = [];
  private enabled = false;
  private possibleSvnRepositoryPaths = new Set<string>();
  private ignoreList: string[] = [];
  private maxDepth: number = 0;

  private configurationChangeDisposable: Disposable;

  private _onDidChangeState = new EventEmitter<State>();
  readonly onDidchangeState = this._onDidChangeState.event;

  private _state: State = "uninitialized";
  get state(): State {
    return this._state;
  }

  setState(state: State): void {
    this._state = state;
    this._onDidChangeState.fire(state);
  }

  get isInitialized(): Promise<void> {
    if (this._state === "initialized") {
      return Promise.resolve();
    }

    return eventToPromise(
      filterEvent(this.onDidchangeState, s => s === "initialized")
    ) as Promise<any>;
  }

  get repositories(): Repository[] {
    return this.openRepositories.map(r => r.repository);
  }

  get svn(): Svn {
    return this._svn;
  }

  /** Per-workspace persistent state (same memento every Repository shares). */
  get workspaceState(): Memento {
    return this.extensionContact.workspaceState;
  }

  constructor(
    private _svn: Svn,
    policy: ConstructorPolicy,
    private extensionContact: ExtensionContext
  ) {
    if (policy !== ConstructorPolicy.Async) {
      throw new Error("Unsopported policy");
    }
    this.enabled = configuration.get<boolean>("enabled") === true;

    this.configurationChangeDisposable = workspace.onDidChangeConfiguration(
      this.onDidChangeConfiguration,
      this
    );

    return (async (): Promise<SourceControlManager> => {
      if (this.enabled) {
        await this.enable();
      }
      return this;
    })() as unknown as SourceControlManager;
  }

  public openRepositoriesSorted(): IOpenRepository[] {
    // Sort by path length (First external and ignored over root)
    return this.openRepositories.sort(
      (a, b) =>
        b.repository.workspaceRoot.length - a.repository.workspaceRoot.length
    );
  }

  private onDidChangeConfiguration(): void {
    const enabled = configuration.get<boolean>("enabled") === true;

    // Recompute the discovery inputs as one snapshot. Previously depth was
    // re-read on *every* configuration event while the enable flag and ignore
    // list were only applied inside `enable()`: touching an unrelated setting
    // could activate deep scanning with `multipleFolders.enabled` still off.
    const multipleFolders = configuration.get<boolean>(
      "multipleFolders.enabled",
      false
    );
    this.maxDepth = multipleFolders
      ? configuration.get<number>("multipleFolders.depth", 0)
      : 0;
    this.ignoreList = multipleFolders
      ? configuration.get("multipleFolders.ignore", [])
      : [];

    if (enabled === this.enabled) {
      return;
    }

    this.enabled = enabled;

    if (enabled) {
      this.enable();
    } else {
      this.disable();
    }
  }

  private async enable() {
    // Clean up any listeners from a previous enable() cycle. Without this,
    // toggling svn.enabled off and on again would stack duplicate workspace
    // watchers and event handlers, each firing the same scan.
    this.disposables = dispose(this.disposables);

    const multipleFolders = configuration.get<boolean>(
      "multipleFolders.enabled",
      false
    );

    if (multipleFolders) {
      this.maxDepth = configuration.get<number>("multipleFolders.depth", 0);

      this.ignoreList = configuration.get("multipleFolders.ignore", []);
    }

    workspace.onDidChangeWorkspaceFolders(
      this.onDidChangeWorkspaceFolders,
      this,
      this.disposables
    );

    const fsWatcher = workspace.createFileSystemWatcher("**");
    this.disposables.push(fsWatcher);

    const onWorkspaceChange = anyEvent(
      fsWatcher.onDidChange,
      fsWatcher.onDidCreate,
      fsWatcher.onDidDelete
    );
    const onPossibleSvnRepositoryChange = filterEvent(
      onWorkspaceChange,
      uri => uri.scheme === "file" && !this.getRepository(uri)
    );
    onPossibleSvnRepositoryChange(
      this.onPossibleSvnRepositoryChange,
      this,
      this.disposables
    );

    this.setState("initialized");

    await this.scanWorkspaceFolders();
  }

  private onPossibleSvnRepositoryChange(uri: Uri): void {
    const possibleSvnRepositoryPath = uri.fsPath.replace(/\.svn.*$/, "");
    this.eventuallyScanPossibleSvnRepository(possibleSvnRepositoryPath);
  }

  private eventuallyScanPossibleSvnRepository(path: string) {
    this.possibleSvnRepositoryPaths.add(path);
    this.eventuallyScanPossibleSvnRepositories();
  }

  @debounce(500)
  private eventuallyScanPossibleSvnRepositories(): void {
    for (const path of this.possibleSvnRepositoryPaths) {
      this.tryOpenRepository(path, 1);
    }

    this.possibleSvnRepositoryPaths.clear();
  }

  private scanExternals(repository: Repository): void {
    const shouldScanExternals =
      configuration.get<boolean>("detectExternals") === true;

    if (!shouldScanExternals) {
      return;
    }

    repository.statusExternal
      .map(r => path.join(repository.workspaceRoot, r.path))
      .forEach(p => this.eventuallyScanPossibleSvnRepository(p));
  }

  private scanIgnored(repository: Repository): void {
    const shouldScan = configuration.get<boolean>("detectIgnored") === true;

    if (!shouldScan) {
      return;
    }

    repository.statusIgnored
      .map(r => path.join(repository.workspaceRoot, r.path))
      .forEach(p => this.eventuallyScanPossibleSvnRepository(p));
  }

  private disable(): void {
    this.repositories.forEach(repository => repository.dispose());
    this.openRepositories = [];

    this.possibleSvnRepositoryPaths.clear();
    this.disposables = dispose(this.disposables);
  }

  private async onDidChangeWorkspaceFolders({
    added,
    removed
  }: WorkspaceFoldersChangeEvent) {
    const possibleRepositoryFolders = added.filter(
      folder => !this.getOpenRepository(folder.uri)
    );

    // Dispose *every* repository whose root lives inside a removed folder.
    // The old code reverse-looked-up a single repository per removed folder:
    // checkouts nested deeper inside it (e.g. a parent folder holding two
    // independent checkouts) stayed open forever — watchers, polling and
    // batch operations kept targeting working copies the user had removed.
    const remainingRoots = (workspace.workspaceFolders || []).map(f =>
      normalizePath(f.uri.fsPath)
    );
    const removedRoots = removed.map(f => normalizePath(f.uri.fsPath));

    const openRepositoriesToDispose = this.openRepositories.filter(open => {
      const root = normalizePath(open.repository.workspaceRoot);

      const wasRemoved = removedRoots.some(
        removedRoot => root === removedRoot || isDescendant(removedRoot, root)
      );
      if (!wasRemoved) {
        return false;
      }

      // Keep it when another workspace folder still references the checkout.
      return !remainingRoots.some(
        remaining => root === remaining || isDescendant(remaining, root)
      );
    });

    possibleRepositoryFolders.forEach(p =>
      this.tryOpenRepository(p.uri.fsPath)
    );
    openRepositoriesToDispose.forEach(r => r.repository.dispose());
  }

  private async scanWorkspaceFolders() {
    for (const folder of workspace.workspaceFolders || []) {
      const root = folder.uri.fsPath;
      await this.tryOpenRepository(root);
    }
  }

  public async tryOpenRepository(path: string, level = 0): Promise<void> {
    if (this.getRepository(path)) {
      return;
    }

    const checkParent = level === 0;

    if (await isSvnFolder(path, checkParent)) {
      // Config based on folder path
      const resourceConfig = workspace.getConfiguration("svn", Uri.file(path));

      const ignoredRepos = new Set(
        (resourceConfig.get<string[]>("ignoreRepositories") || []).map(p =>
          normalizePath(p)
        )
      );

      if (ignoredRepos.has(normalizePath(path))) {
        return;
      }

      try {
        const repositoryRoot = await this.svn.getRepositoryRoot(path);

        const repository = new Repository(
          await this.svn.open(repositoryRoot, path),
          this.extensionContact.secrets,
          this.extensionContact.workspaceState
        );

        this.open(repository);
      } catch (err) {
        if (err instanceof SvnError) {
          if (err.svnErrorCode === svnErrorCodes.WorkingCopyIsTooOld) {
            await commands.executeCommand("svn.upgrade", path);
            return;
          }
        }
        console.error(err);
      }
      return;
    }

    const newLevel = level + 1;
    if (newLevel <= this.maxDepth) {
      let files: string[] | Buffer[] = [];

      try {
        files = await readdir(path);
      } catch {
        return;
      }

      for (const file of files) {
        const dir = path + "/" + file;
        let stats: Stats;

        try {
          stats = await stat(dir);
        } catch {
          continue;
        }

        if (
          stats.isDirectory() &&
          !matchAll(dir, this.ignoreList, { dot: true })
        ) {
          await this.tryOpenRepository(dir, newLevel);
        }
      }
    }
  }

  public async getRemoteRepository(uri: Uri): Promise<RemoteRepository> {
    return RemoteRepository.open(this.svn, uri);
  }

  /**
   * `svn info` for a local path that is not (yet) an open repository.
   *
   * Used by the log view's "add log source" for a path outside every open
   * working copy. Returns `undefined` when the path is not versioned — `svn
   * info` reports that with exit code 0 and an empty `<info>`, so the absence
   * of a URL is the real signal.
   */
  public async getInfoForLocalPath(
    fsPath: string
  ): Promise<ISvnInfo | undefined> {
    try {
      // 手填的工作副本路径也可能是文件，不能把它当作进程工作目录。
      const result = await this.svn.exec("", [
        "info",
        "--xml",
        fixPegRevision(fsPath)
      ]);
      const info = await parseInfoXml(result.stdout);

      return info.url ? info : undefined;
    } catch (error) {
      console.warn("SVN: unable to read info for", fsPath, error);
      return undefined;
    }
  }

  public getRepository(hint: any): Repository | null {
    const liveRepository = this.getOpenRepository(hint);
    if (liveRepository && liveRepository.repository) {
      return liveRepository.repository;
    }

    return null;
  }

  public getOpenRepository(hint: any): IOpenRepository | undefined {
    if (!hint) {
      return undefined;
    }

    if (hint instanceof Repository) {
      return this.openRepositories.find(r => r.repository === hint);
    }

    if ((hint as any).repository instanceof Repository) {
      return this.openRepositories.find(
        r => r.repository === (hint as any).repository
      );
    }

    if (typeof hint === "string") {
      hint = Uri.file(hint);
    }

    if (hint instanceof Uri) {
      return this.openRepositoriesSorted().find(liveRepository => {
        if (
          !isDescendant(liveRepository.repository.workspaceRoot, hint.fsPath)
        ) {
          return false;
        }

        for (const external of liveRepository.repository.statusExternal) {
          const externalPath = path.join(
            liveRepository.repository.workspaceRoot,
            external.path
          );
          if (isDescendant(externalPath, hint.fsPath)) {
            return false;
          }
        }
        for (const ignored of liveRepository.repository.statusIgnored) {
          const ignoredPath = path.join(
            liveRepository.repository.workspaceRoot,
            ignored.path
          );
          if (isDescendant(ignoredPath, hint.fsPath)) {
            return false;
          }
        }

        return true;
      });
    }

    for (const liveRepository of this.openRepositories) {
      const repository = liveRepository.repository;

      if (hint === repository.sourceControl) {
        return liveRepository;
      }

      if (hint === repository.changes) {
        return liveRepository;
      }
    }

    return undefined;
  }

  public async getRepositoryFromUri(uri: Uri): Promise<Repository | null> {
    for (const liveRepository of this.openRepositoriesSorted()) {
      const repository = liveRepository.repository;

      // Ignore path is not child (fix for multiple externals)
      if (!isDescendant(repository.workspaceRoot, uri.fsPath)) {
        continue;
      }

      try {
        const path = normalizePath(uri.fsPath);

        await repository.info(path);

        return repository;
      } catch {
        // Ignore
      }
    }

    return null;
  }

  private open(repository: Repository): void {
    const onDidDisappearRepository = filterEvent(
      repository.onDidChangeState,
      state => state === RepositoryState.Disposed
    );
    const disappearListener = onDidDisappearRepository(() => dispose());

    const changeListener = repository.onDidChangeRepository(uri =>
      this._onDidChangeRepository.fire({ repository, uri })
    );

    const changeStatus = repository.onDidChangeStatus(() => {
      this._onDidChangeStatusRepository.fire(repository);
    });

    const statusListener = repository.onDidChangeStatus(() => {
      this.scanExternals(repository);
      this.scanIgnored(repository);
    });
    this.scanExternals(repository);
    this.scanIgnored(repository);

    const dispose = () => {
      disappearListener.dispose();
      changeListener.dispose();
      changeStatus.dispose();
      statusListener.dispose();
      repository.dispose();

      this.openRepositories = this.openRepositories.filter(
        e => e !== openRepository
      );
      this._onDidCloseRepository.fire(repository);
    };

    const openRepository = { repository, dispose };
    this.openRepositories.push(openRepository);
    this._onDidOpenRepository.fire(repository);
  }

  public close(repository: Repository): void {
    const openRepository = this.getOpenRepository(repository);

    if (!openRepository) {
      return;
    }

    openRepository.dispose();
  }

  public async pickRepository() {
    if (this.openRepositories.length === 0) {
      throw new Error("There are no available repositories");
    }

    // Workspaces often contain several checkouts with the same folder name
    // (trunk, branches/x, ...); show enough of the path to tell them apart.
    const picks: any[] = this.repositories.map(repository => {
      const base = path.basename(repository.root);
      // Different repositories may share a basename; only then show the path.
      const duplicated =
        this.repositories.filter(r => path.basename(r.root) === base).length >
        1;

      return {
        label: base,
        description: duplicated ? repository.root : undefined,
        repository
      };
    });
    const placeHolder = l10n.t("Select a repository");
    const pick = await window.showQuickPick(picks, { placeHolder });

    return pick && pick.repository;
  }

  public async upgradeWorkingCopy(folderPath: string): Promise<boolean> {
    try {
      const result = await this.svn.exec(folderPath, ["upgrade"]);
      return result.exitCode === 0;
    } catch (e) {
      console.log(e);
    }
    return false;
  }

  public dispose(): void {
    this.disable();
    this.configurationChangeDisposable.dispose();
  }
}
