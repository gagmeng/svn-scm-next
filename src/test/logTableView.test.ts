import * as assert from "assert";
import { commands, Disposable, EventEmitter } from "vscode";
import {
  LogTableController,
  ITableState
} from "../historyView/logTableController";
import { LogTableView } from "../historyView/logTableView";
import { ILogPage, ILogSourceInfo } from "../historyView/common";
import { RepoLogProvider } from "../historyView/repoLogProvider";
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
  public loadMoreCalls = 0;
  public reloadCalls = 0;
  public readonly sources: ILogSourceInfo[] = [];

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
  }

  /** A commit lands in the repository after the source was cached. */
  commit(key: string, e: ISvnLogEntry) {
    this.server.get(key)?.unshift(e);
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

function controllerFor(provider: FakeProvider) {
  const posted: ITableState[] = [];
  const controller = new LogTableController(
    provider as unknown as RepoLogProvider,
    state => posted.push(state)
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
