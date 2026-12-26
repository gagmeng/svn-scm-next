import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import { commands, EventEmitter, l10n, Uri } from "vscode";
import { Operation } from "../common/types";
import OperationsImpl from "../operationsImpl";
import { RemoteCheck, Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { CheckoutStatusBar } from "../statusbar/checkoutStatusBar";
import { StatusBarCommands } from "../statusbar/statusBarCommands";
import { SyncStatusBar } from "../statusbar/syncStatusBar";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

/**
 * P0 #4: status bar enhancements.
 *
 * Part 1 drives `CheckoutStatusBar`, `SyncStatusBar` and `StatusBarCommands`
 * with a stub repository so every state/priority branch and the
 * `branch@rNNN` format are pinned without spawning SVN.
 *
 * Part 2 opens a real working copy and checks the state the repository puts
 * behind the items: `currentBranch`/`currentRevision`, the commands pushed to
 * `sourceControl.statusBarCommands`, branch switching (click switches branch,
 * not update) and the `$(sync~spin)` state published while an update runs.
 */

interface IStubRepository {
  repository: Repository;
  operations: OperationsImpl;
  sourceControl: { id: string };
  fireStatus(): void;
  fireOperations(): void;
  setRemote(check: RemoteCheck, count?: number, polling?: boolean): void;
}

function createStubRepository(): IStubRepository {
  const statusChanged = new EventEmitter<void>();
  const operationsChanged = new EventEmitter<void>();
  const remoteChanged = new EventEmitter<void>();
  const operations = new OperationsImpl();
  const sourceControl = { id: "svn" };

  const repository = {
    currentBranch: "",
    currentRevision: "",
    remoteChangedFiles: 0,
    remoteCheck: { kind: "unchecked" } as RemoteCheck,
    remotePollingEnabled: true,
    isIncomplete: false,
    needCleanUp: false,
    operations,
    sourceControl,
    onDidChangeStatus: statusChanged.event,
    onDidChangeOperations: operationsChanged.event,
    onDidChangeRemoteCheck: remoteChanged.event
  };

  return {
    repository: repository as unknown as Repository,
    operations,
    sourceControl,
    fireStatus: () => statusChanged.fire(),
    fireOperations: () => operationsChanged.fire(),
    setRemote(
      check,
      count = repository.remoteChangedFiles,
      polling = repository.remotePollingEnabled
    ) {
      repository.remoteCheck = check;
      repository.remoteChangedFiles = count;
      repository.remotePollingEnabled = polling;
      remoteChanged.fire();
    }
  };
}

suite("P0 status bar commands (stub repository)", () => {
  test("checkout item renders branch@rNNN and switches branches", () => {
    const stub = createStubRepository();
    const bar = new CheckoutStatusBar(stub.repository);
    try {
      // No branch resolved yet: nothing is shown.
      assert.strictEqual(bar.command, undefined);

      stub.repository.currentBranch = "trunk";
      stub.repository.currentRevision = "42";
      const command = bar.command!;
      assert.strictEqual(command.command, "svn.switchBranch");
      assert.strictEqual(command.title, "$(git-branch) trunk@r42");
      assert.strictEqual(
        command.tooltip,
        l10n.t("Switch Branch… (current revision r{0})", "42")
      );
      assert.deepStrictEqual(command.arguments, [stub.sourceControl]);

      // Without a resolved revision only the branch is shown.
      stub.repository.currentRevision = "";
      assert.strictEqual(bar.command!.title, "$(git-branch) trunk");
      assert.strictEqual(bar.command!.tooltip, l10n.t("Switch Branch…"));

      // A full branch path is kept as `branch@rNNN`.
      stub.repository.currentBranch = "branches/feature";
      stub.repository.currentRevision = "7";
      assert.strictEqual(
        bar.command!.title,
        "$(git-branch) branches/feature@r7"
      );
    } finally {
      bar.dispose();
    }
  });

  test("checkout item marks an in-flight switch or new branch", async () => {
    const stub = createStubRepository();
    stub.repository.currentBranch = "trunk";
    stub.repository.currentRevision = "3";
    const bar = new CheckoutStatusBar(stub.repository);
    try {
      let fires = 0;
      const disposable = bar.onDidChange(() => {
        fires++;
      });
      stub.operations.start(Operation.SwitchBranch);
      stub.fireOperations();
      assert.strictEqual(fires, 1);
      assert.strictEqual(
        bar.command!.title,
        `$(git-branch) trunk@r3 ${l10n.t("(Switching)")}`
      );

      stub.operations.end(Operation.SwitchBranch);
      stub.operations.start(Operation.NewBranch);
      stub.fireOperations();
      assert.strictEqual(fires, 2);
      assert.strictEqual(
        bar.command!.title,
        `$(git-branch) trunk@r3 ${l10n.t("(Switching)")}`
      );

      stub.operations.end(Operation.NewBranch);
      stub.fireOperations();
      assert.strictEqual(fires, 3);
      assert.strictEqual(bar.command!.title, "$(git-branch) trunk@r3");
      disposable.dispose();
    } finally {
      bar.dispose();
    }
  });

  test("remote states distinguish disabled, unchecked, clean and stale path counts", () => {
    const stub = createStubRepository();
    const bar = new SyncStatusBar(stub.repository);
    function expectUpdate(summary: string, title = "$(sync)") {
      const command = bar.command;
      assert.strictEqual(command.command, "svn.update");
      assert.strictEqual(command.title, title);
      assert.strictEqual(
        command.tooltip,
        l10n.t("{0} · Click to update this working copy", summary)
      );
      assert.deepStrictEqual(command.arguments, [stub.repository]);
    }
    try {
      expectUpdate(l10n.t("Remote changes not checked yet"));
      stub.setRemote({ kind: "unchecked" }, 0, false);
      expectUpdate(l10n.t("Automatic remote checks disabled"));
      stub.setRemote({ kind: "checking" });
      assert.strictEqual(bar.command.title, "$(sync~spin)");
      assert.strictEqual(bar.command.command, "");
      stub.setRemote({ kind: "failed", message: "offline", hasResult: false });
      expectUpdate(l10n.t("Remote check failed"), "$(warning)");
      stub.setRemote({ kind: "checked" }, 1);
      expectUpdate(
        l10n.t(
          "Automatic checks disabled · Last result: {0}",
          l10n.t("1 remote change path")
        ),
        "$(cloud-download) 1↓"
      );
      stub.setRemote({ kind: "checked" }, 3, true);
      const paths = l10n.t("{0} remote change paths", 3);
      expectUpdate(paths, "$(cloud-download) 3↓");
      stub.setRemote({ kind: "failed", message: "offline", hasResult: true });
      expectUpdate(
        l10n.t("Remote check failed · Last result: {0}", paths),
        "$(warning) 3↓"
      );
      stub.setRemote({ kind: "checked" }, 0);
      expectUpdate(l10n.t("No remote changes"));
    } finally {
      bar.dispose();
    }
  });

  test("sync item prioritises spin, cleanup and incomplete states", () => {
    const stub = createStubRepository();
    const bar = new SyncStatusBar(stub.repository);
    try {
      // Concurrent read-only requests never mask a localized operation name.
      stub.operations.start(Operation.Log);
      stub.fireOperations();
      assert.strictEqual(bar.command.command, "svn.update");
      stub.operations.start(Operation.Commit);
      stub.fireOperations();
      let command = bar.command;
      assert.strictEqual(command.title, `$(sync~spin) ${l10n.t("Running")}`);
      assert.strictEqual(command.tooltip, l10n.t("Committing changes…"));
      assert.strictEqual(command.command, "");
      stub.operations.end(Operation.Log);

      // An update spins with the update tooltip.
      stub.operations.start(Operation.Update);
      stub.fireOperations();
      command = bar.command!;
      assert.strictEqual(command.title, "$(sync~spin)");
      assert.strictEqual(command.tooltip, l10n.t("Updating Revision..."));

      // A branch switch also spins but says so instead of calling it update.
      stub.operations.end(Operation.Update);
      stub.operations.end(Operation.Commit);
      stub.operations.start(Operation.SwitchBranch);
      stub.fireOperations();
      command = bar.command!;
      assert.strictEqual(command.title, "$(sync~spin)");
      assert.strictEqual(command.tooltip, l10n.t("Switching branch…"));

      // StatusRemote outranks regular running operations.
      stub.operations.end(Operation.SwitchBranch);
      stub.operations.start(Operation.StatusRemote);
      stub.fireOperations();
      command = bar.command!;
      assert.strictEqual(command.title, "$(sync~spin)");
      assert.strictEqual(command.tooltip, l10n.t("Checking remote updates..."));

      stub.operations.end(Operation.StatusRemote);
      stub.fireOperations();
      assert.strictEqual(bar.command!.title, "$(sync)");

      // Cleanup needed outranks incomplete and update.
      stub.setRemote({ kind: "checked" }, 2);
      stub.repository.isIncomplete = true;
      stub.repository.needCleanUp = true;
      stub.fireStatus();
      command = bar.command!;
      assert.strictEqual(command.command, "svn.cleanup");
      assert.strictEqual(command.title, `$(alert) ${l10n.t("Need cleanup")}`);
      assert.strictEqual(command.tooltip, l10n.t("Run cleanup command"));

      stub.repository.needCleanUp = false;
      stub.fireStatus();
      command = bar.command!;
      assert.strictEqual(command.command, "svn.finishCheckout");
      assert.strictEqual(
        command.title,
        `$(issue-reopened) ${l10n.t("Incomplete (Need finish checkout)")}`
      );
      assert.strictEqual(command.tooltip, l10n.t("Run update to complete"));

      stub.repository.isIncomplete = false;
      stub.fireStatus();
      assert.strictEqual(bar.command!.command, "svn.update");
      assert.strictEqual(bar.command!.title, "$(cloud-download) 2↓");
    } finally {
      bar.dispose();
    }
  });

  test("combined item keeps checkout first and sync second", () => {
    const stub = createStubRepository();
    const bar = new StatusBarCommands(stub.repository);
    try {
      // Without a branch only the sync item exists.
      let items = bar.commands;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0].command, "svn.update");

      stub.repository.currentBranch = "trunk";
      stub.repository.currentRevision = "10";
      stub.fireStatus();
      items = bar.commands;
      assert.strictEqual(items.length, 2);
      assert.strictEqual(items[0].command, "svn.switchBranch");
      assert.strictEqual(items[0].title, "$(git-branch) trunk@r10");
      assert.strictEqual(items[1].command, "svn.update");
      assert.strictEqual(items[1].title, "$(sync)");
    } finally {
      bar.dispose();
    }
  });

  test("combined item fires onDidChange for status and operation events", () => {
    const stub = createStubRepository();
    const bar = new StatusBarCommands(stub.repository);
    try {
      let fires = 0;
      const disposable = bar.onDidChange(() => {
        fires++;
      });
      stub.fireStatus();
      stub.operations.start(Operation.Update);
      stub.fireOperations();
      stub.operations.end(Operation.Update);
      stub.fireOperations();
      // Both items listen for operations and local status. Only sync needs
      // remote-check events, including failures with no local status event.
      assert.strictEqual(fires, 6);
      stub.setRemote({ kind: "failed", message: "offline", hasResult: false });
      assert.strictEqual(fires, 7);
      assert.strictEqual(bar.commands[0].title, "$(warning)");
      disposable.dispose();
      stub.setRemote({ kind: "checked" });
      assert.strictEqual(fires, 7);
    } finally {
      bar.dispose();
    }
  });
});

