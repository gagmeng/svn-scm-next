import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  commands,
  ConfigurationTarget,
  l10n,
  SaveDialogOptions,
  TabInputTextDiff,
  Uri,
  window,
  workspace
} from "vscode";
import { configuration } from "../helpers/configuration";
import { HookError } from "../helpers/hooks";
import * as commitMessages from "../messages";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

/**
 * P0 #1: Explorer context menu actions driven end to end against a real
 * working copy.
 *
 * `p0Explorer.test.ts` pins the argument contract, target resolution and the
 * manifest contributions. This suite invokes the registered commands exactly
 * as the Explorer context menu does — `(clickedUri, selectedUris)` — for files
 * and folders, and verifies the working copy, the commit message webview, the
 * BASE diff / patch preview editors and the saved patch files.
 */

function allTabs() {
  return window.tabGroups.all.flatMap(group => group.tabs);
}

function diffTabs() {
  return allTabs().filter(tab => tab.input instanceof TabInputTextDiff);
}

function hasCommitWebview(): boolean {
  return allTabs().some(tab => {
    const viewType = (tab.input as { viewType?: string } | undefined)?.viewType;
    // The workbench prefixes webview panel view types with
    // `mainThreadWebview-`; the extension creates `svnCommitMessage`.
    return (
      viewType === "svnCommitMessage" ||
      viewType === "mainThreadWebview-svnCommitMessage"
    );
  });
}

interface IWarningCall {
  message: string;
  options?: unknown;
  items: unknown[];
}

