import { commands, Disposable, l10n, Uri, window } from "vscode";
import { AIProvider } from "../ai/aiProvider";
import { AiAnalysisPanel } from "../ai/aiAnalysisPanel";
import { AnalysisKind, AnalysisPreset } from "../ai/analysisContext";
import { customModelStore } from "../ai/customModelStore";
import { ISvnLogEntry, ISvnLogEntryPath } from "../common/types";
import { LineStats } from "../diffStats";
import { configuration } from "../helpers/configuration";
import { encodeForEditor, tempSvnFs } from "../temp_svn_fs";
import {
  ILogSourceInfo,
  ILogTreeItem,
  LogAction,
  LogFailure,
  LogTreeItemKind,
  SvnPath,
  transform
} from "./common";
import { RepoLogProvider } from "./repoLogProvider";

/** Row actions that hand the selected change to the AI analysis panel. */
const AI_ACTIONS: Record<
  string,
  { readonly kind: AnalysisKind; readonly preset: AnalysisPreset }
> = {
  analyzeRevision: { kind: "revision", preset: "analyze" },
  reviewRevision: { kind: "revision", preset: "review" },
  purposeRevision: { kind: "revision", preset: "purpose" },
  testsRevision: { kind: "revision", preset: "tests" },
  analyzeRange: { kind: "range", preset: "analyze" },
  analyzeFile: { kind: "file", preset: "analyze" },
  askRevision: { kind: "ask", preset: "analyze" },
  askFile: { kind: "ask", preset: "analyze" }
};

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
  /**
   * Per changed-file line counts, keyed by revision then normalized
   * repository path. Absent revision = not counted yet; `null` = diff failed
   * or is unavailable. Kept separate from `paths` so adding statistics cannot
   * disturb consumers of the path list.
   */
  readonly stats: Record<string, Record<string, LineStats> | null>;
  readonly baseRevision: number | undefined;
  readonly isComplete: boolean;
  readonly loading: boolean;
  /**
   * A "load all" walk is running for the active source and can be cancelled.
   * Owned by the provider (which holds the AbortController), so the cancel
   * button survives switching away and back — a local "which button was
   * pressed" flag cannot.
   */
  readonly loadingAll: boolean;
  readonly error: string | undefined;
  readonly retryAction?: LogAction;
  /** Whether the row context menu offers the AI group (`svn.ai.enabled`). */
  readonly aiEnabled: boolean;
  /** Display name of the currently selected AI model, when known. */
  readonly aiModelName?: string;
}

/** A command the webview asked for, with the row it was requested on. */
export interface IRowArgs {
  readonly revision: string;
  readonly path?: string;
  readonly action?: string;
  /** For `compareRevisions`: the other end of the range (older one). */
  readonly from?: string;
  /** For the AI ask actions: the user's typed question. */
  readonly question?: string;
}

/** The message shape the webview sends back. */
export interface ITableMessage {
  readonly command: string;
  readonly key?: string;
  /** For `selectRevision`: the revision whose row the page just selected. */
  readonly revision?: string;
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
  private request?: { key: string; action: LogAction };
  private failure?: LogFailure;
  // 版本号只在单个仓库内唯一。条目对象随刷新而替换，旧缓存可自动释放。
  private readonly pathCache = new WeakMap<ISvnLogEntry, ITablePath[]>();
  private readonly disposables: Disposable[] = [];
  private lastState: ITableState | undefined;
  private disposed = false;
  private statsTimer?: ReturnType<typeof setTimeout>;
  private pendingStats?: { key: string; revision: string };
  private readonly ai = new AIProvider();
  private aiEnabledValue: boolean;
  private aiModelName?: string;

