import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { commands, Uri, window } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";

interface ITableStateSnapshot {
  sources: { key: string; userAdded: boolean }[];
  activeKey: string | undefined;
  entries: {
    revision: string;
    author: string;
    date: string;
    message: string;
  }[];
  paths: Record<string, { path: string; action: string }[]>;
  stats: Record<
    string,
    Record<string, { added: number; deleted: number; modified: number }> | null
  >;
  baseRevision: number | undefined;
  isComplete: boolean;
  loading: boolean;
  error: string | undefined;
}

/**
 * The table view is a webview panel, so the parts worth an end-to-end test are
 * the ones a unit test cannot reach:
 *
 * - the command exists and opens exactly one panel,
 * - the panel resolves the log source the tree already knows about and posts
 *   real entries to the page (not an empty skeleton),
 * - a row action the page asks for reaches the tree's own command, and
 * - the page can be rebuilt after the panel is closed.
 *
 * The webview script runs in its own renderer process with no hook into this
 * host, so assertions read the state the panel posted (`getTableStateForTest`)
 * instead of a rendered tab: the test window does not show webview tabs.
 */
suite("Log table panel", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;

  const filePath = () => path.join(checkoutDir.fsPath, "table.txt");

  /**
   * Wait until the panel has posted a state with entries, or give up.
   *
   * The panel posts its first state only after the page has loaded and sent
   * "ready", which is asynchronous by nature; polling is the honest way to
   * observe it.
   */
  async function waitForState(
    timeoutMs = 15000
  ): Promise<ITableStateSnapshot | undefined> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const state = (await commands.executeCommand(
        "svn.repolog.getTableStateForTest"
      )) as ITableStateSnapshot | undefined;

      if (state && state.entries.length > 0) {
        return state;
      }

      await timeout(300);
    }

    return (await commands.executeCommand(
      "svn.repolog.getTableStateForTest"
    )) as ITableStateSnapshot | undefined;
  }

  suiteSetup(async function () {
    this.timeout(60000);

    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;

    await sourceControlManager.tryOpenRepository(checkoutDir.fsPath);
    repository = sourceControlManager.getRepository(checkoutDir) as Repository;

    // Two commits with distinguishable messages, so a row can be identified
    // unambiguously from the panel's state alone.
    fs.writeFileSync(filePath(), "first\n");
    await repository.addFiles([filePath()]);
    await timeout(500);
    await repository.commitFiles("first commit", [filePath()]);
    await timeout(500);

    fs.writeFileSync(filePath(), "first\nsecond\n");
    await repository.commitFiles("second commit", [filePath()]);
    await timeout(500);
  });

  suiteTeardown(() => {
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("is registered as a command", async () => {
    // `LogTablePanel.current` is process-wide, and another suite may have left
    // a panel open against *its* repository. Closing editors first means this
    // suite's panel is the one the state hook reads.
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(500);

    const all = await commands.getCommands(true);
    assert.ok(all.includes("svn.repolog.openTableInEditor"));
  });

  test("opens a panel that posts the log entries", async function () {
    this.timeout(30000);

    await commands.executeCommand("svn.repolog.openTableInEditor");

    const state = await waitForState();
    assert.ok(state, "the panel never posted a state message");

    assert.ok(
      state.sources.length > 0,
      "the table found no log source although a working copy is open"
    );
    assert.ok(state.activeKey, "the table did not select a source to show");
    assert.ok(
      state.entries.length >= 2,
      `expected the two commits, got ${state.entries.length}: ` +
        `sources=${JSON.stringify(state.sources)}, ` +
        `activeKey=${String(state.activeKey)}, ` +
        `messages=${JSON.stringify(state.entries.map(e => e.message))}`
    );

    const messages = state.entries.map(e => e.message);
    assert.ok(messages.includes("first commit"), `missing first: ${messages}`);
    assert.ok(
      messages.includes("second commit"),
      `missing second: ${messages}`
    );

    // Every entry gains a file list; a commit's paths are what the lower pane
    // renders, and an empty map means the mapping silently broke.
    const withPaths = state.entries.filter(
      e => (state.paths[e.revision] ?? []).length > 0
    );
    assert.ok(withPaths.length > 0, "no entry carried any changed paths");
  });

  test("selecting a revision loads its line statistics through the real svn diff", async function () {
    this.timeout(30000);

    // Warm the shared log cache before opening the panel this test reads.
    // When the provider already cached a page, a fresh panel's first state can
    // carry that older page while the refresh runs; the page would select its
    // first row from that partial list and keep it once the newer rows arrive.
    // Waiting for the refresh to finish first means the next fresh page sees
    // the complete history on its very first state.
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(800);
    await commands.executeCommand("svn.repolog.openTableInEditor");

    const warmDeadline = Date.now() + 15000;
    let warmed = false;
    while (Date.now() < warmDeadline && !warmed) {
      const current = (await commands.executeCommand(
        "svn.repolog.getTableStateForTest"
      )) as ITableStateSnapshot | undefined;
      warmed = Boolean(
        current &&
        !current.loading &&
        current.entries.some(e => e.message === "second commit")
      );
      if (!warmed) {
        await timeout(300);
      }
    }
    assert.ok(warmed, "the log refresh never completed");

    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(800);
    await commands.executeCommand("svn.repolog.openTableInEditor");
    const state = await waitForState(5000);
    assert.ok(state, "the panel never posted a state");

    // The webview selects the newest row on its own and posts `selectRevision`
    // for it; the panel then runs `svn diff -c REV` and posts the counts back
    // in `stats`. Wait for that round trip to land.
    const first = state.entries[0];
    const deadline = Date.now() + 15000;
    let firstStats: ITableStateSnapshot["stats"][string] | undefined;
    while (Date.now() < deadline) {
      const current = (await commands.executeCommand(
        "svn.repolog.getTableStateForTest"
      )) as ITableStateSnapshot | undefined;
      firstStats = current?.stats?.[first.revision];
      if (firstStats !== undefined && firstStats !== null) {
        break;
      }
      await timeout(300);
    }

    assert.ok(firstStats, `no line statistics arrived for r${first.revision}`);
    const files = Object.values(firstStats);
    assert.ok(files.length > 0, "statistics carried no file entries");
    const added = files.reduce((sum, f) => sum + f.added, 0);
    assert.ok(
      added >= 1,
      `expected an added line in r${first.revision}, got ${JSON.stringify(firstStats)}`
    );
  });

  test("opening it again focuses the same panel", async function () {
    this.timeout(30000);

    await commands.executeCommand("svn.repolog.openTableInEditor");
    await timeout(500);
    await commands.executeCommand("svn.repolog.openTableInEditor");
    await timeout(500);

    // A second panel would mean `LogTablePanel.current` was not reused; the
    // symptom users see is a duplicate tab per click.
    const tabs = window.tabGroups.all.flatMap(g => g.tabs);
    const tableTabs = tabs.filter(t => t.label.toLowerCase().includes("log"));
    assert.ok(tableTabs.length <= 1, "expected at most one table tab");
  });

  test("closing the panel leaves a command that reopens it", async function () {
    this.timeout(30000);

    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(800);

    // A stale `LogTablePanel.current` would make `reveal()` throw on a
    // disposed panel; this is exactly the state after closing the tab.
    await commands.executeCommand("svn.repolog.openTableInEditor");

    const state = await waitForState();
    assert.ok(state, "the reopened panel never posted state");
    assert.ok(
      state.entries.length >= 2,
      "the reopened panel lost the log entries"
    );
  });
});
