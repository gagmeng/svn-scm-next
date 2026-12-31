import * as assert from "assert";
import {
  commands,
  Disposable,
  EventEmitter,
  extensions,
  Memento,
  Uri,
  window
} from "vscode";
import { AiAnalysisPanel, IAiAnalysisRequest } from "../ai/aiAnalysisPanel";
import { customModelStore } from "../ai/customModelStore";
import { configuration } from "../helpers/configuration";
import {
  IRowArgs,
  LogTableController,
  ITableState
} from "../historyView/logTableController";
import { LogTableView } from "../historyView/logTableView";
import { ICachedLog, ILogPage, ILogSourceInfo } from "../historyView/common";
import { RepoLogProvider } from "../historyView/repoLogProvider";
import { IRemoteRepository } from "../remoteRepository";
import { ISvnLogEntry } from "../common/types";

/**
 * A stand-in for the parts of `RepoLogProvider` the controller and the view
 * use. The real provider runs `svn log`; these tests are about the wiring —
 * which source is chosen, what is posted where, and that hiding a view and
 * showing it again does not lose or duplicate anything.
 */
class FakeProvider {
  private readonly data = new Map<
    string,
    { entries: ISvnLogEntry[]; isComplete: boolean; base?: number }
  >();
  /**
   * What the repository would return on a fresh query, per source.
   *
   * `reload` copies this back into the cache, which is what lets a test model
   * a commit that lands after the source was first loaded — the situation the
   * table used to show stale, and the reason `ready` refreshes.
   */
  private readonly server = new Map<string, ISvnLogEntry[]>();
  public readonly onDidChangeLogDataEmitter = new EventEmitter<
    string | undefined
  >();
  public readonly onDidChangeLogData = this.onDidChangeLogDataEmitter.event;
  public readonly onDidAddSourceEmitter = new EventEmitter<string>();
  public readonly onDidAddSource = this.onDidAddSourceEmitter.event;
  public loadMoreCalls = 0;
  public reloadCalls = 0;
  public readonly sources: ILogSourceInfo[] = [];
  public readonly stats = new Map<
    string,
    Map<
      string,
      Record<
        string,
        { added: number; deleted: number; modified: number }
      > | null
    >
  >();
  public statsLoads: string[] = [];
  /** When set, `loadRevisionStats` waits for this promise instead of resolving at once. */
  public statsGate: Promise<void> | undefined;

  hasRevisionStats(key: string, revision: string): boolean {
    return Boolean(this.stats.get(key)?.has(revision));
  }

  getAllRevisionStats(key: string) {
    const result: Record<
      string,
      Record<
        string,
        { added: number; deleted: number; modified: number }
      > | null
    > = {};
    const map = this.stats.get(key);
    if (map) {
      for (const [revision, stats] of map) {
        result[revision] = stats;
      }
    }
    return result;
  }

  async loadRevisionStats(key: string, revision: string): Promise<void> {
    this.statsLoads.push(`${key}@${revision}`);
    if (this.statsGate) {
      await this.statsGate;
    }
    let map = this.stats.get(key);
    if (!map) {
      map = new Map();
      this.stats.set(key, map);
    }
    if (!map.has(revision)) {
      map.set(revision, {
        "trunk/a.txt": { added: 2, deleted: 1, modified: 1 }
      });
    }
  }

  /** The compare- revisions path needs this; the tests here never diff. */
  getCachedLog(_key: string): ICachedLog | undefined {
    return this.cachedLogs.get(_key);
  }

  /** Log sources with a repository behind them, for AI analysis routing. */
  private readonly cachedLogs = new Map<string, ICachedLog>();
  private disclosureMemento: Memento | undefined;

  setAiTarget(key: string, repo: IRemoteRepository, memento?: Memento) {
    const uri = Uri.parse(key);
    this.cachedLogs.set(key, {
      entries: this.data.get(key)?.entries ?? [],
      svnTarget: uri,
      isComplete: this.data.get(key)?.isComplete ?? true,
      repo,
      persisted: { commitFrom: "HEAD" },
      order: 0
    });
    if (memento) {
      this.disclosureMemento = memento;
    }
  }

  aiDisclosureMemento(): Memento | undefined {
    return this.disclosureMemento;
  }

