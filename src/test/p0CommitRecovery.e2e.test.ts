import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import { commands, l10n, Uri, window } from "vscode";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

/**
 * P0 #2: out-of-date commit recovery driven end to end against a real
 * repository with two checkouts.
 *
 * `p0CommitRecovery.test.ts` pins the prompt/retry decision table with a stub
 * repository. This suite lets a real `svn commit` fail with an out-of-date
 * error (the peer committed the same file first), answers the modal prompt
 * through `window.showWarningMessage`, and verifies what actually happens to
 * the working copy and the repository for each choice:
 *
 * - Update and Retry merges the peer revision and commits the local edit in a
 *   second revision;
 * - Update Only merges the peer revision and leaves the local edit
 *   uncommitted;
 * - Cancel and dismissing the prompt leave the working copy untouched;
 * - a second out-of-date failure after the retry is reported as an error
 *   instead of prompting again;
 * - a conflicting working copy is reported through the normal SVN error path
 *   without an out-of-date prompt.
 */

interface IWarningCall {
  message: string;
  options?: unknown;
  items: unknown[];
}

function allTabs() {
  return window.tabGroups.all.flatMap(group => group.tabs);
}

function hasCommitWebview(): boolean {
  return allTabs().some(tab => {
    const viewType = (tab.input as { viewType?: string } | undefined)?.viewType;
    return (
      viewType === "svnCommitMessage" ||
      viewType === "mainThreadWebview-svnCommitMessage"
    );
  });
}

/**
 * A file with three lines: peer and main edit different lines so SVN's text
 * merge stays conflict-free for the recovery tests.
 */
function threeLines(first: string, third: string): string {
  return `${first}\nline two\n${third}\n`;
}

