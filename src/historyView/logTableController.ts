import { commands, Disposable, l10n } from "vscode";
import { ISvnLogEntry, ISvnLogEntryPath } from "../common/types";
import {
  ILogSourceInfo,
  ILogTreeItem,
  LogTreeItemKind,
  SvnPath,
  transform
} from "./common";
import { RepoLogProvider } from "./repoLogProvider";

/** One row as the webview receives it. */
export interface ITableEntry {
  readonly revision: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
}

/** One changed path, keyed by the commit it belongs to. */
export interface ITablePath {
  readonly path: string;
  readonly action: string;
}

/** Everything the webview needs to draw itself, sent on every change. */
export interface ITableState {
  readonly sources: ILogSourceInfo[];
  readonly activeKey: string | undefined;
  readonly entries: ITableEntry[];
  readonly paths: Record<string, ITablePath[]>;
  readonly baseRevision: number | undefined;
  readonly isComplete: boolean;
  readonly loading: boolean;
  readonly error: string | undefined;
}

/** A command the webview asked for, with the row it was requested on. */
export interface IRowArgs {
  readonly revision: string;
  readonly path?: string;
  readonly action?: string;
}

/** The message shape the webview sends back. */
export interface ITableMessage {
  readonly command: string;
  readonly key?: string;
  /**
   * For `runCommand`: which row action (`openDiff`, `updateTo`, …).
   *
   * Deliberately not called `command`: the page's `post()` helper builds each
   * message as `{ command, ...extra }`, so an action carried under that name
   * replaced `runCommand` itself and the message matched no branch — which is
   * why double-clicking a file opened no diff.
   */
  readonly action?: string;
  readonly args?: IRowArgs;
}

/**
 * The table's state and behaviour, independent of where it is drawn.
 *
 * The same table lives in two places — an editor tab (`LogTablePanel`) and a
 * dockable view in the SCM container (`LogTableView`) — and the two differ
 * only in how a document reaches a webview. Selection, paging, the path cache
 * and the command dispatch are identical, so they live here once; each host
 * supplies a `post` function and forwards messages to `handleMessage`.
 *
 * Data comes from `RepoLogProvider`'s cache rather than a second `svn log`
 * client, so every host shows the same pages as the tree and a refresh in any
 * of them updates the others. The provider owns loading; this only asks for
 * "more".
 */
export class LogTableController implements Disposable {
  private activeKey: string | undefined;
  private loading = false;
  private error: string | undefined;
  /** Paths already converted for the table, so a redraw does not rebuild them. */
  private readonly pathCache = new Map<string, ITablePath[]>();
  private readonly disposables: Disposable[] = [];
  private lastState: ITableState | undefined;
  private disposed = false;

  constructor(
    private readonly provider: RepoLogProvider,
    private readonly post: (state: ITableState) => void
  ) {
    this.disposables.push(
      provider.onDidChangeLogData(key => this.onLogDataChanged(key))
    );
  }

