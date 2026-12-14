import * as path from "path";
import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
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
import { SourceControlManager } from "../source_control_manager";
import { IRemoteRepository } from "../remoteRepository";
import { Repository } from "../repository";
import { dispose, unwrap } from "../util";
import {
  checkIfFile,
  classifyReverseMergeError,
  copyCommitToClipboard,
  downloadFile,
  fetchMore,
  getCommitIcon,
  getCommitLabel,
  getCommitToolTip,
  getIconObject,
  getLimit,
  ICachedLog,
  ILogPage,
  ILogSourceInfo,
  ILogTreeItem,
  insertBaseMarker,
  LogTreeItemKind,
  openEntryDiff,
  openFileRemote,
  revertFileToRevision,
  SvnPath,
  transform,
  getCommitDescription
} from "./common";
import { handleSvnError } from "../svnErrorHandler";
import { resolveWorkingCopyPath } from "./logPaths";
import { LogTablePanel } from "./logTablePanel";

function getActionIcon(action: string) {
  let name: string | undefined;
  switch (action) {
    case "A":
      name = "status-added";
      break;
    case "D":
      name = "status-deleted";
      break;
    case "M":
      name = "status-modified";
      break;
    case "R":
      name = "status-renamed";
      break;
  }
  if (name === undefined) {
    return undefined;
  }
  return getIconObject(name);
}

/**
 * Repository log tree: repository → commit → changed paths.
 *
 * The view used to be part of the activity bar container that was dropped in
 * the history refactor; it is contributed again under the SCM view container.
 */