  constructor(
    private readonly provider: RepoLogProvider,
    private readonly post: (state: ITableState) => void,
    /** Delay before counting a selected row's lines; 0 loads immediately. */
    private readonly statsDebounceMs = 150
  ) {
    // 补接视图创建前的“查看此路径日志”请求。已有视图仍各自维护选择。
    this.activeKey = provider.activeSource;
    this.aiEnabledValue = configuration.get<boolean>("ai.enabled", true);
    this.disposables.push(
      provider.onDidChangeLogData(key => this.onLogDataChanged(key)),
      // A user action explicitly targeted a source (added it, or asked for
      // the log of a path whose source existed): follow it. Without this the
      // command only changed the cache and the view kept showing whatever
      // was selected before.
      provider.onDidAddSource(key => {
        if (this.disposed || !this.provider.getPage(key)) {
          return;
        }
        this.select(key);
        void this.ensureEntries();
      }),
      customModelStore.onDidChange(() => {
        void this.refreshAiState();
      })
    );
    void this.refreshAiState();
  }

  /**
   * Keep the AI toggle and model label in the posted state current. The
   * label needs an async lookup (custom or built-in models), so it is cached
   * and only posts when it actually changes; nothing is posted before the
   * first state (the page has not asked for one yet).
   */
  private async refreshAiState(): Promise<void> {
    if (this.disposed) return;
    const enabled = configuration.get<boolean>("ai.enabled", true);
    const label = await this.ai.currentModelLabel();
    if (this.disposed) return;
    const nextLabel = enabled ? label : undefined;
    if (this.aiEnabledValue === enabled && this.aiModelName === nextLabel) {
      return;
    }
    const previous = this.aiEnabledValue;
    this.aiEnabledValue = enabled;
    this.aiModelName = nextLabel;
    if (this.lastState) {
      this.postState();
    } else if (previous !== enabled && this.activeKey !== undefined) {
      // 页面已渲染但尚无请求时切换开关，需要把新状态推给当前表格。
      this.postState();
    }
  }