  public dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const d of this.disposables) {
      d.dispose();
    }
    this.pathCache.clear();
  }

  /** Handle one message from the webview. */
  public async handleMessage(message: ITableMessage) {
    switch (message.command) {
      case "ready":
        // A freshly (re)created document asks for the current state; for a
        // view that was collapsed and re-expanded this is the only signal.
        //
        // It also refreshes: the cached page was loaded when the source first
        // appeared (or when the view was last shown), and commits made since
        // then are not in it. Opening the table is a request for "the log as
        // it is now", the way TortoiseSVN's Show Log always queries afresh —
        // showing a stale page with no hint that newer revisions exist reads
        // as "the table is broken".
        this.pickActiveSource();
        await this.reloadActive();
        return;
      case "selectSource":
        if (message.key !== undefined) {
          this.activeKey = message.key;
          await this.ensureEntries();
          this.postState();
        }
        return;
      case "refreshSource":
        if (this.activeKey !== undefined) {
          this.pathCache.clear();
          this.loading = true;
          this.postState();
          try {
            await this.provider.reload(this.activeKey);
            this.error = undefined;
          } catch (e) {
            this.error = errorText(e);
          } finally {
            this.loading = false;
            this.postState();
          }
        }
        return;
      case "loadMore":
        if (this.activeKey !== undefined) {
          this.loading = true;
          this.postState();
          try {
            await this.provider.loadMore(this.activeKey);
            this.error = undefined;
          } catch (e) {
            this.error = errorText(e);
          } finally {
            this.loading = false;
            this.postState();
          }
        }
        return;
      case "loadAll":
        if (this.activeKey !== undefined) {
          this.loading = true;
          this.postState();
          try {
            await this.provider.loadAll(this.activeKey);
            this.error = undefined;
          } catch (e) {
            this.error = errorText(e);
          } finally {
            this.loading = false;
            this.postState();
          }
        }
        return;
      case "runCommand":
        if (message.action !== undefined && message.args !== undefined) {
          await this.runCommand(message.action, message.args);
        }
        return;
    }
  }

  /** Re-send the current state, e.g. after the document was recreated. */
  public refresh(): void {
    this.postState();
  }

  /**
   * Default to the first configured source, and load it if it is still blank.
   *
   * A host opened before the tree was ever expanded finds `entries` empty;
   * without this it would show "No revisions loaded yet" forever.
   */
  private async ensureActiveSource() {
    this.pickActiveSource();
    await this.ensureEntries();
  }

  /** Select the first source unless the current one is still there. */
  private pickActiveSource() {
    const sources = this.provider.getSources();
    if (
      this.activeKey === undefined ||
      !sources.some(s => s.key === this.activeKey)
    ) {
      this.activeKey = sources[0]?.key;
    }
  }

  /**
   * Throw away the active source's page and fetch it again.
   *
   * The provider clears the entries first, so this is one `svn log` for the
   * first page. Merging new revisions into the page that is already there
   * would be cheaper, but the paging cursor is the last entry's revision:
   * keeping old entries while new ones arrive at the top makes the next
   * "load more" ask for the wrong range.
   */
  private async reloadActive() {
    const key = this.activeKey;
    if (key === undefined) {
      this.postState();
      return;
    }

    this.pathCache.clear();
    this.loading = true;
    this.postState();
    try {
      await this.provider.reload(key);
      this.error = undefined;
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.loading = false;
      this.postState();
    }
  }

  private async ensureEntries() {
    if (this.activeKey === undefined) {
      return;
    }

    const page = this.provider.getPage(this.activeKey);
    if (page && page.entries.length === 0 && !page.isComplete) {
      this.loading = true;
      this.postState();
      try {
        await this.provider.loadMore(this.activeKey);
        this.error = undefined;
      } catch (e) {
        this.error = errorText(e);
      } finally {
        this.loading = false;
      }
    }
  }

  private async onLogDataChanged(key: string | undefined) {
    if (this.disposed) {
      return;
    }

    if (key === undefined) {
      await this.ensureActiveSource();
    } else if (key === this.activeKey) {
      // Entries grew (a page loaded) or were dropped (a refresh); paths for
      // revisions that survived are still valid, so the cache is kept.
      await this.ensureEntries();
    }

    this.postState();
  }

  /**
   * Run one of the tree's commands on a table row.
   *
   * The commands are built for `ILogTreeItem`s, so each row is dressed up as
   * the equivalent tree node: a commit node for commit-level actions, and a
   * child path node under it for file-level ones. That reuses the exact
   * working-copy logic the tree already has — including the confirmations —
   * instead of a second copy of it that could drift.
   */
  private async runCommand(command: string, args: IRowArgs) {
    const key = this.activeKey;
    if (key === undefined) {
      return;
    }

    const entry = this.provider
      .getPage(key)
      ?.entries.find(e => e.revision === args.revision);
    if (!entry) {
      return;
    }

    const repoNode: ILogTreeItem = {
      kind: LogTreeItemKind.Repo,
      data: new SvnPath(key)
    };
    const commitNode = transform([entry], LogTreeItemKind.Commit, repoNode)[0];

    const commandMap: Record<string, string> = {
      copyRevision: "svn.repolog.copyrevision",
      copyMessage: "svn.repolog.copymsg",
      updateTo: "svn.repolog.updateTo",
      undoRevision: "svn.repolog.revertRevision"
    };

    if (command in commandMap) {
      await commands.executeCommand(commandMap[command], commitNode);
      return;
    }

    const pathEntry = args.path
      ? entry.paths.find(p => p._ === args.path)
      : undefined;
    if (!pathEntry) {
      return;
    }

    const pathNode = transform(
      [pathEntry],
      LogTreeItemKind.CommitDetail,
      commitNode
    )[0];

    const fileCommandMap: Record<string, string> = {
      openDiff: "svn.repolog.openDiff",
      openFileLocal: "svn.repolog.openFileLocal",
      openFileRemote: "svn.repolog.openFileRemote",
      compareWith: "svn.repolog.compareWith",
      revertPathTo: "svn.repolog.revertPathTo"
    };

    const target = fileCommandMap[command];
    if (target) {
      await commands.executeCommand(target, pathNode);
    }
  }

  /** Paths for one entry, formatted for the table and cached per revision. */
  private pathsOf(entry: ISvnLogEntry): ITablePath[] {
    const cached = this.pathCache.get(entry.revision);
    if (cached) {
      return cached;
    }

    const paths = (entry.paths ?? []).map(
      (p: ISvnLogEntryPath): ITablePath => ({
        path: p._,
        action: p.action ?? "M"
      })
    );
    this.pathCache.set(entry.revision, paths);
    return paths;
  }

  private postState() {
    if (this.disposed) {
      return;
    }

    const sources = this.provider.getSources();
    const page =
      this.activeKey !== undefined
        ? this.provider.getPage(this.activeKey)
        : undefined;

    const entries: ITableEntry[] = (page?.entries ?? []).map(e => ({
      revision: e.revision,
      author: e.author ?? "",
      date: e.date ?? "",
      message: e.msg ?? ""
    }));

    // Only the paths of entries actually shown: an unrelated page's file list
    // would be dead weight in every message.
    const paths: Record<string, ITablePath[]> = {};
    for (const entry of page?.entries ?? []) {
      paths[entry.revision] = this.pathsOf(entry);
    }

    const state: ITableState = {
      sources,
      activeKey: this.activeKey,
      entries,
      paths,
      baseRevision:
        this.activeKey !== undefined
          ? this.provider.getBaseRevision(this.activeKey)
          : undefined,
      isComplete: page?.isComplete ?? true,
      loading: this.loading,
      error: this.error
    };

    this.lastState = state;
    this.post(state);
  }

  /**
   * The state most recently posted to the webview.
   *
   * The webview runs in its own process with no test hook back into this one,
   * so "what did the table receive" is only observable here. Tests read this
   * rather than scraping a rendered webview, which the test host does not show.
   */
  public lastStateForTest(): ITableState | undefined {
    return this.lastState;
  }

  /**
   * The webview's own `runCommand` handler, invoked as if the page had sent it.
   *
   * Command wiring is the part that would silently rot if a tree command were
   * renamed; the webview side cannot prove it from its own process.
   */
  public async dispatchForTest(command: string, args: IRowArgs) {
    await this.runCommand(command, args);
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The title shared by the dockable view and the editor tab. */
export function logTableTitle(): string {
  return l10n.t("SVN Log (table)");
}