suite("P0 out-of-date commit recovery against a working copy", () => {
  let repoUri: Uri;
  let mainDir: string;
  let peerDir: string;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let runMain: (...args: string[]) => string;
  let runPeer: (...args: string[]) => string;
  let youngest: () => string;
  let fileRevision: (dir: string, rel: string) => string;

  const originalWarn = window.showWarningMessage;
  const originalInfo = window.showInformationMessage;
  const originalError = window.showErrorMessage;

  let warnings: IWarningCall[] = [];
  let infos: unknown[] = [];
  let errors: unknown[] = [];
  let warningResponder: (call: IWarningCall) => unknown = () => undefined;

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
      )} infos=${JSON.stringify(infos)} warnings=${JSON.stringify(
        warnings
      )} errors=${JSON.stringify(errors)}`
    );
  }

  async function commitViaPanel(uri: Uri, message: string): Promise<void> {
    const pending = commands.executeCommand("svn.commitExplorer", uri, [uri]);
    await waitFor("commit message webview", () => hasCommitWebview());
    await commands.executeCommand("svn.forceCommitMessageTest", message);
    await pending;
  }

  /**
   * Commit a peer edit on `rel`: bring the peer checkout up to date first so
   * its own commit never fails with an out-of-date error from an earlier
   * revision, then edit and commit.
   */
  function peerCommit(rel: string, content: string, message: string): string {
    runPeer("update");
    fs.writeFileSync(path.join(peerDir, rel), content);
    runPeer("commit", "-m", message);
    return youngest();
  }

  const outOfDateMessage = () =>
    l10n.t(
      "Commit failed because the working copy is out of date. Update first and retry the commit?"
    );

  suiteSetup(async function () {
    this.timeout(120000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    const mainCheckout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const peerCheckout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    mainDir = mainCheckout.fsPath;
    peerDir = peerCheckout.fsPath;

    runMain = (...args: string[]) =>
      execFileSync("svn", args, { cwd: mainDir, encoding: "utf8" });
    runPeer = (...args: string[]) =>
      execFileSync("svn", args, { cwd: peerDir, encoding: "utf8" });
    youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();
    fileRevision = (dir: string, rel: string) =>
      execFileSync("svn", ["info", "--show-item", "revision", rel], {
        cwd: dir,
        encoding: "utf8"
      }).trim();

    const fixtures = [
      "retry.txt",
      "update-only.txt",
      "cancel.txt",
      "dismiss.txt",
      "second-fail.txt",
      "conflict.txt"
    ];
    for (const rel of fixtures) {
      fs.writeFileSync(
        path.join(mainDir, rel),
        threeLines("line one", "line three")
      );
    }
    runMain("add", ...fixtures);
    runMain("commit", "-m", "out-of-date fixtures");
    runMain("update");
    runPeer("update");

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      mainCheckout
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(mainDir);
    repository = sourceControlManager.getRepository(mainCheckout)!;
    assert.ok(repository, "repository was not opened");
    await repository.updateModelState();
  });

  suiteTeardown(() => {
    restoreMessages();
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  setup(() => {
    // 各用例共用工作副本，不要把上一个失败场景保留的草稿带入下一次提交。
    repository.inputBox.value = "";
    restoreMessages();
    stubMessages();
  });

  test("Update and Retry merges the peer revision and commits in a second revision", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "retry.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    const peerRevision = peerCommit(
      rel,
      threeLines("peer line one", "line three"),
      "peer retry edit"
    );

    // Main edits a different line (line 3), so the update merges cleanly.
    fs.writeFileSync(
      path.join(mainDir, rel),
      threeLines("line one", "local line three")
    );
    warningResponder = call =>
      call.message === outOfDateMessage()
        ? l10n.t("Update and Retry")
        : undefined;

    await commitViaPanel(uri, "retry commit message");

    const head = Number(youngest());
    assert.strictEqual(
      head,
      Number(peerRevision) + 1,
      "the retry committed exactly one new revision after the peer revision"
    );
    assert.strictEqual(
      warnings.length,
      1,
      `expected a single out-of-date prompt, got ${JSON.stringify(warnings)}`
    );
    assert.strictEqual(warnings[0].message, outOfDateMessage());
    assert.strictEqual(
      (warnings[0].options as { modal?: boolean }).modal,
      true
    );
    assert.deepStrictEqual(warnings[0].items, [
      l10n.t("Update and Retry"),
      l10n.t("Update Only")
    ]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(infos, [
      l10n.t("1 path committed: revision {0}.", String(head))
    ]);
    assert.strictEqual(runMain("status", rel).trim(), "");
    assert.strictEqual(
      fileRevision(mainDir, rel),
      String(head),
      "the file was updated to the retry revision"
    );
    const log = runMain("log", "-v", "-r", "HEAD");
    assert.match(log, /retry commit message/);
    assert.match(log, new RegExp(`/trunk/${rel}`));
    // The merged content carries both the peer's line 1 and main's line 3.
    assert.strictEqual(
      fs.readFileSync(path.join(mainDir, rel), "utf8"),
      threeLines("peer line one", "local line three")
    );
  });

  test("Update Only updates the working copy without committing", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "update-only.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    const peerRevision = peerCommit(
      rel,
      threeLines("peer line one", "line three"),
      "peer update-only edit"
    );

    fs.writeFileSync(
      path.join(mainDir, rel),
      threeLines("line one", "local line three")
    );
    warningResponder = call =>
      call.message === outOfDateMessage() ? l10n.t("Update Only") : undefined;

    await commitViaPanel(uri, "update only commit message");

    assert.strictEqual(
      youngest(),
      peerRevision,
      "Update Only must not create a revision"
    );
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [outOfDateMessage()]
    );
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(infos, [
      l10n.t("Working copy updated. Review your changes and commit again.")
    ]);
    // The local edit remains uncommitted in the working copy.
    assert.match(runMain("status", rel), /^M/m);
    assert.strictEqual(
      fs.readFileSync(path.join(mainDir, rel), "utf8"),
      threeLines("peer line one", "local line three"),
      "the update merged the peer's change into the local file"
    );
    assert.doesNotMatch(
      runMain("log", "-v", "-r", "HEAD"),
      /update only commit message/
    );
  });

  test("Cancel leaves the working copy untouched and commits nothing", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "cancel.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    const peerRevision = peerCommit(
      rel,
      threeLines("peer line one", "line three"),
      "peer cancel edit"
    );

    const localContent = threeLines("line one", "local line three");
    fs.writeFileSync(path.join(mainDir, rel), localContent);
    warningResponder = call =>
      call.message === outOfDateMessage() ? l10n.t("Cancel") : undefined;

    await commitViaPanel(uri, "cancel commit message");

    assert.strictEqual(youngest(), peerRevision);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [outOfDateMessage()]
    );
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(
      fs.readFileSync(path.join(mainDir, rel), "utf8"),
      localContent,
      "no update ran, so the local content is unchanged"
    );
    assert.match(runMain("status", rel), /^M/m);
    assert.notStrictEqual(
      fileRevision(mainDir, rel),
      peerRevision,
      "Cancel did not update the file"
    );
  });

  test("dismissing the out-of-date prompt behaves like Cancel", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "dismiss.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    const peerRevision = peerCommit(
      rel,
      threeLines("peer line one", "line three"),
      "peer dismiss edit"
    );

    const localContent = threeLines("line one", "local line three");
    fs.writeFileSync(path.join(mainDir, rel), localContent);
    warningResponder = () => undefined;

    await commitViaPanel(uri, "dismiss commit message");

    assert.strictEqual(youngest(), peerRevision);
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [outOfDateMessage()]
    );
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(
      fs.readFileSync(path.join(mainDir, rel), "utf8"),
      localContent
    );
    assert.match(runMain("status", rel), /^M/m);
  });

  test("a second out-of-date failure is reported as an error instead of prompting again", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "second-fail.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    // Peer advances line 1, then main edits line 3 and tries to commit.
    const firstPeerRevision = peerCommit(
      rel,
      threeLines("peer line one", "line three"),
      "peer second-fail edit 1"
    );
    fs.writeFileSync(
      path.join(mainDir, rel),
      threeLines("line one", "local line three")
    );

    // Right after the recovery update merges the first peer revision, the peer
    // commits another change to line 2. The retry is therefore out of date
    // again and must go straight to the error handler.
    const originalUpdate = repository.updateRevision;
    let midRetryRevision = "";
    repository.updateRevision = async (...args: any[]) => {
      const result = await (originalUpdate as any).apply(repository, args);
      midRetryRevision = peerCommit(
        rel,
        threeLines("peer line one", "line three").replace(
          "line two",
          "peer line two"
        ),
        "peer second-fail edit 2"
      );
      return result;
    };

    let promptCount = 0;
    warningResponder = call => {
      if (call.message === outOfDateMessage()) {
        promptCount++;
        return l10n.t("Update and Retry");
      }
      return undefined;
    };

    try {
      await commitViaPanel(uri, "second fail commit message");
    } finally {
      repository.updateRevision = originalUpdate;
    }

    assert.ok(
      Number(midRetryRevision) > Number(firstPeerRevision),
      "the peer committed a new revision between the update and the retry"
    );
    assert.strictEqual(
      promptCount,
      1,
      "the out-of-date prompt must not repeat for the retry attempt"
    );
    assert.strictEqual(youngest(), midRetryRevision);
    assert.strictEqual(errors.length, 1);
    assert.match(
      String(errors[0]),
      /out of date/i,
      `expected the SVN out-of-date error, got ${JSON.stringify(errors[0])}`
    );
    assert.deepStrictEqual(infos, []);
    assert.match(runMain("status", rel), /^M/m);
  });

  test("a conflicted file is reported as an SVN error without an out-of-date prompt", async function () {
    this.timeout(90000);
    this.retries(0);
    const rel = "conflict.txt";
    const uri = Uri.file(path.join(mainDir, rel));

    // Peer and main edit the same line, then main updates: SVN leaves a text
    // conflict in the working copy.
    const conflictContent = "line one\nconflicting line two\nline three\n";
    peerCommit(rel, conflictContent, "peer conflict edit");
    fs.writeFileSync(
      path.join(mainDir, rel),
      "line one\nlocal conflicting line two\nline three\n"
    );
    runMain("update", "--accept", "postpone");
    assert.match(
      runMain("status", rel),
      /^C/m,
      "the fixture must be conflicted before committing"
    );

    await commitViaPanel(uri, "conflict commit message");

    assert.deepStrictEqual(
      warnings,
      [],
      "a conflict is not an out-of-date commit failure"
    );
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(errors.length, 1);
    assert.match(String(errors[0]), /remains in conflict|conflict/i);
  });
});