  public dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.statsTimer !== undefined) {
      clearTimeout(this.statsTimer);
      this.statsTimer = undefined;
    }
    this.pendingStats = undefined;
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  public async handleMessage(message: ITableMessage) {
    if (this.disposed) return;
    // 切源后，上个文档排队的行操作不能落到新仓库的同号版本上。
    if (
      message.command !== "selectSource" &&
      message.key !== undefined &&
      message.key !== this.activeKey
    )
      return;
    switch (message.command) {
      case "ready":
        this.pickActiveSource();
        return this.load("refreshSource");
      case "selectSource":
        if (message.key !== undefined && this.provider.getPage(message.key)) {
          this.select(message.key);
          return this.ensureEntries();
        }
        // 切换前若目标刚好被移除，立即告诉等待中的视图当前可用的源。
        this.pickActiveSource();
        return this.postState();
      case "loadMore":
      case "loadAll":
      case "refreshSource":
        return this.load(message.command);
      case "cancelLoadAll":
        if (this.activeKey !== undefined) {
          this.provider.cancelLoadAll(this.activeKey);
        }
        return;
      case "addSource":
        // 树退役后这里是唯一的添加入口：provider 自己弹输入框、建源，
        // 新源会通过 onDidChangeLogData 回到本控制器并自动选中。
        return this.provider.addRepolikeGui();
      case "removeSource":
        if (this.activeKey !== undefined) {
          this.provider.removeSource(this.activeKey);
        }
        return;
      case "runCommand":
        if (message.action && message.args)
          await this.runCommand(message.action, message.args);
        return;
      case "selectRevision":
        if (message.revision !== undefined) {
          await this.requestStats(message.revision);
        }
        return;
    }
  }

  /**
   * Count the selected revision's changed lines, debounced so holding an
   * arrow key through the history does not fire a `svn diff` per row.
   */
  private async requestStats(revision: string): Promise<void> {
    const key = this.activeKey;
    if (key === undefined) return;
    if (this.statsTimer !== undefined) {
      clearTimeout(this.statsTimer);
      this.statsTimer = undefined;
      this.pendingStats = undefined;
    }
    if (this.provider.hasRevisionStats?.(key, revision)) {
      // 侧栏与编辑器共享缓存，各自的上次快照却可能早于另一视图的统计。
      if (
        this.lastState?.activeKey !== key ||
        !Object.prototype.hasOwnProperty.call(this.lastState.stats, revision)
      ) {
        this.postState();
      }
      return;
    }
    if (this.statsDebounceMs <= 0) {
      return this.loadStats(key, revision);
    }
    this.pendingStats = { key, revision };
    this.statsTimer = setTimeout(() => {
      this.statsTimer = undefined;
      const pending = this.pendingStats;
      this.pendingStats = undefined;
      if (pending && !this.disposed) {
        void this.loadStats(pending.key, pending.revision);
      }
    }, this.statsDebounceMs);
  }

  private async loadStats(key: string, revision: string): Promise<void> {
    const loader = this.provider.loadRevisionStats;
    if (typeof loader !== "function") {
      return;
    }
    try {
      await loader.call(this.provider, key, revision);
    } catch {
      // Statistics are decorative; a failed diff leaves the row without them.
    }
    // Post even if the selection moved on: the statistics are cached per
    // revision and every host's next state carries them, so a stale reply is
    // harmless while a dropped one would leave the row spinning until requested
    // again. Only a disposed controller must stay silent.
    if (!this.disposed) {
      this.postState();
    }
  }

  public refresh(): void {
    this.postState();
  }

  private select(key: string | undefined) {
    if (key === this.activeKey) return;
    this.activeKey = key;
    this.request = undefined;
    this.failure = undefined;
    // 命令面板的“移除日志源”没有行参数，需要知道当前视图在看哪个源。
    this.provider.noteActiveSource(key);
  }

  private pickActiveSource() {
    const sources = this.provider.getSources();
    if (!sources.some(source => source.key === this.activeKey))
      this.select(sources[0]?.key);
  }

  private async load(action: LogAction) {
    const key = this.activeKey;
    if (!key || this.request || this.provider.getPage(key)?.loading) {
      this.postState();
      return;
    }
    const request = { key, action };
    this.request = request;
    this.failure = undefined;
    this.postState();
    try {
      if (action === "refreshSource") await this.provider.reload(key);
      else if (action === "loadAll") await this.provider.loadAll(key);
      else await this.provider.loadMore(key);
    } catch (error) {
      // 跨视图共享的错误由 provider 持有；仅在请求尚未进入 provider 时本地兜底。
      if (this.request === request && !this.provider.getPage(key)?.failure) {
        this.failure = { message: errorText(error), action };
      }
    } finally {
      if (this.request === request) {
        this.request = undefined;
        this.postState();
      }
    }
  }

  private async ensureEntries() {
    const page = this.activeKey && this.provider.getPage(this.activeKey);
    if (
      page &&
      !page.entries.length &&
      !page.isComplete &&
      !page.failure &&
      !this.failure
    ) {
      return this.load("loadMore");
    }
    this.postState();
  }

  private async onLogDataChanged(key: string | undefined): Promise<void> {
    if (this.disposed) return;
    if (key === undefined) {
      this.pickActiveSource();
      return this.ensureEntries();
    }
    if (key === this.activeKey) {
      this.failure = undefined;
      // 批量查询中间页也要显示，但起止状态由发起请求的控制器发送。
      if (
        this.request &&
        (!this.provider.getPage(key)?.loading ||
          this.request.action !== "loadAll")
      )
        return;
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

    // Comparing two revisions acts on the pair, not on one row's tree node:
    // the result is the range's patch, which `svn diff -r A:B` produces for
    // every changed file at once.
    if (command === "compareRevisions") {
      await this.compareRevisions(key, args.from, args.revision);
      return;
    }

    // AI 分析与自定义提问走独立面板，不经过树节点命令。
    const aiAction = AI_ACTIONS[command];
    if (aiAction) {
      await this.runAiAction(command, aiAction, key, entry, args);
      return;
    }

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
      revertPathTo: "svn.repolog.revertPathTo",
      blameAtRevision: "svn.repolog.blameAtRevision"
    };

    const target = fileCommandMap[command];
    if (target) {
      await commands.executeCommand(target, pathNode);
    }
  }

  /**
   * Collect the row's change context and open the AI analysis panel.
   *
   * The panel owns the SVN read, the disclosure and the model call; this only
   * resolves the log source and the row it belongs to, so closing the sidebar
   * table mid-request does not interrupt generation.
   */
  private async runAiAction(
    command: string,
    aiAction: { readonly kind: AnalysisKind; readonly preset: AnalysisPreset },
    key: string,
    entry: ISvnLogEntry,
    args: IRowArgs
  ): Promise<void> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      window.showErrorMessage(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
      return;
    }
    const cached = this.provider.getCachedLog(key);
    if (!cached) {
      return;
    }
    const isAsk = command === "askRevision" || command === "askFile";
    const question = isAsk ? (args.question || "").trim() : undefined;
    if (isAsk && !question) {
      // 浮层已经拦住空问题；这里兜底避免空请求打开面板。
      return;
    }
    const path =
      aiAction.kind === "file" || command === "askFile" ? args.path : undefined;
    if (aiAction.kind === "file" && !path) {
      return;
    }
    const memento =
      typeof this.provider.aiDisclosureMemento === "function"
        ? this.provider.aiDisclosureMemento()
        : undefined;
    AiAnalysisPanel.open({
      repo: cached.repo,
      logTarget: cached.svnTarget,
      entry,
      kind: aiAction.kind,
      preset: aiAction.preset,
      args: {
        revision: args.revision,
        path,
        action: args.action,
        from: aiAction.kind === "range" ? args.from : undefined,
        question
      },
      memento
    });
  }

  /**
   * Show the patch between two revisions of the active log source.
   *
   * The diff is written to a temporary document on the `tempsvnfs` scheme and
   * opened like any other file, which keeps it copyable and searchable. An
   * empty range (two revisions that changed the same content) is reported
   * rather than opening an empty tab.
   */
  private async compareRevisions(
    key: string,
    from: string | undefined,
    to: string
  ): Promise<void> {
    if (from === undefined || from === to) {
      return;
    }

    const cached = this.provider.getCachedLog(key);
    if (!cached) {
      return;
    }

    // The temporary document lives one level deep, so the folder must exist.
    // `stat` throws for a missing entry rather than answering undefined.
    const folder = Uri.parse("tempsvnfs:/log-diff", true);
    try {
      tempSvnFs.stat(folder);
    } catch {
      tempSvnFs.createDirectory(folder);
    }

    // `svn diff -r` wants the older end first.
    const older = Number(from) <= Number(to) ? from : to;
    const newer = older === from ? to : from;

    let patch: string;
    try {
      patch = await cached.repo.diffRange(older, newer, cached.svnTarget);
    } catch (error) {
      window.showErrorMessage(
        l10n.t(
          "Unable to compare r{0} with r{1}: {2}",
          older,
          newer,
          error instanceof Error ? error.message : String(error)
        )
      );
      return;
    }

    if (!patch.trim()) {
      window.showInformationMessage(
        l10n.t("r{0} and r{1} have no differences.", older, newer)
      );
      return;
    }

    const uri = Uri.parse(
      `tempsvnfs:/log-diff/r${older}..r${newer}.diff`,
      true
    );
    tempSvnFs.writeFile(uri, encodeForEditor(patch, uri), {
      create: true,
      overwrite: true
    });

    await window.showTextDocument(uri, { preview: true });
  }

  private pathsOf(entry: ISvnLogEntry): ITablePath[] {
    const cached = this.pathCache.get(entry);
    if (cached) {
      return cached;
    }

    const paths = (entry.paths ?? []).map(
      (p: ISvnLogEntryPath): ITablePath => ({
        path: p._,
        action: p.action ?? "M"
      })
    );
    this.pathCache.set(entry, paths);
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

    const stats =
      this.activeKey !== undefined
        ? (this.provider.getAllRevisionStats?.(this.activeKey) ?? {})
        : {};

    const loading = !!this.request || !!page?.loading;
    const failure = loading ? undefined : (page?.failure ?? this.failure);
    const state: ITableState = {
      sources,
      activeKey: this.activeKey,
      entries,
      paths,
      stats,
      baseRevision:
        this.activeKey !== undefined
          ? this.provider.getBaseRevision(this.activeKey)
          : undefined,
      isComplete: page?.isComplete ?? true,
      loading,
      loadingAll: !!page?.loadingAll,
      error: failure?.message,
      retryAction: failure?.action,
      aiEnabled: this.aiEnabledValue,
      aiModelName: this.aiModelName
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
  return l10n.t("SVN Log");
}
