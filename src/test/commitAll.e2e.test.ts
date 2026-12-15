import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { commands } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";

suite("临时仓库批量提交", () => {
  const opened: Repository[] = [];
  teardown(() => {
    for (const repo of opened.splice(0)) repo.dispose();
    testUtil.destroyAllTempPaths();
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
    for (let i = 0; i < 2; i++) {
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
    assert.equal(manager.repositories.length, 2);
    const [success, failure] = opened;
    const original = failure.commitFiles;
    failure.commitFiles = async () => {
      throw new Error("模拟第二个仓库拒绝提交");
    };
    try {
      const pending = commands.executeCommand("svn.commitAll");
      await timeout(300);
      await commands.executeCommand("svn.forceCommitMessageTest", "batch test");
      await pending;
    } finally {
      failure.commitFiles = original;
    }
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