suite("P0 explorer commands against a working copy", () => {
  let repoUri: Uri;
  let peerUri: Uri;
  let checkoutDir: Uri;
  let cwd: string;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let runSvn: (...args: string[]) => string;
  let youngest: () => string;
  let revisionOf: (rel: string) => string;
  let peerRevision: string;
  let originalDeletedAction: string | undefined;

  const originalWarn = window.showWarningMessage;
  const originalInfo = window.showInformationMessage;
  const originalError = window.showErrorMessage;
  const originalShowSaveDialog = window.showSaveDialog;

  let warnings: IWarningCall[] = [];
  let infos: unknown[] = [];
  let errors: unknown[] = [];
  let warningResponder: (call: IWarningCall) => unknown = () => undefined;

  let saveDialogCalls: SaveDialogOptions[] = [];
  let saveDialogUri: Uri | undefined;

  function stubMessages(): void {
    warnings = [];
    infos = [];
    errors = [];
    warningResponder = () => undefined;
    window.showWarningMessage = ((
      message: any,
      optionsOrItem?: any,
      ...rest: any[]
    ) => {
      const isOptions =
        typeof optionsOrItem === "object" &&
        optionsOrItem !== null &&
        !Array.isArray(optionsOrItem);
      const call: IWarningCall = {
        message,
        options: isOptions ? optionsOrItem : undefined,
        items: isOptions
          ? rest
          : optionsOrItem !== undefined
            ? [optionsOrItem, ...rest]
            : rest
      };
      warnings.push(call);
      return Promise.resolve(warningResponder(call));
    }) as any;
    window.showInformationMessage = ((message: any) => {
      infos.push(message);
      return Promise.resolve(undefined);
    }) as any;
    window.showErrorMessage = ((message: any) => {
      errors.push(message);
      return Promise.resolve(undefined);
    }) as any;
  }

  function restoreMessages(): void {
    window.showWarningMessage = originalWarn;
    window.showInformationMessage = originalInfo;
    window.showErrorMessage = originalError;
  }

  function stubSaveDialog(uri?: Uri): void {
    saveDialogCalls = [];
    saveDialogUri = uri;
    window.showSaveDialog = (async (options?: SaveDialogOptions) => {
      saveDialogCalls.push(options!);
      return saveDialogUri;
    }) as typeof window.showSaveDialog;
  }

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
    assert.fail(
      `timed out waiting for ${label}; tabs=${JSON.stringify(
        allTabs().map(tab => tab.label)
      )} active=${window.activeTextEditor?.document.uri.toString()} infos=${JSON.stringify(
        infos
      )} warnings=${JSON.stringify(warnings)} errors=${JSON.stringify(errors)}`
    );
  }

  async function closeEditors(): Promise<void> {
    const active = window.activeTextEditor;
    // Discard the unsaved contents of a patch preview first: closing a dirty
    // untitled editor would pop a save prompt that blocks the test host.
    if (
      active &&
      active.document.uri.scheme === "untitled" &&
      active.document.isDirty
    ) {
      await commands.executeCommand("workbench.action.files.revert");
      await timeout(200);
    }
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(300);
  }

  function uriOf(rel: string): Uri {
    return Uri.file(path.join(cwd, rel));
  }

  async function waitForSetting(
    key: string,
    expected: unknown,
    defaultValue: unknown
  ): Promise<void> {
    await waitFor(
      `svn.${key} to become ${String(expected)}`,
      () => configuration.get(key, defaultValue) === expected,
      5000
    );
  }

  async function commitViaPanel(
    commandName: string,
    args: unknown[],
    message: string
  ): Promise<void> {
    const pending = commands.executeCommand(commandName, ...args);
    await waitFor("commit message webview", () => hasCommitWebview());
    await commands.executeCommand("svn.forceCommitMessageTest", message);
    await pending;
  }

  function activeUntitledText(): string | undefined {
    const editor = window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "untitled") {
      return undefined;
    }
    return editor.document.getText();
  }

  async function waitForPatchPreview(
    label: string,
    includes: string
  ): Promise<string> {
    await waitFor(label, () => (activeUntitledText() ?? "").includes(includes));
    const editor = window.activeTextEditor!;
    assert.strictEqual(editor.document.uri.scheme, "untitled");
    assert.strictEqual(
      editor.document.uri.path,
      Uri.file(path.join(repository.root, ".svn", "tmp", "svn.patch")).path,
      "patch preview uses the working copy's .svn/tmp/svn.patch untitled document"
    );
    return editor.document.getText();
  }

  suiteSetup(async function () {
    this.timeout(120000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    cwd = checkoutDir.fsPath;
    runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();
    revisionOf = (rel: string) =>
      runSvn("info", "--show-item", "revision", rel).trim();

    const write = (rel: string, content: string) => {
      const full = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };

    // Base layout committed at the first fixture revision.
    write("update-a.txt", "update a 1\n");
    write("update-b.txt", "update b 1\n");
    write("update-dir/ua.txt", "ua 1\n");
    write("update-dir/ub.txt", "ub 1\n");
    write("commit-file.txt", "commit line 1\n");
    write("commit-folder/a.txt", "cf a 1\n");
    write("commit-folder/b.txt", "cf b 1\n");
    write("commit-deleted.txt", "deleted 1\n");
    write("commit-old.txt", "old 1\n");
    write("commit-empty.txt", "empty 1\n");
    write("commit-resource.txt", "resource 1\n");
    write("commit-cancel.txt", "cancel 1\n");
    write("diff/mod.txt", "line one\nline two\nline three\n");
    write("diff/mod2.txt", "mod2 1\n");
    write("diff/folder/a.txt", "a 1\n");
    write("diff/folder/b.txt", "b 1\n");
    write("diff/deleted.txt", "deleted content\n");
    write("diff/missing.txt", "missing content\n");
    write("diff-folder/present.txt", "present 1\n");
    write("diff-folder/gone.txt", "gone content\n");
    write("diff-old.txt", "old content\n");
    write("diff-clean.txt", "clean\n");
    runSvn("propset", "svn:ignore", "diff-ignored.txt", ".");
    runSvn(
      "add",
      "update-a.txt",
      "update-b.txt",
      "update-dir",
      "commit-file.txt",
      "commit-folder",
      "commit-deleted.txt",
      "commit-old.txt",
      "commit-empty.txt",
      "commit-resource.txt",
      "commit-cancel.txt",
      "diff",
      "diff-folder",
      "diff-old.txt",
      "diff-clean.txt"
    );
    runSvn("commit", "-m", "initial fixture");

    // A peer checkout advances the repository so targeted updates have
    // something to pull for the update-* fixtures only.
    peerUri = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const peer = peerUri.fsPath;
    const writePeer = (rel: string, content: string) =>
      fs.writeFileSync(path.join(peer, rel), content);
    writePeer("update-a.txt", "update a 2\n");
    writePeer("update-b.txt", "update b 2\n");
    writePeer(path.join("update-dir", "ua.txt"), "ua 2\n");
    writePeer(path.join("update-dir", "ub.txt"), "ub 2\n");
    execFileSync("svn", ["commit", "-m", "peer changes"], {
      cwd: peer,
      encoding: "utf8"
    });
    peerRevision = youngest();

    // Local working-copy changes in the main checkout. They never overlap
    // the update-* files the peer changed, so the targeted update tests below
    // can run while these remain untouched.
    write("commit-file.txt", "commit line 2\n");
    write("commit-folder/a.txt", "cf a 2\n");
    write("commit-folder/b.txt", "cf b 2\n");
    write("commit-added.txt", "added 1\n");
    runSvn("add", "commit-added.txt");
    runSvn("delete", "commit-deleted.txt");
    runSvn("move", "commit-old.txt", "commit-renamed.txt");
    write("commit-empty.txt", "empty 2\n");
    write("commit-resource.txt", "resource 2\n");
    write("commit-cancel.txt", "cancel 2\n");
    write("commit-unversioned.txt", "unversioned commit\n");
    write("commit-unvdir/child.txt", "unv child\n");

    write("diff/mod.txt", "line one\nline two changed\nline three\n");
    write("diff/mod2.txt", "mod2 2\n");
    write("diff/folder/a.txt", "a 2\n");
    write("diff/folder/b.txt", "b 2\n");
    write("diff/added.txt", "added line\n");
    runSvn("add", "diff/added.txt");
    runSvn("delete", "diff/deleted.txt");
    fs.unlinkSync(path.join(cwd, "diff", "missing.txt"));
    runSvn("move", "diff-old.txt", "diff-renamed.txt");
    write("diff-renamed.txt", "renamed content\n");
    write("diff-folder/present.txt", "present 2\n");
    fs.unlinkSync(path.join(cwd, "diff-folder", "gone.txt"));
    write("diff-unversioned.txt", "unversioned\n");
    write("diff-ignored.txt", "ignored\n");

    // Several fixtures are deleted from disk while the repository is open.
    // The default `prompt` setting would asynchronously show the
    // "removed from disk ... remove from SVN?" information message one second
    // later and pollute a later test's recorded notifications, so silence it
    // for this suite.
    originalDeletedAction = workspace
      .getConfiguration("svn")
      .inspect<string>("delete.actionForDeletedFiles")?.globalValue;
    await workspace
      .getConfiguration("svn")
      .update(
        "delete.actionForDeletedFiles",
        "none",
        ConfigurationTarget.Global
      );
    await waitFor(
      "svn.delete.actionForDeletedFiles to become none",
      () =>
        configuration.get<string>("delete.actionForDeletedFiles", "prompt") ===
        "none",
      5000
    );

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(cwd);
    repository = sourceControlManager.getRepository(checkoutDir)!;
    assert.ok(repository, "repository was not opened");
    await repository.updateModelState();
  });

  suiteTeardown(async () => {
    restoreMessages();
    window.showSaveDialog = originalShowSaveDialog;
    await workspace
      .getConfiguration("svn")
      .update(
        "delete.actionForDeletedFiles",
        originalDeletedAction,
        ConfigurationTarget.Global
      );
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(300);
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  setup(() => {
    restoreMessages();
    stubMessages();
    stubSaveDialog(undefined);
  });

  teardown(async () => {
    restoreMessages();
    window.showSaveDialog = originalShowSaveDialog;
    await closeEditors();
  });

  // Update tests run first: the main checkout is still at the fixture base
  // revision and only `update-a/update-b/update-dir` have incoming changes.

  test("svn.updateExplorer updates only the clicked file", async function () {
    this.timeout(60000);
    const target = uriOf("update-a.txt");
    await commands.executeCommand("svn.updateExplorer", target, [target]);

    assert.strictEqual(revisionOf("update-a.txt"), peerRevision);
    assert.strictEqual(revisionOf("update-b.txt"), "2");
    assert.strictEqual(revisionOf("update-dir/ua.txt"), "2");
    assert.strictEqual(revisionOf("update-dir/ub.txt"), "2");
    assert.deepStrictEqual(infos, [`Updated to revision ${peerRevision}.`]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(warnings, []);
  });

  test("svn.updateExplorer on a folder updates its tree and collapses a selected child", async function () {
    this.timeout(60000);
    const folder = uriOf("update-dir");
    const child = uriOf("update-dir/ua.txt");
    await commands.executeCommand("svn.updateExplorer", folder, [
      folder,
      child
    ]);

    assert.strictEqual(revisionOf("update-dir/ua.txt"), peerRevision);
    assert.strictEqual(revisionOf("update-dir/ub.txt"), peerRevision);
    assert.strictEqual(revisionOf("update-b.txt"), "2");
    assert.deepStrictEqual(infos, [`Updated to revision ${peerRevision}.`]);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.update accepts Explorer Uri arguments through the shared entry point", async function () {
    this.timeout(60000);
    const target = uriOf("update-b.txt");
    await commands.executeCommand("svn.update", target, [target]);

    assert.strictEqual(revisionOf("update-b.txt"), peerRevision);
    assert.deepStrictEqual(infos, [`Updated to revision ${peerRevision}.`]);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.updateExplorer warns for unversioned targets and stays silent for ignored ones", async function () {
    this.timeout(60000);
    const unversioned = uriOf("diff-unversioned.txt");
    await commands.executeCommand("svn.updateExplorer", unversioned, [
      unversioned
    ]);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [l10n.t("{0} is not under version control", "diff-unversioned.txt")]
    );
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);

    stubMessages();
    const ignored = uriOf("diff-ignored.txt");
    await commands.executeCommand("svn.updateExplorer", ignored, [ignored]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.updateExplorer reports At revision for a clean target and hides the message when disabled", async function () {
    this.timeout(90000);
    // Bring the whole checkout to the peer revision first (the local changes
    // touch other files, so the update merges/leaves them as they are).
    runSvn("update");
    assert.strictEqual(revisionOf("diff-clean.txt"), peerRevision);
    // A working-copy update restores missing files from BASE, so delete the
    // diff-* missing fixtures again to keep them "missing" for the Diff with
    // BASE / Create Patch tests below.
    fs.unlinkSync(path.join(cwd, "diff", "missing.txt"));
    fs.unlinkSync(path.join(cwd, "diff-folder", "gone.txt"));

    const clean = uriOf("diff-clean.txt");
    await commands.executeCommand("svn.updateExplorer", clean, [clean]);
    assert.deepStrictEqual(infos, [`At revision ${peerRevision}.`]);
    assert.deepStrictEqual(errors, []);

    const key = "showUpdateMessage";
    const original = workspace
      .getConfiguration("svn")
      .inspect<boolean>(key)?.globalValue;
    infos = [];
    try {
      await workspace
        .getConfiguration("svn")
        .update(key, false, ConfigurationTarget.Global);
      await waitForSetting(key, false, true);
      await commands.executeCommand("svn.updateExplorer", clean, [clean]);
      assert.deepStrictEqual(
        infos,
        [],
        "svn.showUpdateMessage=false suppresses the update notification"
      );
    } finally {
      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      await waitForSetting(key, true, true);
    }
  });

  test("svn.commitExplorer on a folder commits every changed file below it", async function () {
    this.timeout(60000);
    this.retries(0);
    const folder = uriOf("commit-folder");
    const before = Number(youngest());
    await commitViaPanel(
      "svn.commitExplorer",
      [folder, [folder]],
      "folder commit message"
    );
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    const log = runSvn("log", "-v", "-r", "HEAD");
    assert.match(log, /folder commit message/);
    assert.match(log, /M \/trunk\/commit-folder\/a\.txt/);
    assert.match(log, /M \/trunk\/commit-folder\/b\.txt/);
    assert.doesNotMatch(log, /commit-file\.txt/);
    assert.deepStrictEqual(infos, [
      l10n.t("{0} paths committed: revision {1}.", 2, String(head))
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(repository.inputBox.value, "");
    await waitFor("commit webview closed", () => !hasCommitWebview());
    assert.strictEqual(runSvn("status", "commit-folder").trim(), "");
  });

  test("svn.commitExplorer on a file commits only that file", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-file.txt");
    const before = Number(youngest());
    repository.inputBox.value = "留给其他暂存文件的原稿";
    try {
      await commitViaPanel(
        "svn.commitExplorer",
        [target, [target]],
        "single file commit"
      );
      assert.strictEqual(repository.inputBox.value, "留给其他暂存文件的原稿");
    } finally {
      repository.inputBox.value = "";
    }
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    const log = runSvn("log", "-v", "-r", "HEAD");
    assert.match(log, /single file commit/);
    assert.match(log, /M \/trunk\/commit-file\.txt/);
    assert.doesNotMatch(log, /commit-folder|diff\//);
    assert.strictEqual(runSvn("status", "commit-file.txt").trim(), "");
    // Unrelated local modifications are left untouched.
    assert.match(runSvn("status", "diff"), /^M/m);
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(head))
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.commitExplorer reports a pre-commit hook failure and keeps the message", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-resource.txt");
    const before = youngest();
    const original = repository.commitFiles;
    repository.commitFiles = async () => {
      throw new HookError("pre-commit", 1, "lint failed");
    };
    try {
      await commitViaPanel(
        "svn.commitExplorer",
        [target, [target]],
        "hook message"
      );
    } finally {
      repository.commitFiles = original;
      repository.inputBox.value = "";
    }
    assert.strictEqual(youngest(), before);
    assert.deepStrictEqual(errors, [
      l10n.t("Pre-commit check failed ({0}): {1}", "pre-commit", "lint failed")
    ]);
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(repository.inputBox.value, "");
    assert.match(runSvn("status", "commit-resource.txt"), /^M/m);
  });

  test("svn.commit accepts Explorer Uri arguments through the shared entry point", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-resource.txt");
    const before = Number(youngest());
    await commitViaPanel(
      "svn.commit",
      [target, [target]],
      "shared entry commit"
    );
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    const log = runSvn("log", "-v", "-r", "HEAD");
    assert.match(log, /shared entry commit/);
    assert.match(log, /M \/trunk\/commit-resource\.txt/);
    assert.strictEqual(runSvn("status", "commit-resource.txt").trim(), "");
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(head))
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.commitExplorer warns for unversioned targets without opening the dialog", async function () {
    this.timeout(60000);
    this.retries(0);
    const before = youngest();
    const file = uriOf("commit-unversioned.txt");
    await commands.executeCommand("svn.commitExplorer", file, [file]);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [l10n.t("{0} is not under version control", "commit-unversioned.txt")]
    );
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(youngest(), before);
    assert.ok(!hasCommitWebview());

    stubMessages();
    const folder = uriOf("commit-unvdir");
    await commands.executeCommand("svn.commitExplorer", folder, [folder]);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [l10n.t("{0} is not under version control", "commit-unvdir")]
    );
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(youngest(), before);
    assert.ok(!hasCommitWebview());
  });

  test("svn.commitExplorer on a clean file reports there are no changes to commit", async function () {
    this.timeout(60000);
    this.retries(0);
    const before = youngest();
    const target = uriOf("diff-clean.txt");
    await commands.executeCommand("svn.commitExplorer", target, [target]);
    assert.deepStrictEqual(infos, [l10n.t("There are no changes to commit.")]);
    assert.deepStrictEqual(warnings, []);
    assert.strictEqual(youngest(), before);
    assert.ok(!hasCommitWebview());
  });

  test("commit without a message asks for confirmation and respects cancel", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-empty.txt");
    const before = youngest();
    const pending = commands.executeCommand("svn.commitExplorer", target, [
      target
    ]);
    await waitFor("commit message webview", () => hasCommitWebview());
    await commands.executeCommand("svn.forceCommitMessageTest", "");
    await pending;

    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(
      warnings[0].message,
      l10n.t("Commit without a message?")
    );
    assert.strictEqual(
      (warnings[0].options as { modal?: boolean }).modal,
      true
    );
    assert.deepStrictEqual(warnings[0].items, [l10n.t("Commit anyway")]);
    assert.strictEqual(youngest(), before);
    assert.match(runSvn("status", "commit-empty.txt"), /^M/m);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
  });

  test("Commit anyway commits with an empty message", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-empty.txt");
    const before = Number(youngest());
    warningResponder = call =>
      call.message === l10n.t("Commit without a message?")
        ? l10n.t("Commit anyway")
        : undefined;
    await commitViaPanel("svn.commitExplorer", [target, [target]], "");
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(
      warnings[0].message,
      l10n.t("Commit without a message?")
    );
    const log = runSvn("log", "--xml", "-v", "-r", "HEAD");
    assert.match(log, /\/trunk\/commit-empty\.txt/);
    assert.match(log, /<msg><\/msg>|<msg\/>/);
    assert.strictEqual(runSvn("status", "commit-empty.txt").trim(), "");
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(head))
    ]);
    assert.deepStrictEqual(errors, []);
  });

  test("closing the commit dialog cancels the commit", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-cancel.txt");
    const before = youngest();
    const pending = commands.executeCommand("svn.commitExplorer", target, [
      target
    ]);
    await waitFor("commit message webview", () => hasCommitWebview());
    commitMessages.dispose();
    await pending;
    await waitFor("commit webview closed", () => !hasCommitWebview());

    assert.strictEqual(youngest(), before);
    assert.match(runSvn("status", "commit-cancel.txt"), /^M/m);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.commitExplorer commits deleted and added files", async function () {
    this.timeout(60000);
    this.retries(0);
    const beforeDelete = Number(youngest());
    const deleted = uriOf("commit-deleted.txt");
    await commitViaPanel(
      "svn.commitExplorer",
      [deleted, [deleted]],
      "delete commit"
    );
    const afterDelete = youngest();
    assert.strictEqual(Number(afterDelete), beforeDelete + 1);
    const deleteLog = runSvn("log", "-v", "-r", "HEAD");
    assert.match(deleteLog, /D \/trunk\/commit-deleted\.txt/);
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(afterDelete))
    ]);
    assert.strictEqual(runSvn("status", "commit-deleted.txt").trim(), "");

    stubMessages();
    const added = uriOf("commit-added.txt");
    await commitViaPanel("svn.commitExplorer", [added, [added]], "add commit");
    const afterAdd = youngest();
    assert.strictEqual(Number(afterAdd), Number(afterDelete) + 1);
    const addLog = runSvn("log", "-v", "-r", "HEAD");
    assert.match(addLog, /A \/trunk\/commit-added\.txt/);
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(afterAdd))
    ]);
    assert.strictEqual(runSvn("status", "commit-added.txt").trim(), "");
    assert.deepStrictEqual(errors, []);
  });

  test("svn.commitExplorer commits both sides of a rename", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-renamed.txt");
    const before = Number(youngest());
    await commitViaPanel(
      "svn.commitExplorer",
      [target, [target]],
      "rename commit"
    );
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    const log = runSvn("log", "-v", "-r", "HEAD");
    assert.match(log, /D \/trunk\/commit-old\.txt/);
    assert.match(
      log,
      /A \/trunk\/commit-renamed\.txt \(from \/trunk\/commit-old\.txt:/
    );
    assert.strictEqual(runSvn("status", "commit-old.txt").trim(), "");
    assert.strictEqual(runSvn("status", "commit-renamed.txt").trim(), "");
    assert.deepStrictEqual(infos, [
      l10n.t("{0} paths committed: revision {1}.", 2, String(head))
    ]);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.commit with a SourceControlResourceState keeps the SCM entry point working", async function () {
    this.timeout(60000);
    this.retries(0);
    const target = uriOf("commit-cancel.txt");
    await repository.updateModelState();
    const resource = repository.getResourceFromFile(target);
    assert.ok(resource, "cancel fixture should be a changed resource");
    const before = Number(youngest());
    const pending = commands.executeCommand("svn.commit", resource);
    await waitFor("commit message webview", () => hasCommitWebview());
    await commands.executeCommand(
      "svn.forceCommitMessageTest",
      "resource commit"
    );
    await pending;
    const head = youngest();
    assert.strictEqual(Number(head), before + 1);
    const log = runSvn("log", "-v", "-r", "HEAD");
    assert.match(log, /resource commit/);
    assert.match(log, /M \/trunk\/commit-cancel\.txt/);
    assert.strictEqual(runSvn("status", "commit-cancel.txt").trim(), "");
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(head))
    ]);
    assert.deepStrictEqual(errors, []);
  });

  // Diff with BASE tests.

  test("svn.openChangeBaseExplorer on a modified file opens the BASE diff", async function () {
    this.timeout(60000);
    const target = uriOf("diff/mod.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", target, [
      target
    ]);
    await waitFor("BASE diff tab", () => diffTabs().length === 1);
    const diffTab = diffTabs()[0];
    assert.strictEqual(diffTab.label, "mod.txt (BASE)");
    const diff = diffTab.input as TabInputTextDiff;
    assert.strictEqual(diff.original.scheme, "svn");
    assert.strictEqual(diff.modified.fsPath, target.fsPath);
    const original = new TextDecoder().decode(
      await workspace.fs.readFile(diff.original)
    );
    const modified = new TextDecoder().decode(
      await workspace.fs.readFile(diff.modified)
    );
    assert.strictEqual(original, "line one\nline two\nline three\n");
    assert.strictEqual(modified, "line one\nline two changed\nline three\n");
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBase accepts Explorer Uri arguments through the shared entry point", async function () {
    this.timeout(60000);
    const target = uriOf("diff/mod2.txt");
    await commands.executeCommand("svn.openChangeBase", target, [target]);
    await waitFor("BASE diff tab", () => diffTabs().length === 1);
    assert.strictEqual(diffTabs()[0].label, "mod2.txt (BASE)");
    const diff = diffTabs()[0].input as TabInputTextDiff;
    assert.strictEqual(
      new TextDecoder().decode(await workspace.fs.readFile(diff.original)),
      "mod2 1\n"
    );
    assert.strictEqual(
      new TextDecoder().decode(await workspace.fs.readFile(diff.modified)),
      "mod2 2\n"
    );
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer opens a BASE diff for each selected modified file", async function () {
    this.timeout(60000);
    const first = uriOf("diff/mod.txt");
    const second = uriOf("diff/mod2.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", first, [
      first,
      second
    ]);
    await waitFor("two BASE diff tabs", () => diffTabs().length === 2);
    const labels = diffTabs()
      .map(tab => tab.label)
      .sort();
    assert.deepStrictEqual(labels, ["mod.txt (BASE)", "mod2.txt (BASE)"]);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer on a renamed file diffs the old BASE path against the new path", async function () {
    this.timeout(60000);
    const target = uriOf("diff-renamed.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", target, [
      target
    ]);
    await waitFor("rename BASE diff tab", () => diffTabs().length === 1);
    const diffTab = diffTabs()[0];
    assert.strictEqual(
      diffTab.label,
      "diff-old.txt -> diff-renamed.txt (BASE)"
    );
    const diff = diffTab.input as TabInputTextDiff;
    assert.strictEqual(diff.original.scheme, "svn");
    assert.strictEqual(
      new TextDecoder().decode(await workspace.fs.readFile(diff.original)),
      "old content\n"
    );
    assert.strictEqual(
      new TextDecoder().decode(await workspace.fs.readFile(diff.modified)),
      "renamed content\n"
    );
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer previews the patch for an added file", async function () {
    this.timeout(60000);
    const target = uriOf("diff/added.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", target, [
      target
    ]);
    const text = await waitForPatchPreview(
      "added file patch preview",
      "Index: diff/added.txt"
    );
    assert.match(text, /^\+added line$/m);
    assert.match(text, /--- diff\/added\.txt\s+\(nonexistent\)/);
    assert.match(text, /\+\+\+ diff\/added\.txt\s+\(working copy\)/);
    assert.strictEqual(diffTabs().length, 0);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer previews the patch for a deleted file", async function () {
    this.timeout(60000);
    const target = uriOf("diff/deleted.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", target, [
      target
    ]);
    const text = await waitForPatchPreview(
      "deleted file patch preview",
      "Index: diff/deleted.txt"
    );
    assert.match(text, /^-deleted content$/m);
    assert.match(text, /--- diff\/deleted\.txt\s+\(revision \d+\)/);
    assert.match(text, /\+\+\+ diff\/deleted\.txt\s+\(nonexistent\)/);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer previews a recursive folder patch", async function () {
    this.timeout(60000);
    const folder = uriOf("diff/folder");
    await commands.executeCommand("svn.openChangeBaseExplorer", folder, [
      folder
    ]);
    const text = await waitForPatchPreview(
      "folder patch preview",
      "Index: diff/folder/a.txt"
    );
    assert.strictEqual(text.match(/Index: diff\/folder\/a\.txt/g)?.length, 1);
    assert.strictEqual(text.match(/Index: diff\/folder\/b\.txt/g)?.length, 1);
    assert.match(text, /^\+a 2$/m);
    assert.match(text, /^\+b 2$/m);
    assert.strictEqual(diffTabs().length, 0);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer collapses a folder selected with its child", async function () {
    this.timeout(60000);
    const folder = uriOf("diff/folder");
    const child = uriOf("diff/folder/a.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", folder, [
      folder,
      child
    ]);
    const text = await waitForPatchPreview(
      "collapsed folder patch preview",
      "Index: diff/folder/a.txt"
    );
    assert.strictEqual(
      text.match(/Index: diff\/folder\/a\.txt/g)?.length,
      1,
      "the child hunk is not repeated when its folder is also selected"
    );
    assert.strictEqual(text.match(/Index: diff\/folder\/b\.txt/g)?.length, 1);
  });

  test("svn.openChangeBaseExplorer includes a missing child in a folder patch", async function () {
    this.timeout(60000);
    const folder = uriOf("diff-folder");
    await commands.executeCommand("svn.openChangeBaseExplorer", folder, [
      folder
    ]);
    const text = await waitForPatchPreview(
      "folder with missing child patch preview",
      "Index: diff-folder/present.txt"
    );
    assert.match(text, /^\+present 2$/m);
    assert.match(text, /Index: diff-folder\/gone\.txt/);
    assert.match(text, /^-gone content$/m);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer on a missing file shows a BASE-vs-empty deletion patch", async function () {
    this.timeout(60000);
    const target = uriOf("diff/missing.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", target, [
      target
    ]);
    const text = await waitForPatchPreview(
      "missing file deletion patch preview",
      "Index: diff/missing.txt"
    );
    assert.match(text, /^-missing content$/m);
    assert.match(
      text,
      /--- diff\/missing\.txt\s+\(\.\.\.\/old\)\s+\(working copy\)/
    );
    assert.match(
      text,
      /\+\+\+ diff\/missing\.txt\s+\(\.\.\.\/empty\)\s+\(nonexistent\)/
    );
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer combines modified and added targets into one patch", async function () {
    this.timeout(60000);
    const modified = uriOf("diff/mod.txt");
    const added = uriOf("diff/added.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", modified, [
      modified,
      added
    ]);
    const text = await waitForPatchPreview(
      "combined patch preview",
      "Index: diff/mod.txt"
    );
    assert.match(text, /^\+line two changed$/m);
    assert.match(text, /Index: diff\/added\.txt/);
    assert.match(text, /^\+added line$/m);
    assert.strictEqual(diffTabs().length, 0);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.openChangeBaseExplorer on a clean file reports no changes and unversioned/ignored are handled", async function () {
    this.timeout(60000);
    const clean = uriOf("diff-clean.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", clean, [clean]);
    assert.deepStrictEqual(infos, [l10n.t("No changes to compare with BASE.")]);
    assert.notStrictEqual(
      window.activeTextEditor?.document.uri.scheme,
      "untitled",
      "no patch preview opens for a clean file"
    );
    assert.strictEqual(diffTabs().length, 0);

    stubMessages();
    const unversioned = uriOf("diff-unversioned.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", unversioned, [
      unversioned
    ]);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [l10n.t("{0} is not under version control", "diff-unversioned.txt")]
    );
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(diffTabs().length, 0);

    stubMessages();
    const ignored = uriOf("diff-ignored.txt");
    await commands.executeCommand("svn.openChangeBaseExplorer", ignored, [
      ignored
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(diffTabs().length, 0);
  });

  // Create Patch tests.

  const patchOutDir = () => testUtil.newTempDir("svn_p0_patch_");

  test("svn.createPatchExplorer saves a modified file patch with the expected dialog options", async function () {
    this.timeout(60000);
    const target = uriOf("diff/mod.txt");
    const out = path.join(patchOutDir(), "mod.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatchExplorer", target, [target]);

    assert.strictEqual(saveDialogCalls.length, 1);
    const options = saveDialogCalls[0];
    assert.strictEqual(options.title, l10n.t("Create Patch"));
    assert.strictEqual(options.saveLabel, l10n.t("Save"));
    assert.strictEqual(
      options.defaultUri?.fsPath,
      Uri.file(path.join(cwd, "mod.txt.patch")).fsPath
    );
    assert.deepStrictEqual(options.filters, {
      [l10n.t("Patch files")]: ["patch", "diff"],
      [l10n.t("All files")]: ["*"]
    });
    assert.ok(fs.existsSync(out), "patch file was written");
    const patch = fs.readFileSync(out, "utf8");
    assert.match(patch, /Index: diff\/mod\.txt/);
    assert.match(patch, /^\+line two changed$/m);
    assert.deepStrictEqual(infos, [
      l10n.t("Patch saved to {0}", Uri.file(out).fsPath)
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatch accepts Explorer Uri arguments through the shared entry point", async function () {
    this.timeout(60000);
    const target = uriOf("diff/mod2.txt");
    const out = path.join(patchOutDir(), "shared.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatch", target, [target]);
    assert.strictEqual(saveDialogCalls.length, 1);
    assert.strictEqual(
      saveDialogCalls[0].defaultUri?.fsPath,
      Uri.file(path.join(cwd, "mod2.txt.patch")).fsPath
    );
    const patch = fs.readFileSync(out, "utf8");
    assert.match(patch, /Index: diff\/mod2\.txt/);
    assert.match(patch, /^\+mod2 2$/m);
    assert.deepStrictEqual(infos, [
      l10n.t("Patch saved to {0}", Uri.file(out).fsPath)
    ]);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer saves a recursive folder patch named after the folder", async function () {
    this.timeout(60000);
    const folder = uriOf("diff/folder");
    const out = path.join(patchOutDir(), "folder.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatchExplorer", folder, [folder]);

    assert.strictEqual(
      saveDialogCalls[0].defaultUri?.fsPath,
      Uri.file(path.join(cwd, "folder.patch")).fsPath
    );
    const patch = fs.readFileSync(out, "utf8");
    assert.strictEqual(patch.match(/Index: diff\/folder\/a\.txt/g)?.length, 1);
    assert.strictEqual(patch.match(/Index: diff\/folder\/b\.txt/g)?.length, 1);
    assert.match(patch, /^\+a 2$/m);
    assert.match(patch, /^\+b 2$/m);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer names a multi-file patch changes.patch and includes every target", async function () {
    this.timeout(60000);
    const first = uriOf("diff/mod.txt");
    const second = uriOf("diff/mod2.txt");
    const out = path.join(patchOutDir(), "changes.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatchExplorer", first, [
      first,
      second
    ]);
    assert.strictEqual(
      saveDialogCalls[0].defaultUri?.fsPath,
      Uri.file(path.join(cwd, "changes.patch")).fsPath
    );
    const patch = fs.readFileSync(out, "utf8");
    assert.match(patch, /Index: diff\/mod\.txt/);
    assert.match(patch, /Index: diff\/mod2\.txt/);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer collapses a folder selected with its child so hunks are not repeated", async function () {
    this.timeout(60000);
    const folder = uriOf("diff/folder");
    const child = uriOf("diff/folder/a.txt");
    const out = path.join(patchOutDir(), "collapsed.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatchExplorer", folder, [
      folder,
      child
    ]);
    assert.strictEqual(
      saveDialogCalls[0].defaultUri?.fsPath,
      Uri.file(path.join(cwd, "folder.patch")).fsPath
    );
    const patch = fs.readFileSync(out, "utf8");
    assert.strictEqual(patch.match(/Index: diff\/folder\/a\.txt/g)?.length, 1);
    assert.strictEqual(patch.match(/Index: diff\/folder\/b\.txt/g)?.length, 1);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer saves the patch for an added file", async function () {
    this.timeout(60000);
    const target = uriOf("diff/added.txt");
    const out = path.join(patchOutDir(), "added.patch");
    stubSaveDialog(Uri.file(out));
    await commands.executeCommand("svn.createPatchExplorer", target, [target]);
    assert.strictEqual(
      saveDialogCalls[0].defaultUri?.fsPath,
      Uri.file(path.join(cwd, "added.txt.patch")).fsPath
    );
    const patch = fs.readFileSync(out, "utf8");
    assert.match(patch, /Index: diff\/added\.txt/);
    assert.match(patch, /^\+added line$/m);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer does nothing when the save dialog is cancelled", async function () {
    this.timeout(60000);
    const target = uriOf("diff/mod.txt");
    const out = path.join(patchOutDir(), "cancelled.patch");
    stubSaveDialog(undefined);
    await commands.executeCommand("svn.createPatchExplorer", target, [target]);
    assert.strictEqual(saveDialogCalls.length, 1);
    assert.strictEqual(fs.existsSync(out), false);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer on a clean file reports there is nothing to create", async function () {
    this.timeout(60000);
    const target = uriOf("diff-clean.txt");
    stubSaveDialog(Uri.file(path.join(patchOutDir(), "never.patch")));
    await commands.executeCommand("svn.createPatchExplorer", target, [target]);
    assert.strictEqual(saveDialogCalls.length, 0);
    assert.deepStrictEqual(infos, [
      l10n.t("No changes to create a patch from.")
    ]);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);
  });

  test("svn.createPatchExplorer warns for unversioned targets and stays silent for ignored ones", async function () {
    this.timeout(60000);
    const unversioned = uriOf("diff-unversioned.txt");
    stubSaveDialog(Uri.file(path.join(patchOutDir(), "never.patch")));
    await commands.executeCommand("svn.createPatchExplorer", unversioned, [
      unversioned
    ]);
    assert.strictEqual(saveDialogCalls.length, 0);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [l10n.t("{0} is not under version control", "diff-unversioned.txt")]
    );
    assert.deepStrictEqual(infos, []);

    stubMessages();
    stubSaveDialog(Uri.file(path.join(patchOutDir(), "never.patch")));
    const ignored = uriOf("diff-ignored.txt");
    await commands.executeCommand("svn.createPatchExplorer", ignored, [
      ignored
    ]);
    assert.strictEqual(saveDialogCalls.length, 0);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
  });

  // __ERRORS__
});
