import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { execFileSync } from "child_process";
import {
  CancellationError,
  commands,
  FilePermission,
  l10n,
  window,
  workspace
} from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import SvnError from "../svnError";
import * as testUtil from "./testUtil";
import { timeout } from "../util";

suite("临时仓库批量提交", () => {
  const opened: Repository[] = [];
  teardown(() => {
    for (const repo of opened.splice(0)) repo.dispose();
    testUtil.destroyAllTempPaths();
  });
  test("预览带 @ 和空格的文件，保留文本和属性差异", async () => {
    await testUtil.activeExtension();
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    const repo = await testUtil.createRepoServer();
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repo)
    );
    const cwd = checkout.fsPath;
    const file = "review @1.txt";
    const target = path.join(cwd, file);
    fs.writeFileSync(target, "preview content\n");
    execFileSync("svn", ["add", file + "@"], { cwd });
    execFileSync("svn", ["propset", "review", "yes", file + "@"], { cwd });
    await manager.tryOpenRepository(cwd);
    const working = manager.getRepository(checkout)!;
    opened.push(working);
    assert.strictEqual(
      await commands.executeCommand(
        "svn.previewCommitFile",
        target,
        working.workspaceRoot
      ),
      true
    );
    const preview = window.activeTextEditor!.document;
    assert.strictEqual(preview.uri.scheme, "tempsvnfs");
    assert.match(preview.getText(), /\+preview content/);
    assert.match(preview.getText(), /Added: review/);
  });

  test("短横线文件是提交目标，不得被当作选项导致误提交根目录属性", async () => {
    await testUtil.activeExtension();
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    const repo = await testUtil.createRepoServer();
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repo)
    );
    const cwd = checkout.fsPath;
    const file = path.join(cwd, "-q");
    fs.writeFileSync(file, "changed\n");
    const svn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    svn("add", "./-q");
    svn("propset", "not-selected", "yes", ".");
    await manager.tryOpenRepository(cwd);
    const working = manager.getRepository(checkout)!;
    opened.push(working);
    const statuses = await working.getStatusForPaths([file]);
    assert.deepStrictEqual(
      statuses.map(s => s.path),
      ["-q"]
    );
    assert.ok((await working.commitFiles("only -q", [file])).trim());
    assert.match(svn("log", "-v", "-r", "HEAD"), /A \/-q/);
    assert.match(svn("status"), /^ M\s+\.\s*$/);
  });

  test("修订已生成但状态刷新失败时，仍报告成功且不提示重试", async function () {
    this.retries(0);
    await testUtil.activeExtension();
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    const server = await testUtil.createRepoServer();
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(server)
    );
    const cwd = checkout.fsPath;
    const target = path.join(cwd, "chosen.txt");
    fs.writeFileSync(target, "selected");
    execFileSync("svn", ["add", target], { cwd });
    await manager.tryOpenRepository(cwd);
    const repo = manager.getRepository(checkout)!;
    opened.push(repo);
    // 打开仓库约 1 秒后后台远端检查也会经由 updateModelState(true) 进入并占用操作计数，
    // 本用例只统计提交后的本地刷新，因此关闭该仓库的自动远端检查（与 incomingChanges 测试一致）。
    Object.defineProperty(repo, "remotePollingEnabled", { value: false });
    repo.stagedUris.add(repo.normalizeStageKey(target));
    await repo.updateModelState();
    repo.inputBox.value = "commit once";
    const update = repo.updateModelState;
    const warn = window.showWarningMessage;
    const info = window.showInformationMessage;
    const error = window.showErrorMessage;
    const warnings: string[] = [],
      infos: string[] = [],
      errors: string[] = [];
    try {
      window.showWarningMessage = async (message: string) => {
        warnings.push(message);
        return undefined;
      };
      window.showInformationMessage = async (message: string) => {
        infos.push(message);
        return undefined;
      };
      window.showErrorMessage = async (message: string) => {
        errors.push(message);
        return undefined;
      };
      let scans = 0;
      repo.updateModelState = async () => {
        scans++;
        throw new Error("status unavailable");
      };
      await commands.executeCommand("svn.commitWithMessage", checkout);
      assert.equal(
        execFileSync("svnlook", ["youngest", server.fsPath], {
          encoding: "utf8"
        }).trim(),
        "1"
      );
      assert.deepStrictEqual(errors, []);
      assert.equal(scans, 1);
      assert.deepStrictEqual(infos, [
        l10n.t("1 path committed: revision {0}.", "1")
      ]);
      assert.deepStrictEqual(warnings, [
        l10n.t(
          "Commit succeeded, but the status of {0} could not be refreshed. Refresh Source Control instead of committing again.",
          repo.workspaceRoot
        )
      ]);
      assert.equal(repo.inputBox.value, "");
      assert.equal(repo.stagedUris.size, 0);
      assert.ok(repo.operations.isIdle());
    } finally {
      repo.updateModelState = update;
      window.showWarningMessage = warn;
      window.showInformationMessage = info;
      window.showErrorMessage = error;
    }
    await repo.updateModelState();
    assert.equal(repo.stagedChanges.resourceStates.length, 0);
  });

  test("重命名和新增目录正确提交，失败的仓库及未选文件保持原样", async function () {
    this.timeout(60000);
    await testUtil.activeExtension();
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    assert.equal(
      manager.repositories.length,
      0,
      "仅允许在空的测试窗口中执行批量提交"
    );
    for (let i = 0; i < 3; i++) {
      const repo = await testUtil.createRepoServer();
      const checkout = await testUtil.createRepoCheckout(
        testUtil.getSvnUrl(repo)
      );
      const cwd = checkout.fsPath;
      const svn = (...args: string[]) =>
        execFileSync("svn", args, { cwd, encoding: "utf8" });
      fs.writeFileSync(path.join(cwd, "before.txt"), "test");
      svn("add", "before.txt");
      svn("commit", "-m", "initial");
      svn("move", "before.txt", "after.txt");
      fs.mkdirSync(path.join(cwd, "dir", "nested"), { recursive: true });
      for (const file of ["chosen.txt", "other.txt"])
        fs.writeFileSync(path.join(cwd, "dir", "nested", file), file);
      svn("add", "dir");
      await manager.tryOpenRepository(cwd);
      const working = manager.getRepository(checkout)!;
      opened.push(working);
      for (const name of [
        "after.txt",
        path.join("dir", "nested", "chosen.txt")
      ]) {
        working.stagedUris.add(working.normalizeStageKey(path.join(cwd, name)));
      }
      await working.updateModelState();
      assert.equal(working.stagedChanges.resourceStates.length, 2);
    }
    assert.equal(manager.repositories.length, 3);
    const [success, failure, skipped] = opened;
    // 未选中的文件即使也有属性变化，预览父目录时也不能出现。
    const dir = path.join(success.workspaceRoot, "dir");
    execFileSync(
      "svn",
      ["propset", "child-only", "yes", "dir/nested/other.txt"],
      {
        cwd: success.workspaceRoot
      }
    );
    execFileSync("svn", ["propset", "review", "yes", "dir"], {
      cwd: success.workspaceRoot
    });
    assert.equal(
      await commands.executeCommand(
        "svn.previewCommitFile",
        dir,
        success.workspaceRoot
      ),
      true
    );
    const preview = workspace.textDocuments.find(
      doc =>
        doc.uri.scheme === "tempsvnfs" && doc.uri.path.endsWith("/dir.diff")
    );
    assert.ok(preview);
    assert.match(preview.getText(), /review/);
    assert.doesNotMatch(preview.getText(), /other\.txt|chosen\.txt|child-only/);
    assert.equal(
      (await workspace.fs.stat(preview.uri)).permissions,
      FilePermission.Readonly
    );

    const originalWarn = window.showWarningMessage;
    const originalPick = window.showQuickPick;
    const originalRefresh = success.updateModelState;
    const originalFailure = failure.commitFiles;
    const originalSkipped = skipped.commitFiles;
    const warnings: string[] = [];
    try {
      failure.inputBox.value = "原有草稿";
      window.showWarningMessage = async (message: string) => {
        warnings.push(message);
        return undefined;
      };
      window.showQuickPick = (async (items: readonly unknown[]) =>
        items[0]) as typeof window.showQuickPick;
      const selected = await commands.executeCommand(
        "svn.pickCommitMessage",
        failure.workspaceRoot,
        "selectOnly"
      );
      assert.equal(selected, "initial");
      assert.equal(failure.inputBox.value, "原有草稿");
      assert.equal(warnings.length, 0);
      await commands.executeCommand(
        "svn.pickCommitMessage",
        failure.workspaceRoot
      );
      assert.equal(failure.inputBox.value, "原有草稿");
      assert.deepStrictEqual(warnings.splice(0), [
        l10n.t("Replace your draft with this commit message?")
      ]);

      // 即使刷新的错误像一次过期提交，也不能把成功组送进更新重试。
      success.updateModelState = async () => {
        throw new SvnError({ svnCommand: "status", svnErrorCode: "E155011" });
      };
      failure.commitFiles = async () => {
        throw new Error("模拟第二个仓库拒绝提交");
      };
      skipped.commitFiles = async () => {
        throw new CancellationError();
      };
      const pending = commands.executeCommand("svn.commitAll");
      const deadline = Date.now() + 10000;
      while (
        !window.tabGroups.all.some(group =>
          group.tabs.some(tab =>
            (tab.input as { viewType?: string })?.viewType?.endsWith(
              "svnCommitMessage"
            )
          )
        )
      ) {
        assert.ok(Date.now() < deadline, "提交面板未打开");
        await timeout(50);
      }
      await commands.executeCommand("svn.forceCommitMessageTest", "batch test");
      await pending;
    } finally {
      window.showWarningMessage = originalWarn;
      window.showQuickPick = originalPick;
      success.updateModelState = originalRefresh;
      failure.commitFiles = originalFailure;
      skipped.commitFiles = originalSkipped;
    }
    assert.equal(warnings.length, 2);
    assert.equal(
      warnings[0],
      l10n.t(
        "Commit succeeded, but the status of {0} could not be refreshed. Refresh Source Control instead of committing again.",
        success.workspaceRoot
      )
    );
    const lines = warnings[1].split("\n");
    assert.equal(
      lines[0],
      l10n.t("Working copies: {0} committed, {1} skipped, {2} failed.", 1, 1, 1)
    );
    assert.ok(lines.includes(l10n.t("Committed: {0}", success.workspaceRoot)));
    assert.ok(
      lines.includes(
        l10n.t(
          "Failed: {0} — {1}",
          failure.workspaceRoot,
          "模拟第二个仓库拒绝提交"
        )
      )
    );
    assert.ok(lines.includes(l10n.t("Skipped: {0}", skipped.workspaceRoot)));
    assert.ok(
      lines.includes(l10n.t("Review the remaining paths before retrying."))
    );
    assert.equal(failure.inputBox.value, "原有草稿");
    assert.equal(skipped.inputBox.value, "batch test");
    assert.equal(skipped.stagedUris.size, 2);
    const changed = (repo: Repository) =>
      execFileSync("svn", ["status"], {
        cwd: repo.workspaceRoot,
        encoding: "utf8"
      });
    const status = changed(success);
    assert.match(status, /other\.txt/);
    assert.doesNotMatch(status, /before\.txt|after\.txt|chosen\.txt/);
    assert.match(changed(failure), /after\.txt/);
    assert.equal(success.stagedUris.size, 0);
    assert.equal(failure.stagedUris.size, 2);
    const history = execFileSync("svn", ["log", "-v", "-r", "HEAD"], {
      cwd: success.workspaceRoot,
      encoding: "utf8"
    });
    assert.match(history, /batch test/);
    assert.match(history, /D \/before\.txt/);
    assert.match(history, /A \/after\.txt/);
    assert.match(history, /A \/dir\/nested\/chosen\.txt/);
    assert.doesNotMatch(history, /other\.txt/);
  });
});
