import * as assert from "assert";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  commands,
  ConfigurationTarget,
  l10n,
  Uri,
  window,
  workspace
} from "vscode";
import { configuration } from "../helpers/configuration";
import { getSvnTimeout } from "../helpers/timeouts";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { Svn, svnErrorCodes } from "../svn";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

/**
 * P0 #3 + error UI: configurable command timeouts and the SVN error handler
 * end to end against a real working copy.
 *
 * `p0Timeouts.test.ts` pins the timeout decision table and process kill with a
 * stand-in executable. This suite drives the real `svn` registered in the
 * extension:
 *
 * - a commit blocked by the repository's real `pre-commit` hook shows the SVN
 *   error message (E165001) and does not create a revision;
 * - a commit under a too-short `svn.timeout.network` is killed while the
 *   server hook holds it open, reported as `SVN operation timed out...` and
 *   leaves the working copy intact; with the timeout restored, a normal
 *   commit succeeds again;
 * - `svn.timeout.status` accepts 0 (no kill) and `svn.timeout.local` kills a
 *   real `svn diff` issued by `svn.createPatchExplorer`, which reports the
 *   timeout error instead of saving a patch;
 * - every error-handler branch (lock, upgrade, not-a-working-copy, auth,
 *   timeout, generic) maps to its localized message and action button.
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

suite("P0 timeouts and error UI against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: string;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let runSvn: (...args: string[]) => string;
  let youngest: () => string;
  let hookFile: string;

  function installHook(kind: "reject" | "delay") {
    const reject = kind === "reject";
    if (process.platform === "win32") {
      fs.writeFileSync(
        hookFile,
        reject
          ? "@echo off\r\necho blocked by policy hook 1>&2\r\nexit /b 1\r\n"
          : "@echo off\r\nping -n 8 127.0.0.1 >nul\r\nexit /b 0\r\n"
      );
    } else {
      fs.writeFileSync(
        hookFile,
        reject
          ? "#!/bin/sh\necho 'blocked by policy hook' >&2\nexit 1\n"
          : "#!/bin/sh\nexec /bin/sleep 8\n"
      );
      fs.chmodSync(hookFile, 0o755);
    }
  }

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

  async function commitViaPanel(uri: Uri, message: string): Promise<void> {
    const pending = commands.executeCommand("svn.commitExplorer", uri, [uri]);
    await waitFor("commit message webview", () => hasCommitWebview());
    await commands.executeCommand("svn.forceCommitMessageTest", message);
    await pending;
  }

  async function withSetting<T>(
    key: string,
    value: T,
    defaultValue: T,
    fn: () => Promise<void>
  ): Promise<void> {
    const original = workspace
      .getConfiguration("svn")
      .inspect<T>(key)?.globalValue;
    try {
      await workspace
        .getConfiguration("svn")
        .update(key, value, ConfigurationTarget.Global);
      await waitForSetting(key, value, defaultValue);
      await fn();
    } finally {
      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      await waitForSetting(key, original ?? defaultValue, defaultValue);
    }
  }

  suiteSetup(async function () {
    this.timeout(120000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    hookFile = path.join(
      repoUri.fsPath,
      "hooks",
      process.platform === "win32" ? "pre-commit.bat" : "pre-commit"
    );
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    checkoutDir = checkout.fsPath;
    runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd: checkoutDir, encoding: "utf8" });
    youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();

    fs.writeFileSync(path.join(checkoutDir, "hooked.txt"), "hooked 1\n");
    fs.writeFileSync(path.join(checkoutDir, "timed.txt"), "timed 1\n");
    runSvn("add", "hooked.txt", "timed.txt");
    runSvn("commit", "-m", "error ui fixtures");
    runSvn("update");

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkout
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(checkoutDir);
    repository = sourceControlManager.getRepository(checkout)!;
    assert.ok(repository, "repository was not opened");
    await repository.updateModelState();
  });

  suiteTeardown(() => {
    restoreMessages();
    try {
      if (fs.existsSync(hookFile)) {
        fs.unlinkSync(hookFile);
      }
    } catch {
      // Best effort cleanup of the temporary repository.
    }
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  setup(() => {
    restoreMessages();
    stubMessages();
  });

  test("a real pre-commit hook rejection is shown as the SVN error message", async function () {
    this.timeout(60000);
    this.retries(0);
    const rel = "hooked.txt";
    const target = Uri.file(path.join(checkoutDir, rel));
    installHook("reject");
    const before = youngest();
    fs.writeFileSync(path.join(checkoutDir, rel), "hooked 2\n");

    try {
      await commitViaPanel(target, "hook blocked commit");
    } finally {
      fs.unlinkSync(hookFile);
    }

    assert.strictEqual(youngest(), before);
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(
      errors.length,
      1,
      `expected one error, got ${JSON.stringify(errors)}`
    );
    const message = String(errors[0]);
    assert.match(message, /blocked by policy hook/);
    assert.match(message, /Commit blocked by pre-commit hook|E165001/);
    assert.match(runSvn("status", rel), /^M/m);
    // The message stays available for a retry; the file was not committed.
    assert.strictEqual(repository.inputBox.value, "hook blocked commit");
    repository.inputBox.value = "";
  });

  test("a commit killed by svn.timeout.network reports the timeout error and leaves the file uncommitted", async function () {
    this.timeout(120000);
    this.retries(0);
    const rel = "timed.txt";
    const target = Uri.file(path.join(checkoutDir, rel));
    // Hold the commit open inside the server hook so the 1 ms timeout kills
    // the client mid-transaction instead of racing a fast local commit.
    installHook("delay");
    const before = youngest();
    fs.writeFileSync(path.join(checkoutDir, rel), "timed 2\n");

    try {
      try {
        await withSetting("timeout.network", 1, 300000, async () => {
          await commitViaPanel(target, "timed out commit");
        });
      } finally {
        if (fs.existsSync(hookFile)) {
          fs.unlinkSync(hookFile);
        }
      }

      assert.strictEqual(youngest(), before);
      assert.deepStrictEqual(warnings, []);
      assert.deepStrictEqual(infos, []);
      assert.deepStrictEqual(errors, [
        l10n.t(
          "SVN operation timed out. Check your network connection or working copy state."
        )
      ]);
      assert.match(runSvn("status", rel), /^M/m);
      // The message stays available for a retry; the file was not committed.
      assert.strictEqual(repository.inputBox.value, "timed out commit");
      repository.inputBox.value = "";

      // A killed svn write can leave the working-copy lock behind; as with
      // any interrupted write, `svn cleanup` releases it. With the timeout
      // restored to its default, the same commit then succeeds.
      runSvn("cleanup");
      stubMessages();
      await commitViaPanel(target, "timed out commit retried");
      assert.deepStrictEqual(
        errors,
        [],
        `retry commit reported errors=${JSON.stringify(
          errors
        )} warnings=${JSON.stringify(warnings)}`
      );
      const head = Number(youngest());
      assert.strictEqual(head, Number(before) + 1);
      const log = runSvn("log", "-v", "-r", "HEAD");
      assert.match(log, /timed out commit retried/);
      assert.match(log, /M \/trunk\/timed\.txt/);
      assert.strictEqual(runSvn("status", rel).trim(), "");
      assert.deepStrictEqual(infos, [
        l10n.t("1 path committed: revision {0}.", String(head))
      ]);
    } finally {
      // Never leave the fixture modified for the next test, even on failure.
      if (fs.existsSync(hookFile)) {
        fs.unlinkSync(hookFile);
      }
      runSvn("cleanup");
      runSvn("revert", rel);
      repository.inputBox.value = "";
    }
  });

  test("status and local timeouts apply to status and create patch", async function () {
    this.timeout(60000);
    // The real svn registered in the extension is used by the repository.
    const statuses = await repository.getStatusForPaths([
      path.join(checkoutDir, "timed.txt")
    ]);
    assert.ok(Array.isArray(statuses));

    // A zero status timeout disables the kill while status still works.
    await withSetting("timeout.status", 0, 120000, async () => {
      assert.strictEqual(getSvnTimeout("status"), 0);
      const clean = await repository.getStatusForPaths([
        path.join(checkoutDir, "timed.txt")
      ]);
      assert.deepStrictEqual(clean, []);
    });

    // A 1 ms local timeout trips a real svn diff through the extension's
    // error handler: `svn.createPatchExplorer` on a modified file runs
    // `svn diff` (a local command) and reports the timeout message instead
    // of saving a patch.
    const rel = "timed.txt";
    const target = Uri.file(path.join(checkoutDir, rel));
    let modified = false;
    try {
      await withSetting("timeout.local", 1, 120000, async () => {
        modified = true;
        fs.writeFileSync(path.join(checkoutDir, rel), "timed local diff\n");
        await commands.executeCommand("svn.createPatchExplorer", target, [
          target
        ]);
        await waitFor("timeout error", () => errors.length > 0);
        assert.deepStrictEqual(errors, [
          l10n.t(
            "SVN operation timed out. Check your network connection or working copy state."
          )
        ]);
      });
    } finally {
      // Restore the working copy content so later runs see a clean file.
      if (modified) {
        runSvn("cleanup");
        runSvn("revert", rel);
      }
    }
  });

  test("error handler messages and action buttons cover the known SVN failures", async function () {
    this.timeout(30000);
    const { handleSvnError } = await import("../svnErrorHandler");
    const SvnError = (await import("../svnError")).default;

    // Repository locked -> warning with Run Cleanup action.
    let executed: string[] = [];
    const originalExecute = (commands as any).executeCommand;
    (commands as any).executeCommand = (command: string, ...args: any[]) => {
      executed.push(`${command}:${args.join(",")}`);
      return Promise.resolve();
    };
    try {
      stubMessages();
      warningResponder = call => call.items[0];
      await handleSvnError(
        new SvnError({
          message: "Failed",
          stderr: "svn: E155004: Working copy locked",
          svnErrorCode: svnErrorCodes.RepositoryIsLocked
        }),
        "test",
        checkoutDir
      );
      // The warning's `.then(choice => ...)` runs asynchronously.
      await waitFor("cleanup command", () => executed.length > 0);
      assert.deepStrictEqual(
        warnings.map(w => w.message),
        [l10n.t("Working copy is locked. Run 'SVN: Cleanup' to resolve this.")]
      );
      assert.deepStrictEqual(warnings[0].items, [l10n.t("Run Cleanup")]);
      assert.strictEqual(executed[0].split(":")[0], "svn.cleanup");

      // Working copy too old -> warning with Upgrade action carrying the root.
      executed = [];
      stubMessages();
      warningResponder = call => call.items[0];
      await handleSvnError(
        new SvnError({
          message: "Failed",
          stderr: "svn: E155036: upgrade the working copy",
          svnErrorCode: svnErrorCodes.WorkingCopyIsTooOld
        }),
        "test",
        checkoutDir
      );
      await waitFor("upgrade command", () => executed.length > 0);
      assert.deepStrictEqual(
        warnings.map(w => w.message),
        [
          l10n.t(
            "Working copy format is too old. Run 'SVN: Upgrade' to upgrade it."
          )
        ]
      );
      assert.deepStrictEqual(warnings[0].items, [l10n.t("Upgrade")]);
      assert.strictEqual(executed[0].split(":")[0], "svn.upgrade");
    } finally {
      (commands as any).executeCommand = originalExecute;
    }

    // Not a working copy -> warning without actions.
    stubMessages();
    await handleSvnError(
      new SvnError({
        message: "Failed",
        stderr: "svn: E155007: not a working copy",
        svnErrorCode: svnErrorCodes.NotASvnRepository
      }),
      "test",
      checkoutDir
    );
    assert.deepStrictEqual(
      warnings.map(w => w.message),
      [
        l10n.t(
          "This folder is no longer an SVN working copy. Reopen the repository to continue."
        )
      ]
    );
    assert.deepStrictEqual(warnings[0].items, []);

    // Authentication failure -> error.
    stubMessages();
    await handleSvnError(
      new SvnError({
        message: "Failed",
        stderr: "svn: E170001: Authentication required",
        svnErrorCode: svnErrorCodes.AuthorizationFailed
      }),
      "test",
      checkoutDir
    );
    assert.deepStrictEqual(errors, [
      l10n.t("SVN authentication failed. Please check your credentials.")
    ]);

    // Timeout -> error.
    stubMessages();
    await handleSvnError(
      new SvnError({
        message: "svn commit timed out after 1ms",
        svnErrorCode: svnErrorCodes.TimedOut
      }),
      "test",
      checkoutDir
    );
    assert.deepStrictEqual(errors, [
      l10n.t(
        "SVN operation timed out. Check your network connection or working copy state."
      )
    ]);

    // Generic failure -> stderr message.
    stubMessages();
    await handleSvnError(
      new SvnError({
        message: "Failed to execute svn",
        stderr: "svn: E200009: something unexpected",
        stderrFormated: "something unexpected",
        svnErrorCode: "E200009"
      }),
      "test",
      checkoutDir
    );
    assert.deepStrictEqual(errors, ["something unexpected"]);
  });

  test("a nonexistent svn executable maps to the not-a-working-copy warning", async function () {
    this.timeout(30000);
    const missing = path.join(checkoutDir, "definitely-missing-svn.exe");
    const svn = new Svn({ svnPath: missing, version: "1.9" });

    // `Svn.exec` surfaces the raw spawn failure (ENOENT) from a bad path.
    await assert.rejects(
      svn.exec(checkoutDir, ["status"], { log: false }),
      (error: any) => {
        assert.strictEqual(error.code, "ENOENT");
        return true;
      }
    );

    // The explorer's svn discovery runs `cpErrorHandler`, which maps ENOENT to
    // the `NotASvnRepository` SvnError that the error handler shows as the
    // "no longer an SVN working copy" warning.
    const { SvnFinder } = await import("../svnFinder");
    const finder = new SvnFinder();
    await assert.rejects(finder.findSpecificSvn(missing), (error: any) => {
      assert.strictEqual(error.svnErrorCode, svnErrorCodes.NotASvnRepository);
      assert.match(error.message, /Failed to execute svn \(ENOENT\)/);
      return true;
    });

    const probe = spawnSync(missing, ["--version"], { encoding: "utf8" });
    assert.notStrictEqual(probe.status, 0);
  });
});