  cancelLoadAll(_key: string) {
    // No walk is ever in flight in these tests.
  }

  addSource(key: string, entries: ISvnLogEntry[] = [], isComplete = false) {
    this.data.set(key, { entries: [...entries], isComplete });
    this.server.set(key, [...entries]);
    this.sources.push({
      key,
      userAdded: false,
      from: "HEAD",
      loaded: entries.length,
      isComplete
    });
    this.onDidAddSourceEmitter.fire(key);
  }

  /** A commit lands in the repository after the source was cached. */
  commit(key: string, e: ISvnLogEntry) {
    this.server.get(key)?.unshift(e);
  }

  /** 记下表格当前选中的源，供“移除日志源”命令断言。 */
  public reportedActiveKey: string | undefined;
  noteActiveSource(key: string | undefined) {
    this.reportedActiveKey = key;
  }

  getSources(): ILogSourceInfo[] {
    return this.sources;
  }

  getPage(key: string): ILogPage | undefined {
    const d = this.data.get(key);
    return d === undefined
      ? undefined
      : { key, entries: d.entries, isComplete: d.isComplete };
  }

  getBaseRevision(key: string): number | undefined {
    return this.data.get(key)?.base;
  }

  async loadMore(key: string) {
    this.loadMoreCalls++;
    const d = this.data.get(key);
    if (!d) {
      return;
    }
    d.entries.push(
      entry(String(Number(d.entries.at(-1)?.revision ?? "0") + 1))
    );
    this.onDidChangeLogDataEmitter.fire(key);
  }

  public loadAllCalls = 0;

  /** Stands in for walking every remaining page, ending the source. */
  async loadAll(key: string): Promise<number> {
    this.loadAllCalls++;
    const d = this.data.get(key);
    if (!d) {
      return 0;
    }
    const before = d.entries.length;
    d.entries.push(entry("100"));
    d.isComplete = true;
    this.onDidChangeLogDataEmitter.fire(key);
    return d.entries.length - before;
  }

  async reload(key: string) {
    this.reloadCalls++;
    const d = this.data.get(key);
    const fromServer = this.server.get(key);
    if (!d || !fromServer) {
      return;
    }
    d.entries = [...fromServer];
    this.onDidChangeLogDataEmitter.fire(key);
  }
}

function entry(revision: string, message = `commit ${revision}`): ISvnLogEntry {
  return {
    revision,
    author: "author",
    date: "2026-01-01T00:00:00Z",
    msg: message,
    paths: [{ _: "/trunk/a.txt", action: "M", kind: "file" }]
  };
}

function controllerFor(provider: FakeProvider, debounceMs = 0) {
  const posted: ITableState[] = [];
  const controller = new LogTableController(
    provider as unknown as RepoLogProvider,
    state => posted.push(state),
    debounceMs
  );
  return { controller, posted };
}

