import * as assert from "assert";
import { commands, EventEmitter, Uri, version } from "vscode";
import { Operation } from "../common/types";
import { isUnsupportedApiProposal } from "../helpers/optionalApi";
import { registerTimelineCompat } from "../helpers/timelineCompat";
import { SvnTimelineProvider } from "../timelineProvider";
import * as testUtil from "./testUtil";

suite("Timeline API compatibility", () => {
  const unsupported = (error: unknown) =>
    isUnsupportedApiProposal(error, "timeline");

  test("稳定宿主使用 (id, label, schemes, provider) 注册", () => {
    let received: unknown[] = [];
    const stable = { onDidChangeTimeline: () => undefined };
    const legacy = { id: "legacy" };
    const register = (
      id: string,
      label: string,
      schemes: readonly string[],
      provider: unknown
    ) => {
      received = [id, label, schemes, provider];
      return { dispose() {} };
    };
    const result = registerTimelineCompat(
      register,
      undefined,
      "svn-history",
      "SVN History",
      ["file"],
      legacy,
      stable,
      unsupported
    );
    assert.deepStrictEqual(result.mode, "stable");
    assert.strictEqual(result.registered, true);
    assert.deepStrictEqual(received, [
      "svn-history",
      "SVN History",
      ["file"],
      stable
    ]);
  });

  test("旧提案宿主使用 (schemes, provider) 注册", () => {
    let received: unknown[] = [];
    const stable = { onDidChangeTimeline: () => undefined };
    const legacy = {
      id: "svn-history",
      label: "SVN History",
      provideTimeline: () => undefined
    };
    const register = (schemes: readonly string[], provider: unknown) => {
      received = [schemes, provider];
      return { dispose() {} };
    };
    const result = registerTimelineCompat(
      register,
      undefined,
      "svn-history",
      "SVN History",
      ["file"],
      legacy,
      stable,
      unsupported
    );
    assert.deepStrictEqual(result.mode, "proposed");
    assert.strictEqual(result.registered, true);
    assert.deepStrictEqual(received, [["file"], legacy]);
  });

  test("区分宿主不支持与真实注册错误", () => {
    assert.strictEqual(
      isUnsupportedApiProposal(
        new Error(
          "Extension 'gagmeng.svn-scm-next' CANNOT use API proposal: timeline. Missing"
        ),
        "timeline"
      ),
      true
    );
    assert.strictEqual(
      isUnsupportedApiProposal(
        new Error("Extension CANNOT use API proposal: scmHistoryProvider"),
        "timeline"
      ),
      false
    );
    assert.strictEqual(
      isUnsupportedApiProposal(
        new Error("Timeline API is unavailable in this host"),
        "timeline"
      ),
      true
    );
    assert.strictEqual(
      isUnsupportedApiProposal(
        new Error("Timeline Provider svn-history already exists."),
        "timeline"
      ),
      false
    );

    const unavailable = registerTimelineCompat(
      (scheme: string, provider: unknown) => {
        void scheme;
        void provider;
        throw new Error("Extension CANNOT use API proposal: timeline");
      },
      undefined,
      "svn-history",
      "SVN History",
      ["file"],
      {},
      {},
      unsupported
    );
    assert.deepStrictEqual(unavailable, {
      mode: "proposed",
      registered: false
    });

    assert.throws(
      () =>
        registerTimelineCompat(
          (id: string, label: string, scheme: string[], provider: unknown) => {
            void id;
            void label;
            void scheme;
            void provider;
            throw new Error("Timeline Provider svn-history already exists.");
          },
          undefined,
          "svn-history",
          "SVN History",
          ["file"],
          {},
          {},
          unsupported
        ),
      /already exists/
    );
  });

  test("提供商返回旧版 paging 与稳定版顶层 cursor，提交和更新后通知变更", async () => {
    const operations = new EventEmitter<Operation>();
    const opened = new EventEmitter<unknown>();
    const closed = new EventEmitter<unknown>();
    const entries = [
      {
        revision: "2",
        author: "a",
        date: "2026-01-02T00:00:00Z",
        msg: "second"
      },
      {
        revision: "1",
        author: "b",
        date: "2026-01-01T00:00:00Z",
        msg: "first"
      }
    ];
    const repository: any = {
      onDidRunOperation: operations.event,
      getInfo: async () => ({ url: "file:///repo/trunk/a.txt" }),
      log: async () => entries
    };
    const manager: any = {
      repositories: [],
      getRepository: () => repository,
      onDidOpenRepository: opened.event,
      onDidCloseRepository: closed.event
    };
    const provider = new SvnTimelineProvider(manager, false);
    let proposedEvents = 0;
    let stableEvents = 0;
    provider.onDidChange(() => proposedEvents++);
    provider.onDidChangeTimeline(() => stableEvents++);

    opened.fire(repository);
    operations.fire(Operation.Log);
    assert.deepStrictEqual([proposedEvents, stableEvents], [0, 0]);
    operations.fire(Operation.Commit);
    assert.deepStrictEqual([proposedEvents, stableEvents], [1, 1]);

    const timeline: any = await provider.provideTimeline(
      Uri.parse("file:///repo/a.txt"),
      { limit: 1, triggerKind: 2 } as any,
      { isCancellationRequested: false } as any
    );
    assert.strictEqual(timeline.items.length, 1);
    assert.strictEqual(timeline.cursor, "1");
    assert.deepStrictEqual(timeline.paging, { cursor: "1" });

    operations.fire(Operation.Update);
    assert.deepStrictEqual([proposedEvents, stableEvents], [2, 2]);
    closed.fire(repository);
    assert.deepStrictEqual([proposedEvents, stableEvents], [3, 3]);
    operations.fire(Operation.Commit);
    assert.deepStrictEqual([proposedEvents, stableEvents], [3, 3]);
    provider.dispose();
    opened.fire(repository);
    operations.fire(Operation.Commit);
    assert.deepStrictEqual([proposedEvents, stableEvents], [3, 3]);
  });

  test("真实测试宿主的时间线注册结果与 API 代际一致", async () => {
    await testUtil.activeExtension();
    const state = await commands.executeCommand<any>(
      "svn.timeline.getRegistrationForTest"
    );
    assert.ok(state, "扩展初始化时没有记录时间线注册结果");
    const minor = parseInt(version.split(".")[1], 10);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.mode, minor >= 150 ? "stable" : "proposed");
  });
});