suite("P0 status bar against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let runSvn: (...args: string[]) => string;
  let youngest: () => string;

  suiteSetup(async function () {
    this.timeout(90000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const cwd = checkoutDir.fsPath;
    runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();

    fs.writeFileSync(path.join(cwd, "status.txt"), "one\n");
    runSvn("add", "status.txt");
    runSvn("commit", "-m", "add status file");
    // Bring the working-copy root itself up to the committed revision: a
    // `svn commit` only moves the committed file to r2, the root directory
    // still reports r1 until an update.
    runSvn("update");

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(cwd);
    repository = sourceControlManager.getRepository(checkoutDir)!;
    assert.ok(repository, "repository was not opened");
  });

  suiteTeardown(() => {
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  async function waitFor(
    label: string,
    predicate: () => boolean,
    ms = 15000
  ): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) {
        return;
      }
      await timeout(100);
    }
    assert.fail(`timed out waiting for ${label}`);
  }

  test("repository resolves currentBranch and currentRevision for branch@rNNN", async function () {
    this.timeout(30000);
    await repository.updateModelState();

    assert.strictEqual(repository.currentBranch, "trunk");
    assert.strictEqual(repository.currentRevision, youngest());

    const items = repository.statusBar.commands;
    const checkout = items.find(c => c.command === "svn.switchBranch");
    const sync = items.find(c => c.command === "svn.update");
    assert.ok(checkout, "checkout status item is missing");
    assert.ok(sync, "sync status item is missing");
    assert.strictEqual(checkout.title, `$(git-branch) trunk@r${youngest()}`);
    assert.strictEqual(
      checkout.tooltip,
      l10n.t("Switch Branch… (current revision r{0})", youngest())
    );
    assert.deepStrictEqual(checkout.arguments, [repository.sourceControl]);
    assert.deepStrictEqual(sync.arguments, [repository]);
  });

  test("update publishes a spinning sync item while it runs and refreshes the revision", async function () {
    this.timeout(60000);
    // A peer checkout commits a new revision, then we update and watch the
    // commands the SCM receives during and after the operation.
    const peerUri = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const peer = peerUri.fsPath;
    fs.writeFileSync(path.join(peer, "status.txt"), "two\n");
    execFileSync("svn", ["commit", "-m", "peer change"], {
      cwd: peer,
      encoding: "utf8"
    });
    const newRevision = youngest();

    const seenDuring: Array<{ title: string; tooltip?: string }> = [];
    const onRun = repository.onRunOperation(operation => {
      if (operation === Operation.Update) {
        const sync = repository.statusBar.commands.find(
          c => c.arguments?.[0] === repository
        );
        if (sync) {
          seenDuring.push({ title: sync.title, tooltip: sync.tooltip });
        }
      }
    });

    try {
      await commands.executeCommand("svn.update", repository);
    } finally {
      onRun.dispose();
    }

    assert.deepStrictEqual(seenDuring, [
      { title: "$(sync~spin)", tooltip: l10n.t("Updating Revision...") }
    ]);

    await waitFor(
      "currentRevision to match the peer commit",
      () => repository.currentRevision === newRevision
    );
    assert.strictEqual(repository.currentRevision, newRevision);
    const updated = repository.statusBar.commands.find(
      c => c.command === "svn.switchBranch"
    )!;
    assert.strictEqual(updated.title, `$(git-branch) trunk@r${newRevision}`);
  });

  test("switching branches updates the branch title while still opening svn.switchBranch", async function () {
    this.timeout(60000);
    const branchRevision = youngest();
    execFileSync(
      "svn",
      [
        "copy",
        testUtil.getSvnUrl(repoUri) + "/trunk",
        testUtil.getSvnUrl(repoUri) + "/branches/feature",
        "-m",
        "create feature branch"
      ],
      { encoding: "utf8" }
    );

    const seenDuring: string[] = [];
    const onRun = repository.onRunOperation(operation => {
      if (operation === Operation.SwitchBranch) {
        seenDuring.push(repository.statusBar.commands[1].tooltip ?? "");
      }
    });
    let sawSwitchTitle = false;
    const onStatus = repository.onDidChangeOperations(() => {
      if (repository.currentBranch) {
        const checkout = repository.statusBar.commands[0];
        if (
          checkout.command === "svn.switchBranch" &&
          checkout.title.includes(l10n.t("(Switching)"))
        ) {
          sawSwitchTitle = true;
        }
      }
    });

    try {
      await repository.switchBranch("branches/feature");
    } finally {
      onRun.dispose();
      onStatus.dispose();
    }

    // The click on the branch item switches branches; the adjacent sync item
    // announced the switch rather than an update while it ran.
    assert.ok(sawSwitchTitle, "status bar never showed (Switching)");
    assert.ok(
      seenDuring.length > 0 && seenDuring.includes(l10n.t("Switching branch…")),
      `switch status tooltip missing: ${JSON.stringify(seenDuring)}`
    );
    await waitFor(
      "currentBranch to become branches/feature",
      () => repository.currentBranch === "branches/feature"
    );
    const checkout = repository.statusBar.commands[0];
    assert.strictEqual(checkout.command, "svn.switchBranch");
    assert.strictEqual(
      checkout.title,
      `$(git-branch) branches/feature@r${repository.currentRevision}`
    );
    assert.notStrictEqual(
      repository.currentRevision,
      "",
      "the switched revision is shown next to the branch"
    );
    assert.ok(
      Number(repository.currentRevision) >= Number(branchRevision),
      "the branch title shows the revision at switch time"
    );

    // Switch back so the working copy is restored for later checks.
    await repository.switchBranch("trunk");
    await waitFor(
      "currentBranch to become trunk again",
      () => repository.currentBranch === "trunk"
    );
  });

  test("sourceControl.statusBarCommands receives the branch and sync items", async function () {
    this.timeout(30000);
    await repository.updateModelState();
    await waitFor(
      "sourceControl.statusBarCommands to list both items",
      () => (repository.sourceControl.statusBarCommands?.length ?? 0) === 2
    );
    const items = repository.sourceControl.statusBarCommands!;
    assert.strictEqual(items[0].command, "svn.switchBranch");
    assert.match(items[0].title, /^\$\(git-branch\) trunk@r\d+$/);
    assert.strictEqual(items[1].command, "svn.update");
  });
});