suite("Log table substrate", () => {
  suite("LogTableController", () => {
    test("selects the first source and loads it on ready", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one");
      provider.addSource("svn://two");

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });

      assert.equal(posted.length > 0, true, "ready must post a state");
      const state = posted.at(-1) as ITableState;
      assert.equal(state.activeKey, "svn://one");
      assert.equal(
        provider.reloadCalls,
        1,
        "a blank source is loaded, not just displayed"
      );
      controller.dispose();
    });

    test("ready shows commits made after the source was first cached", async () => {
      // The regression this guards: a source is created (and its page
      // fetched) the moment the working copy opens; commits made afterwards
      // are not in that page, and showing it unchanged made the table look
      // broken — the symptom was "expected two commits, got 1".
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });

      provider.commit("svn://one", entry("2"));
      provider.commit("svn://one", entry("3"));

      await controller.handleMessage({ command: "ready" });

      const state = posted.at(-1) as ITableState;
      assert.deepStrictEqual(
        state.entries.map(e => e.revision),
        ["3", "2", "1"]
      );
      controller.dispose();
    });

    test("a second host selecting another source posts that source", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);
      provider.addSource("svn://two", [entry("2")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      await controller.handleMessage({
        command: "selectSource",
        key: "svn://two"
      });

      const state = posted.at(-1) as ITableState;
      assert.equal(state.activeKey, "svn://two");
      assert.equal(state.entries[0].revision, "2");
      controller.dispose();
    });

    test("同号版本切换来源、执行 Diff 及移除当前来源时不串用路径", async () => {
      const provider = new FakeProvider();
      const other = entry("42");
      other.paths = [{ _: "/other/b.txt", action: "A", kind: "file" }];
      provider.addSource("A", [entry("42")], true);
      provider.addSource("B", [other], true);
      const { controller, posted } = controllerFor(provider);
      const original = commands.executeCommand;
      const calls: unknown[] = [];
      try {
        await controller.handleMessage({ command: "ready" });
        await controller.handleMessage({ command: "selectSource", key: "B" });
        assert.deepStrictEqual(posted.at(-1)?.paths["42"], [
          { path: "/other/b.txt", action: "A" }
        ]);
        (commands as any).executeCommand = (cmd: string, node: any) => {
          calls.push([cmd, node.parent.parent.data.toString(), node.data._]);
        };
        for (const key of ["A", "B"]) {
          await controller.handleMessage({
            command: "runCommand",
            key,
            action: "openDiff",
            args: { revision: "42", path: "/other/b.txt" }
          });
        }
        assert.deepStrictEqual(calls, [
          ["svn.repolog.openDiff", "B", "/other/b.txt"]
        ]);
        await controller.handleMessage({ command: "selectSource", key: "A" });
        assert.equal(posted.at(-1)?.paths["42"][0].path, "/trunk/a.txt");
        provider.sources.shift();
        provider.onDidChangeLogDataEmitter.fire(undefined);
        assert.equal(posted.at(-1)?.paths["42"][0].path, "/other/b.txt");
      } finally {
        (commands as any).executeCommand = original;
        controller.dispose();
      }
    });

    test("切换到已有数据的仓库后，旧请求失败不影响当前视图", async () => {
      const provider = new FakeProvider();
      provider.addSource("one", [entry("7")]);
      provider.addSource("two", [entry("7")], true);
      let fail!: (e: Error) => void;
      provider.reload = () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        });
      const { controller, posted } = controllerFor(provider);
      const old = controller.handleMessage({ command: "ready" });
      await controller.handleMessage({ command: "selectSource", key: "two" });
      fail(new Error("offline"));
      await old;
      assert.equal(posted.at(-1)?.loading, false);
      assert.equal(posted.at(-1)?.error, undefined);
      assert.equal(posted.at(-1)?.activeKey, "two");
      controller.dispose();
    });

    test("refresh clears the path cache and reloads the source", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const { controller } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      // `ready` refreshes once; the explicit refresh is the second call.
      assert.equal(provider.reloadCalls, 1);
      await controller.handleMessage({ command: "refreshSource" });

      assert.equal(provider.reloadCalls, 2);
      controller.dispose();
    });

    test("loadAll reaches the provider's bulk load and posts its result", async () => {
      // The UI cannot walk pages itself: one `loadAll` message must become a
      // single provider call, and the state after it must show the entries it
      // brought in and the completion it reached.
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")]);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      const before = posted.length;

      await controller.handleMessage({ command: "loadAll" });

      assert.equal(provider.loadAllCalls, 1);
      assert.equal(provider.loadMoreCalls, 0, "bulk load is not paging");
      assert.ok(posted.length > before, "the result is posted");
      const state = posted.at(-1) as ITableState;
      assert.equal(state.isComplete, true);
      assert.equal(state.loading, false);
      assert.deepStrictEqual(state.entries.map(e => e.revision).sort(), [
        "1",
        "100"
      ]);
      controller.dispose();
    });

    test("a provider change for the active source re-posts state", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      const before = posted.length;

      provider.onDidChangeLogDataEmitter.fire("svn://one");
      // The event handler is async; let it run.
      await new Promise(resolve => setTimeout(resolve, 10));

      assert.ok(posted.length > before, "a change should trigger a redraw");
      controller.dispose();
    });

    test("entries carry their changed paths, keyed by revision", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("7")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });

      const state = posted.at(-1) as ITableState;
      assert.deepStrictEqual(state.paths["7"], [
        { path: "/trunk/a.txt", action: "M" }
      ]);
      controller.dispose();
    });

    test("disposed controllers ignore further provider changes", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      const before = posted.length;

      controller.dispose();
      provider.onDidChangeLogDataEmitter.fire("svn://one");
      await new Promise(resolve => setTimeout(resolve, 10));

      assert.equal(posted.length, before, "nothing is posted after dispose");
    });

    test("runCommand reads the action, not the message's command", async () => {
      // A row action arrives as { command: "runCommand", action: "openDiff" }.
      // When the action travelled under `command`, the whole message matched
      // no branch and every file double-click silently did nothing.
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("7")], true);

      const { controller } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });

      const calls: { command: string; args: unknown }[] = [];
      const { commands } = require("vscode") as typeof import("vscode");
      const original = commands.executeCommand;
      (commands as any).executeCommand = (cmd: string, ...args: unknown[]) => {
        calls.push({ command: cmd, args: args[0] });
        return Promise.resolve(undefined);
      };

      try {
        await controller.handleMessage({
          command: "runCommand",
          action: "copyRevision",
          args: { revision: "7" }
        });

        assert.deepStrictEqual(
          calls.map(c => c.command),
          ["svn.repolog.copyrevision"],
          "the action must reach the tree's own command"
        );
      } finally {
        (commands as any).executeCommand = original;
        controller.dispose();
      }
    });

    test("an action with no args is ignored, without throwing", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("7")], true);

      const { controller } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });

      // A message from a stale page or a malformed sender must not break the
      // host; it simply does nothing.
      await controller.handleMessage({ command: "runCommand" });
      await controller.handleMessage({
        command: "runCommand",
        action: "openDiff"
      });
      controller.dispose();
    });

    test("切换源时把当前源报告给 provider，供无参命令使用", async () => {
      // 命令面板里的“移除日志源”不带行参数，只能依赖视图报告它在看哪个源。
      const provider = new FakeProvider();
      provider.addSource("one", [entry("1")], true);
      provider.addSource("two", [entry("2")], true);

      const { controller } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      assert.equal(provider.reportedActiveKey, "one");

      await controller.handleMessage({ command: "selectSource", key: "two" });
      assert.equal(
        provider.reportedActiveKey,
        "two",
        "the palette command acts on the source the view is showing"
      );
      controller.dispose();
    });

    test("selecting a row loads and posts its line statistics once", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("7"), entry("6")], true);

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      await controller.handleMessage({
        command: "selectRevision",
        key: "svn://one",
        revision: "7"
      });

      assert.deepStrictEqual(provider.statsLoads, ["svn://one@7"]);
      assert.deepStrictEqual(posted.at(-1)?.stats["7"], {
        "trunk/a.txt": { added: 2, deleted: 1, modified: 1 }
      });

      // Selecting the same row again uses the cache: no second svn diff.
      await controller.handleMessage({
        command: "selectRevision",
        key: "svn://one",
        revision: "7"
      });
      assert.deepStrictEqual(provider.statsLoads, ["svn://one@7"]);
      controller.dispose();
    });

    test("共享缓存只向尚未收到统计的视图补发一次，含不可用结果", async () => {
      const provider = new FakeProvider();
      provider.addSource("wc", [entry("7"), entry("6")], true);
      const editor = controllerFor(provider);
      const sidebar = controllerFor(provider);
      try {
        await editor.controller.handleMessage({ command: "ready" });
        await sidebar.controller.handleMessage({ command: "ready" });
        const select = { command: "selectRevision", key: "wc", revision: "7" };
        await editor.controller.handleMessage(select);
        const before = sidebar.posted.length;
        assert.deepStrictEqual(sidebar.posted.at(-1)?.stats, {});
        await sidebar.controller.handleMessage(select);
        await sidebar.controller.handleMessage(select);
        assert.equal(sidebar.posted.length, before + 1);
        assert.deepStrictEqual(
          sidebar.posted.at(-1)?.stats,
          editor.posted.at(-1)?.stats
        );
        provider.stats.get("wc")!.set("6", null);
        const unavailable = { ...select, revision: "6" };
        await sidebar.controller.handleMessage(unavailable);
        await sidebar.controller.handleMessage(unavailable);
        assert.strictEqual(sidebar.posted.at(-1)?.stats["6"], null);
        assert.equal(sidebar.posted.length, before + 2);
        assert.deepStrictEqual(provider.statsLoads, ["wc@7"]);
      } finally {
        editor.controller.dispose();
        sidebar.controller.dispose();
      }
    });

    test("rapid row changes are debounced to the last revision", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("7"), entry("6")], true);

      const { controller } = controllerFor(provider, 20);
      await controller.handleMessage({ command: "ready" });
      await controller.handleMessage({
        command: "selectRevision",
        key: "svn://one",
        revision: "7"
      });
      await controller.handleMessage({
        command: "selectRevision",
        key: "svn://one",
        revision: "6"
      });
      assert.deepStrictEqual(
        provider.statsLoads,
        [],
        "nothing is requested before the debounce fires"
      );
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.deepStrictEqual(provider.statsLoads, ["svn://one@6"]);
      controller.dispose();
    });

    test("a stale stats response does not overwrite the newly selected source", async () => {
      const provider = new FakeProvider();
      provider.addSource("one", [entry("7")], true);
      provider.addSource("two", [entry("7")], true);
      let release!: () => void;
      provider.statsGate = new Promise<void>(resolve => {
        release = resolve;
      });

      const { controller, posted } = controllerFor(provider);
      await controller.handleMessage({ command: "ready" });
      const loading = controller.handleMessage({
        command: "selectRevision",
        key: "one",
        revision: "7"
      });
      await controller.handleMessage({ command: "selectSource", key: "two" });
      release();
      await loading;

      const last = posted.at(-1)!;
      assert.equal(last.activeKey, "two");
      assert.deepStrictEqual(
        last.stats,
        {},
        "one's statistics must not appear on two's state"
      );
      controller.dispose();
    });

    suite("AI 分组路由与状态", () => {
      const saved = {
        configGet: configuration.get,
        showErrorMessage: window.showErrorMessage,
        showInformationMessage: window.showInformationMessage,
        open: AiAnalysisPanel.open
      };
      let settings: Record<string, unknown>;
      let opened: IAiAnalysisRequest[];

      setup(() => {
        settings = {
          "ai.enabled": true,
          "ai.model": "",
          "ai.customModels": []
        };
        (configuration as unknown as Record<string, unknown>).get = (
          section: string,
          fallback?: unknown
        ) => (section in settings ? settings[section] : fallback);
        const errors: string[] = [];
        (window as unknown as Record<string, unknown>).showErrorMessage = (
          message: string
        ) => {
          errors.push(message);
          return Promise.resolve(undefined);
        };
        (window as unknown as Record<string, unknown>).showInformationMessage =
          () => Promise.resolve(undefined);
        opened = [];
        (
          AiAnalysisPanel as unknown as {
            open: (r: IAiAnalysisRequest) => unknown;
          }
        ).open = (request: IAiAnalysisRequest) => {
          opened.push(request);
          return undefined;
        };
      });

      teardown(() => {
        (configuration as unknown as Record<string, unknown>).get =
          saved.configGet;
        (window as unknown as Record<string, unknown>).showErrorMessage =
          saved.showErrorMessage;
        (window as unknown as Record<string, unknown>).showInformationMessage =
          saved.showInformationMessage;
        (AiAnalysisPanel as unknown as { open: unknown }).open = saved.open;
      });

      function aiProvider(memento?: Memento) {
        const provider = new FakeProvider();
        provider.addSource("svn://one", [entry("7"), entry("6")], true);
        const repo = {
          getRepositoryRoot: () => "svn://one",
          diffRangeBuffer: async () => Buffer.from("", "utf8")
        } as unknown as IRemoteRepository;
        provider.setAiTarget("svn://one", repo, memento);
        return provider;
      }

      function dispatch(
        controller: LogTableController,
        action: string,
        args: IRowArgs
      ) {
        return controller.handleMessage({
          command: "runCommand",
          action,
          args
        });
      }

      test("state 默认携带 aiEnabled 与模型名；提示关闭后动作被拒绝并给出提示", async () => {
        const provider = aiProvider();
        const { controller, posted } = controllerFor(provider);
        await controller.handleMessage({ command: "ready" });
        await new Promise(resolve => setTimeout(resolve, 20));
        const state = posted.at(-1)!;
        assert.strictEqual(state.aiEnabled, true);
        assert.strictEqual(state.aiModelName, undefined);

        settings["ai.enabled"] = false;
        (
          customModelStore as unknown as { _onDidChange: EventEmitter<void> }
        )._onDidChange.fire();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(posted.at(-1)?.aiEnabled, false);

        const errors: string[] = [];
        (window as unknown as Record<string, unknown>).showErrorMessage = (
          message: string
        ) => {
          errors.push(message);
          return Promise.resolve(undefined);
        };
        await dispatch(controller, "analyzeRevision", { revision: "7" });
        assert.strictEqual(opened.length, 0);
        assert.ok(
          errors.some(message => message.includes("svn.ai.enabled")),
          "关闭 AI 时给出提示而非静默忽略"
        );
        controller.dispose();
      });

      test("分析动作把行、来源与仓库路由给面板，提问动作透传问题", async () => {
        const memento = {
          get: () => true,
          update: async () => undefined,
          keys: () => []
        } as unknown as Memento;
        const provider = aiProvider(memento);
        const { controller } = controllerFor(provider);
        await controller.handleMessage({ command: "ready" });

        await dispatch(controller, "analyzeRevision", { revision: "7" });
        await dispatch(controller, "reviewRevision", { revision: "7" });
        await dispatch(controller, "purposeRevision", { revision: "7" });
        await dispatch(controller, "testsRevision", { revision: "7" });
        assert.deepStrictEqual(
          opened.map(request => [request.kind, request.preset]),
          [
            ["revision", "analyze"],
            ["revision", "review"],
            ["revision", "purpose"],
            ["revision", "tests"]
          ]
        );
        assert.strictEqual(opened[0].logTarget.toString(), "svn://one");
        assert.strictEqual(opened[0].entry.revision, "7");
        assert.strictEqual(opened[0].memento, memento);

        await dispatch(controller, "analyzeRange", {
          revision: "7",
          from: "6"
        });
        const range = opened.at(-1)!;
        assert.strictEqual(range.kind, "range");
        assert.strictEqual(range.args.from, "6");
        assert.strictEqual(range.args.revision, "7");

        await dispatch(controller, "analyzeFile", {
          revision: "7",
          path: "/trunk/a.txt",
          action: "M"
        });
        const file = opened.at(-1)!;
        assert.strictEqual(file.kind, "file");
        assert.deepStrictEqual(file.args, {
          revision: "7",
          path: "/trunk/a.txt",
          action: "M",
          from: undefined,
          question: undefined
        });

        // 空问题不会打开面板；非空问题透传到 ask 请求。
        const before = opened.length;
        await dispatch(controller, "askRevision", {
          revision: "7",
          question: "   "
        });
        assert.strictEqual(opened.length, before);
        await dispatch(controller, "askFile", {
          revision: "7",
          path: "/trunk/a.txt",
          action: "M",
          question: " 为什么会这样？ "
        });
        const ask = opened.at(-1)!;
        assert.strictEqual(ask.kind, "ask");
        assert.strictEqual(ask.args.question, "为什么会这样？");
        assert.strictEqual(ask.args.path, "/trunk/a.txt");
        controller.dispose();
      });

      test("无缓存来源或文件动作缺少路径时不打开面板", async () => {
        const provider = new FakeProvider();
        provider.addSource("svn://one", [entry("7")], true);
        const { controller } = controllerFor(provider);
        await controller.handleMessage({ command: "ready" });
        await dispatch(controller, "analyzeRevision", { revision: "7" });
        assert.strictEqual(opened.length, 0);

        const second = aiProvider();
        const made = controllerFor(second);
        await made.controller.handleMessage({ command: "ready" });
        await dispatch(made.controller, "analyzeFile", { revision: "7" });
        assert.strictEqual(opened.length, 0);
        made.controller.dispose();
        controller.dispose();
      });

      test("dispose 后模型变化不再触发状态回发", async () => {
        const provider = aiProvider();
        const { controller, posted } = controllerFor(provider);
        await controller.handleMessage({ command: "ready" });
        await new Promise(resolve => setTimeout(resolve, 20));
        const before = posted.length;
        controller.dispose();
        settings["ai.model"] = "custom:gone";
        (
          customModelStore as unknown as { _onDidChange: EventEmitter<void> }
        )._onDidChange.fire();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(posted.length, before);
      });
    });
  });

  suite("LogTableView", () => {
    /**
     * The subset of `WebviewView` the provider touches: document lifetime,
     * the message channel, and `onDidDispose`.
     */
    function fakeView() {
      const messages: unknown[] = [];
      const disposeEmitter = new EventEmitter<void>();
      const messageDisposables: Disposable[] = [];
      let messageHandler: ((m: unknown) => void) | undefined;

      const view = {
        webview: {
          options: {},
          cspSource: "vscode-resource:",
          asWebviewUri: (file: unknown) => file,
          html: "",
          async postMessage(message: unknown) {
            messages.push(message);
            return true;
          },
          onDidReceiveMessage(handler: (m: unknown) => void) {
            messageHandler = handler;
            const d = new Disposable(() => {
              if (messageHandler === handler) {
                messageHandler = undefined;
              }
            });
            messageDisposables.push(d);
            return d;
          }
        },
        onDidDispose(listener: () => void) {
          return disposeEmitter.event(listener);
        }
      };

      return {
        view: view as unknown,
        messages,
        send(message: unknown) {
          messageHandler?.(message);
        },
        /** What the workbench does when the view is hidden. */
        dispose() {
          messageDisposables.forEach(d => d.dispose());
          disposeEmitter.fire();
        }
      };
    }

    test("registers itself for the contributed view id", async () => {
      await extensions.getExtension("gagmeng.svn-scm-next")!.activate();
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const table = new LogTableView(
        provider as unknown as RepoLogProvider,
        "repologTableTest1",
        false
      );
      try {
        // The command the real view's title button runs is registered by the
        // extension's own instance, which is already live in this host.
        const all = await commands.getCommands(true);
        assert.ok(all.includes("svn.repolog.viewInEditor"));
      } finally {
        // Mocha retries a failed test once (`retries: 1`), and this host keeps
        // a view provider registered until it is disposed. An assertion that
        // fails before `dispose()` would leave "repologTableTest1" taken, and
        // the retry would fail on the registration rather than on the real
        // cause — hiding what actually went wrong.
        table.dispose();
      }
    });

    test("resolving the view renders it and answers its ready message", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      const table = new LogTableView(
        provider as unknown as RepoLogProvider,
        "repologTableTest2",
        false
      );
      try {
        const fake = fakeView();
        table.resolveWebviewView(fake.view as never);

        assert.equal(table.isResolved, true);
        const html = (fake.view as { webview: { html: string } }).webview.html;
        assert.ok(
          html.includes("<table"),
          "the view renders the table document"
        );

        fake.send({ command: "ready" });
        await new Promise(resolve => setTimeout(resolve, 20));

        assert.ok(fake.messages.length > 0, "ready is answered with a state");
        const message = fake.messages.at(-1) as {
          command: string;
          state: ITableState;
        };
        assert.equal(message.command, "state");
        assert.equal(message.state.activeKey, "svn://one");
      } finally {
        table.dispose();
      }
    });

    test("re-resolving keeps answering, as when the view is hidden and shown", async () => {
      const provider = new FakeProvider();
      provider.addSource("svn://one", [entry("1")], true);

      // The workbench only allows one provider per view id, so the instance
      // outlives individual documents — exactly like the real one.
      const table = new LogTableView(
        provider as unknown as RepoLogProvider,
        "repologTableTest3",
        false
      );

      try {
        const first = fakeView();
        table.resolveWebviewView(first.view as never);
        first.send({ command: "ready" });
        await new Promise(resolve => setTimeout(resolve, 20));

        // Hiding the view disposes its document (retainContextWhenHidden is
        // off), then showing it resolves the provider again.
        first.dispose();
        assert.equal(
          table.isResolved,
          false,
          "a disposed view is not resolved"
        );

        const second = fakeView();
        table.resolveWebviewView(second.view as never);
        second.send({ command: "ready" });
        await new Promise(resolve => setTimeout(resolve, 20));

        assert.ok(second.messages.length > 0, "the new document gets a state");
        const message = second.messages.at(-1) as { state: ITableState };
        assert.equal(message.state.activeKey, "svn://one");

        // The message handler from the old document must not still be live and
        // double-posting into the provider (or into the new document).
        first.send({ command: "loadMore" });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(
          provider.loadMoreCalls,
          0,
          "a stale document's message should not reach the provider"
        );
      } finally {
        table.dispose();
      }
    });
  });
});
