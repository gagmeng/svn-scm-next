import * as assert from "assert";
import { EventEmitter, Uri } from "vscode";
import { ISvnLogEntry } from "../common/types";
import { ICachedLog } from "../historyView/common";
import { LogTableController } from "../historyView/logTableController";
import { RepoLogProvider } from "../historyView/repoLogProvider";
import { LogPageStorage } from "../historyView/logPageStorage";
import { IRemoteRepository } from "../remoteRepository";

suite("日志请求失败与重试", () => {
  const key = "svn://test/trunk";
  function log(...revisions: string[]): ISvnLogEntry[] {
    return revisions.map(revision => ({
      revision,
      author: "a",
      date: "",
      msg: revision,
      paths: []
    }));
  }
  const offline = new Error("offline");
  function fixture(...responses: Array<Error | ISvnLogEntry[]>) {
    const requests: string[] = [];
    const cached: ICachedLog = {
      entries: [],
      isComplete: false,
      order: 0,
      persisted: { commitFrom: "HEAD" },
      svnTarget: Uri.parse(key),
      repo: {
        async log(from: string) {
          requests.push(from);
          const next = responses.shift();
          if (next instanceof Error) throw next;
          if (!next) throw new Error("unexpected request");
          return next;
        }
      } as unknown as IRemoteRepository
    };
    // 宿主已经注册同名命令，只注入独立缓存和事件，不重复注册全局 UI。
    const changes = new EventEmitter<string | undefined>();
    const added = new EventEmitter<string>();
    const provider: RepoLogProvider = Object.assign(
      Object.create(RepoLogProvider.prototype),
      {
        logCache: new Map([[key, cached]]),
        // 不带目录的存储是空操作：这里只验证请求与重试的节奏，
        // 落盘行为由 logCache.test 单独覆盖。
        storage: new LogPageStorage(undefined),
        // `loadAll` walk 的取消令牌表——构造器被绕过了，手工对齐类字段。
        loadAllControllers: new Map(),
        _onDidChangeTreeData: new EventEmitter(),
        _onDidChangeLogData: changes,
        onDidChangeLogData: changes.event,
        _onDidAddSource: added,
        onDidAddSource: added.event
      }
    );
    return { provider, cached, requests };
  }

  test("首次加载失败展示重试；成功空页结束且不反复请求", async () => {
    const { provider, cached, requests } = fixture(offline, []);
    const table = new LogTableController(provider, () => {});
    await table.handleMessage({ command: "ready" });
    const failed = table.lastStateForTest()!;
    assert.match(failed.error!, /offline/);
    assert.equal(failed.retryAction, "refreshSource");
    assert.equal(cached.isComplete, false);
    // 失败后不再自动重试：没有新状态进来就不会有第二次请求。
    await table.handleMessage({ command: "selectSource", key });
    assert.deepStrictEqual(requests, ["HEAD"]);
    await table.handleMessage({ command: "refreshSource" });
    const done = table.lastStateForTest()!;
    assert.equal(done.error, undefined);
    assert.deepStrictEqual(done.entries, []);
    assert.equal(cached.isComplete, true);
    assert.equal(cached.failure, undefined);
    assert.deepStrictEqual(requests, ["HEAD", "HEAD"]);
    table.dispose();
  });

  test("翻页中断保留原页，重试从最后一条继续", async () => {
    const { provider, cached, requests } = fixture(offline, log("6", "5"));
    cached.entries = log("9", "7");
    const table = new LogTableController(provider, () => {});
    await table.handleMessage({ command: "selectSource", key });
    await table.handleMessage({ command: "loadMore" });
    assert.match(table.lastStateForTest()!.error!, /offline/);
    assert.equal(table.lastStateForTest()!.retryAction, "loadMore");
    assert.equal(cached.isComplete, false);
    assert.equal(cached.loading, false);
    await table.handleMessage({ command: "loadMore" });
    assert.deepStrictEqual(requests, ["6", "6"]);
    assert.deepStrictEqual(cached.entries, log("9", "7", "6", "5"));
    assert.equal(cached.failure, undefined);
    table.dispose();
  });

  test("刷新失败在请求中和结束后均保留旧页，成功才替换", async () => {
    const { provider, cached } = fixture(offline, log("8", "7"));
    const before = log("7");
    cached.entries = before;
    cached.isComplete = true;
    const table = new LogTableController(provider, () => {});
    const ready = table.handleMessage({ command: "ready" });
    assert.strictEqual(provider.getPage(key)?.entries, before);
    await ready;
    const state = table.lastStateForTest()!;
    assert.equal(state.loading, false);
    assert.match(state.error!, /offline/);
    assert.equal(state.retryAction, "refreshSource");
    assert.strictEqual(cached.entries, before);
    assert.ok(cached.isComplete);
    await table.handleMessage({ command: "refreshSource" });
    assert.deepStrictEqual(cached.entries, log("8", "7"));
    assert.equal(table.lastStateForTest()?.error, undefined);
    table.dispose();
  });

  test("全部加载中断保留已完成的批次，两个窗口同步恢复", async () => {
    const { provider, cached, requests } = fixture(
      log("6", "5"),
      offline,
      log("3", "1")
    );
    cached.entries = log("8");
    const tables = [0, 1].map(() => new LogTableController(provider, () => {}));
    for (const table of tables)
      await table.handleMessage({ command: "selectSource", key });
    await assert.rejects(provider.loadAll(key, 2), /offline/);
    for (const table of tables) {
      const state = table.lastStateForTest()!;
      assert.equal(state.retryAction, "loadAll");
      assert.equal(state.loading, false);
      assert.deepStrictEqual(
        state.entries.map(e => e.revision),
        ["8", "6", "5"]
      );
    }
    await tables[0].handleMessage({ command: "loadAll" });
    assert.deepStrictEqual(requests, ["7", "4", "4"]);
    for (const table of tables) {
      assert.equal(table.lastStateForTest()?.error, undefined);
      assert.equal(table.lastStateForTest()?.entries.length, 5);
      table.dispose();
    }
  });
});