export class RepoLogProvider
  implements TreeDataProvider<ILogTreeItem>, Disposable
{
  private _onDidChangeTreeData: EventEmitter<ILogTreeItem | undefined> =
    new EventEmitter<ILogTreeItem | undefined>();
  public readonly onDidChangeTreeData: Event<ILogTreeItem | undefined> =
    this._onDidChangeTreeData.event;
  // TODO on-disk cache?
  private readonly logCache: Map<string, ICachedLog> = new Map();
  private _dispose: Disposable[] = [];
  /**
   * Repository roots whose first page is being fetched, so a burst of file
   * changes does not queue the same `svn log` several times.
   */
  private readonly loading: Set<string> = new Set();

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

  private getCached(maybeItem?: ILogTreeItem): ICachedLog {
    const item = unwrap(maybeItem);
    if (item.data instanceof SvnPath) {
      return unwrap(this.logCache.get(item.data.toString()));
    }
    return this.getCached(item.parent);
  }

  constructor(private sourceControlManager: SourceControlManager) {
    // Register everything *before* touching repository state: a failure while
    // scanning repositories (an uninitialised `svn info`, an unreachable
    // repository) must not leave the commands unregistered. Constructing this
    // provider used to call `refresh()` first, so one thrown error silently
    // took out every `svn.repolog.*` command while leaving the view empty.
    this._dispose.push(
      window.registerTreeDataProvider("repolog", this),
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
      commands.registerCommand("svn.repolog.remove", this.removeRepo, this),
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
      // Two entry points, one per home. The tree's title button opens the
      // docked view; the docked view's title button opens the editor tab.
      //
      // `openTableInEditor` has no menu entry of its own — it is the tab host
      // *implementation*, reached through `viewInEditor` on the docked view.
      // It stays a normal command so the palette and tests can call it
      // directly, and so a second host (a key binding, a URI handler) would
      // have something to call.
      commands.registerCommand("svn.repolog.openTableInEditor", () => {
        LogTablePanel.show(this);
      }),
      commands.registerCommand("svn.repolog.openTable", () =>
        // The tree's title button opens the docked view: that is the one that
        // stays put while the user clicks around the sidebar.
        //
        // `<viewId>.focus` is generated by the workbench from the contributed
        // view id — it is `repologTable.focus`, *not* `svn.repologTable.focus`.
        // The `svn.` prefix is our convention for our own commands; adding it
        // here produces "command not found" only at click time.
        commands.executeCommand("repologTable.focus")
      ),
      // Test hook, in the same spirit as `svn.forceCommitMessageTest`: the
      // webview renders in another process, so the only observable proof that
      // the table received a state is the panel's own record of it. Not
      // contributed in package.json, so it never appears in the palette.
      commands.registerCommand("svn.repolog.getTableStateForTest", () =>
        LogTablePanel.current?.lastStateForTest()
      ),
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
      isComplete: cached.isComplete
    };
  }

  public getBaseRevision(key: string): number | undefined {
    return this.logCache.get(key)?.persisted.baseRevision;
  }

  /** Load the next page for a source (the table's "load more" button). */
  public async loadMore(key: string): Promise<void> {
    const cached = this.logCache.get(key);
    if (!cached || cached.isComplete || this.loading.has(key)) {
      return;
    }

    this.loading.add(key);
    try {
      await fetchMore(cached);
    } finally {
      this.loading.delete(key);
    }

    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeLogData.fire(key);
  }

  /**
   * Load every remaining page of a source, for the table's "Load all".
   *
   * One request per batch rather than per `svn.log.length`, so the walk is
   * practical on a long history. It is bounded: `maxPages` batches is tens of
   * thousands of revisions, and a source that reaches the cap simply stays
   * unfinished, so the button is still there to continue. Each batch is
   * published as it lands, so rows appear while the rest is still coming.
   * Returns the number of entries added, which the caller reports.
   */
  public async loadAll(
    key: string,
    batchSize = 500,
    maxPages = 40
  ): Promise<number> {
    const cached = this.logCache.get(key);
    if (!cached || cached.isComplete || this.loading.has(key)) {
      return 0;
    }

    const before = cached.entries.length;
    this.loading.add(key);
    try {
      // A batch that comes back full may have more behind it; one that comes
      // back short (or reports completion) ends the walk.
      for (let page = 0; page < maxPages && !cached.isComplete; page++) {
        await fetchMore(cached, batchSize);
        this._onDidChangeLogData.fire(key);
      }
    } finally {
      this.loading.delete(key);
    }

    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeLogData.fire(key);
    return cached.entries.length - before;
  }

  /** Drop a source's loaded pages and load its first page again. */
  public async reload(key: string): Promise<void> {
    const cached = this.logCache.get(key);
    if (!cached || this.loading.has(key)) {
      return;
    }

    cached.entries = [];
    cached.isComplete = false;

    this.loading.add(key);
    try {
      await fetchMore(cached);
    } finally {
      this.loading.delete(key);
    }

    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeLogData.fire(key);
  }

  /** Remove a source, as the tree's "Remove log source" does. */
  public removeSource(key: string): void {
    this.logCache.delete(key);
    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeLogData.fire(undefined);
  }

  /**
   * Add a log source by URL or local path, and load its first page.
   *
   * `addRepolike` deliberately defers the first fetch to the tree expanding
   * the node; the table has no nodes to expand, so it asks for the page here.
   */
  public async addSourceByUrl(repoLike: string, from = "HEAD"): Promise<void> {
    const before = new Set(this.logCache.keys());
    await this.addRepolike(repoLike, from);

    const added = Array.from(this.logCache.keys()).find(k => !before.has(k));
    if (added === undefined) {
      // `addRepolike` reports duplicates and bad input itself.
      return;
    }

    this._onDidChangeLogData.fire(added);
  }

  public removeRepo(element: ILogTreeItem) {
    this.logCache.delete((element.data as SvnPath).toString());
    this._onDidChangeLogData.fire(undefined);
    this.refresh();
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

    this._onDidChangeTreeData.fire(undefined);
    this._onDidChangeLogData.fire(undefined);
  }

  /**
   * Log for an arbitrary URL, path, or `^/path`:
   * GUI wrapper around `addRepolike`.
   */
  public addRepolikeGui() {
    const box = window.createInputBox();
    box.prompt = "Enter SVN URL or local path";
    box.placeholder =
      "https://svn.example.com/repo/trunk, ^/branches/b1, or a local path";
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
      box2.prompt = "Enter starting revision (optional)";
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

  private async addRepolike(repoLike: string, rev: string) {
    // TODO save user's custom repositories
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
    if (this.logCache.has(repoLike)) {
      window.showWarningMessage("This path is already added");
      return;
    }

    if (rev !== "HEAD" && isNaN(parseInt(rev, 10))) {
      window.showWarningMessage("Failed to add repo: erroneous revision");
      return;
    }

    const repo = this.sourceControlManager.getRepository(repoLike);

    try {
      let uri: Uri;
      if (repo === null) {
        if (repoLike.startsWith("^")) {
          const workspaceFolder = unwrap(workspace.workspaceFolders)[0];
          const wsrepo = this.sourceControlManager.getRepository(
            workspaceFolder.uri
          );
          if (!wsrepo) {
            throw new Error("No repository in workspace root");
          }
          const info = await wsrepo.getInfo(repoLike);
          // `^/path` that does not exist at the requested revision yields an
          // empty `<info>` rather than an error.
          if (!info.url) {
            throw new Error("path has no URL at this revision");
          }
          uri = Uri.parse(info.url);
        } else if (path.isAbsolute(repoLike) || /^file:\/\//i.test(repoLike)) {
          // `Uri.parse("C:\\wc")` yields scheme "c", not `file:` — a local
          // path has to go through `Uri.file`.
          const local = /^file:\/\//i.test(repoLike)
            ? Uri.parse(repoLike)
            : Uri.file(repoLike);
          const info = await this.sourceControlManager.getInfoForLocalPath(
            local.fsPath
          );
          if (!info) {
            throw new Error(
              "not a working copy, and no repository URL could be read"
            );
          }
          uri = Uri.parse(info.url);
          // A local source can show the working copy's BASE marker, which a
          // plain URL cannot.
          item.persisted.baseRevision = parseInt(info.revision, 10);
        } else {
          uri = Uri.parse(repoLike);
          if (!uri.scheme || uri.scheme.length < 2) {
            throw new Error(
              "expected an SVN URL (svn://, https://, file://) or a local path"
            );
          }
        }
        item.repo = await this.sourceControlManager.getRemoteRepository(uri);
        item.svnTarget = uri;
      } else {
        const svninfo = await repo.getInfo(repoLike, rev);
        if (!svninfo.url) {
          throw new Error("path has no URL at this revision");
        }
        item.repo = repo;
        item.svnTarget = Uri.parse(svninfo.url);
        item.persisted.baseRevision = parseInt(svninfo.revision, 10);
      }
    } catch (e) {
      window.showWarningMessage(
        "Failed to add repo: " + (e instanceof Error ? e.message : String(e))
      );
      return;
    }

    const repoName = item.svnTarget.toString(true);
    if (this.logCache.has(repoName)) {
      window.showWarningMessage("Repository with this name already exists");
      return;
    }

    this.logCache.set(repoName, item);
    this._onDidChangeTreeData.fire(undefined);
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

  public openFileLocal(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntryPath;
    const item = this.getCached(element);
    const ri = item.repo.getPathNormalizer().parse(commit._);
    if (!checkIfFile(ri, true)) {
      return;
    }
    commands.executeCommand("vscode.open", unwrap(ri.localFullPath));
  }

  /**
   * The working-copy repository behind a log source, or `undefined` with a
   * message when the source is a bare URL (no local files to operate on).
   */
  private workingCopyOf(
    item: ICachedLog,
    action: string
  ): Repository | undefined {
    if (item.repo instanceof Repository) {
      return item.repo;
    }

    window.showWarningMessage(
      l10n.t(
        "{0} requires a checked-out working copy; this log source is a repository URL.",
        action
      )
    );
    return undefined;
  }

  /**
   * TortoiseSVN's "revert this revision": record the inverse of a commit in
   * the working copy. The change is not committed — SVN does not allow
   * rewriting history that way — it waits in the SCM view like any other edit.
   */
  public async revertRevisionCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = this.getCached(element);
    const repo = this.workingCopyOf(item, l10n.t("Undoing a revision"));
    if (!repo) {
      return;
    }

    const answer = await window.showWarningMessage(
      l10n.t(
        "Undo r{0} in the working copy? The change is left uncommitted, for you to commit.",
        commit.revision
      ),
      { modal: true },
      l10n.t("Undo revision")
    );
    if (!answer) {
      return;
    }

    try {
      await repo.reverseMerge(commit.revision);
      window.showInformationMessage(
        l10n.t(
          "r{0} was undone in the working copy. Review and commit the change.",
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
    const repo = this.workingCopyOf(item, l10n.t("Updating to a revision"));
    if (!repo) {
      return;
    }

    const answer = await window.showWarningMessage(
      l10n.t(
        "Update the working copy to r{0}? Files newer than that revision will be temporarily reverted on disk.",
        commit.revision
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
    const repo = this.workingCopyOf(item, l10n.t("Reverting a file"));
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
    const localPath = this.workingCopyPathOf(element, commit);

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
        "Overwrite {0} with its content at r{1}? The change is left uncommitted.",
        path.basename(localPath.fsPath),
        revision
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
      return;
    }

    if (element.kind === LogTreeItemKind.Repo) {
      const cached = this.getCached(element);
      if (fetchMoreClick) {
        await fetchMore(cached);
      } else {
        cached.entries = [];
        cached.isComplete = false;
      }

      this._onDidChangeLogData.fire((element.data as SvnPath).toString());
    }

    this._onDidChangeTreeData.fire(element);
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

    let url: string | undefined;
    try {
      // `svn info` resolves the URL for both files and folders, including
      // paths inside the working copy that are themselves externals.
      const info = await repo.getInfo(fsPath);
      url = info.url;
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
    if (!url) {
      window.showWarningMessage(
        l10n.t(
          "{0} has no URL at HEAD — it may be deleted or not under version control.",
          path.basename(fsPath)
        )
      );
      return;
    }

    await this.addRepolike(url, "HEAD");
    await commands.executeCommand("workbench.view.scm");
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
        repos.map(r => ({ label: r.workspaceRoot, repo: r })),
        { placeHolder: l10n.t("Select a repository") }
      );
      if (!picked) {
        return;
      }
      target = picked.repo;
    }

    await this.addRepolike(target.repositoryRoot.toString(true), "HEAD");
  }

  public async getTreeItem(element: ILogTreeItem): Promise<TreeItem> {
    let ti: TreeItem;
    if (element.kind === LogTreeItemKind.Repo) {
      const svnTarget = element.data as SvnPath;
      const cached = this.getCached(element);
      ti = new TreeItem(
        svnTarget.toString(),
        TreeItemCollapsibleState.Collapsed
      );
      if (cached.persisted.userAdded) {
        ti.label = "∘ " + ti.label;
        ti.contextValue = "userrepo";
      } else {
        ti.contextValue = "repo";
      }
      if (cached.repo instanceof Repository) {
        ti.iconPath = new ThemeIcon("folder-opened");
      } else {
        ti.iconPath = new ThemeIcon("repo");
      }
      const from = cached.persisted.commitFrom || "HEAD";
      ti.tooltip = `${svnTarget} since ${from}`;
    } else if (element.kind === LogTreeItemKind.Commit) {
      const commit = element.data as ISvnLogEntry;
      ti = new TreeItem(
        getCommitLabel(commit),
        TreeItemCollapsibleState.Collapsed
      );
      ti.description = getCommitDescription(commit);
      ti.tooltip = getCommitToolTip(commit);
      ti.iconPath = getCommitIcon(commit.author);
      ti.contextValue = "commit";
    } else if (element.kind === LogTreeItemKind.CommitDetail) {
      // TODO optional tree-view instead of flat
      const pathElem = element.data as ISvnLogEntryPath;
      const basename = path.basename(pathElem._);
      ti = new TreeItem(basename, TreeItemCollapsibleState.None);
      ti.description = path.dirname(pathElem._);
      const cached = this.getCached(element);
      const nm = cached.repo.getPathNormalizer();
      ti.tooltip = nm.parse(pathElem._).relativeFromBranch;
      ti.iconPath = getActionIcon(pathElem.action);
      ti.contextValue = "diffable";
      ti.command = {
        command: "svn.repolog.openDiff",
        title: "Open diff",
        arguments: [element]
      };
    } else if (element.kind === LogTreeItemKind.TItem) {
      ti = element.data as TreeItem;
    } else {
      throw new Error("Unknown tree elem");
    }

    return ti;
  }

  public async getChildren(
    element: ILogTreeItem | undefined
  ): Promise<ILogTreeItem[]> {
    if (element === undefined) {
      return transform(
        Array.from(this.logCache.entries())
          .sort(([_lk, lv], [_rk, rv]): number => {
            if (lv.persisted.userAdded !== rv.persisted.userAdded) {
              return lv.persisted.userAdded ? 1 : -1;
            }
            return lv.order - rv.order;
          })
          .map(([k, _v]) => new SvnPath(k)),
        LogTreeItemKind.Repo
      );
    } else if (element.kind === LogTreeItemKind.Repo) {
      const limit = getLimit();
      const cached = this.getCached(element);
      const logentries = cached.entries;
      if (logentries.length === 0) {
        const key = (element.data as SvnPath).toString();
        // Collapsing and re-expanding while the first page is still loading
        // must not start a second `svn log`.
        if (!this.loading.has(key)) {
          this.loading.add(key);
          try {
            await fetchMore(cached);
          } finally {
            this.loading.delete(key);
          }
          // The first page just landed; a table view opened before the node
          // was expanded has been showing an empty source until now.
          this._onDidChangeLogData.fire(key);
        }
      }
      const result = transform(logentries, LogTreeItemKind.Commit, element);
      insertBaseMarker(cached, logentries, result);
      if (!cached.isComplete) {
        const ti = new TreeItem(`Load another ${limit} revisions`);
        ti.tooltip = "Paging size may be adjusted using log.length setting";
        ti.command = {
          command: "svn.repolog.refresh",
          arguments: [element, true],
          title: "refresh element"
        };
        ti.iconPath = new ThemeIcon("unfold");
        result.push({ kind: LogTreeItemKind.TItem, data: ti });
      }
      return result;
    } else if (element.kind === LogTreeItemKind.Commit) {
      const commit = element.data as ISvnLogEntry;
      return transform(commit.paths, LogTreeItemKind.CommitDetail, element);
    }
    return [];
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
