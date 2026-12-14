import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { commands, TabInputTextDiff, Uri, window, workspace } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";
import { LogTreeItemKind, SvnPath } from "../historyView/common";
import { iconv } from "../vscodeModules";

/** Run `svn` directly, for setup that must not depend on the code under test. */
function runSvn(args: string[], cwd: string): string {
  const result = spawnSync("svn", args, { cwd, encoding: "utf8" });
  return `${result.stdout}${result.stderr}`.trim();
}

/**
 * End-to-end check that a diff of a non-UTF-8 file opens as readable text.
 *
 * The unit tests prove `detectEncoding` recognises GBK. What they cannot prove
 * is the other half: that the bytes written into the temporary file are the
 * ones the editor then decodes. A detector that returns `gb18030` while the
 * temp file is still written as UTF-8 would pass those unit tests and still
 * show mojibake, so this suite drives the real command and reads both sides
 * of the resulting diff.
 *
 * The file is GBK on disk, the way a working copy from an older toolchain is;
 * the editor is left on its default (`files.encoding` unset, i.e. UTF-8).
 *
 * Commits are made with `svn` itself rather than through the extension: the
 * extension's commit path is not what this suite is about, and driving it here
 * would let a commit-side problem fail the encoding assertions (and, with the
 * suite's retry, turn into a second run that has nothing left to commit).
 */
suite("Log diff encoding", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let filePath: string;
  let secondRevision: string;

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

    filePath = path.join(checkoutDir.fsPath, "board.c");

    // Written as GBK bytes, not through `fs.writeFile(string)`: a string write
    // would encode as UTF-8 and the file would not be the case under test.
    const firstSource = [
      "#include <stdio.h>",
      "",
      "/* 设备状态监测 */",
      "int read_status(void) { return 0; }",
      ""
    ].join("\n");
    fs.writeFileSync(filePath, Buffer.from(iconv.encode(firstSource, "gbk")));

    const first = runSvn(
      ["add", "--depth", "empty", filePath],
      checkoutDir.fsPath
    );
    assert.ok(!/^svn: E/m.test(first), `svn add failed: ${first}`);
    const firstCommit = runSvn(
      ["commit", "-m", "add board.c", "--depth", "empty", filePath],
      checkoutDir.fsPath
    );
    assert.match(firstCommit, /Committed revision (\d+)/, firstCommit);
    await timeout(500);
  });

  suiteTeardown(() => {
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("a diff of a GBK file opens with readable Chinese", async function () {
    // No retry: a second run would find nothing to commit and would report
    // that instead of the assertion that actually failed.
    this.retries(0);
    this.timeout(60000);

    const secondSource = [
      "#include <stdio.h>",
      "",
      "/* 设备状态监测 */",
      "int read_status(void) {",
      "    /* 读取板卡状态寄存器 */",
      "    return read_reg(0x10);",
      "}",
      ""
    ].join("\n");
    fs.writeFileSync(filePath, Buffer.from(iconv.encode(secondSource, "gbk")));

    const commit = runSvn(
      ["commit", "-m", "modify board.c", "--depth", "empty", filePath],
      checkoutDir.fsPath
    );
    secondRevision = /Committed revision (\d+)/.exec(commit)?.[1] as string;
    assert.ok(secondRevision, `second commit failed: ${commit}`);

    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(500);

    // Same node shape the table's controller builds for a changed file.
    const repoNode = {
      kind: LogTreeItemKind.Repo,
      data: new SvnPath(repository.branchRoot.toString(true))
    };
    const commitNode = {
      kind: LogTreeItemKind.Commit,
      data: { revision: secondRevision, paths: [] },
      parent: repoNode
    };
    const pathNode = {
      kind: LogTreeItemKind.CommitDetail,
      data: { _: "/trunk/board.c", action: "M", kind: "file" },
      parent: commitNode
    };

    await commands.executeCommand("svn.repolog.openDiff", pathNode);
    await timeout(3000);

    const diffTab = window.tabGroups.all
      .flatMap(group => group.tabs)
      .find(tab => tab.input instanceof TabInputTextDiff);

    assert.ok(diffTab, "no diff tab opened");
    const diff = (diffTab as { input: TabInputTextDiff }).input;

    // Read through the file system, then decode as UTF-8: a `tempsvnfs`
    // document on default settings is exactly these bytes read as UTF-8, so a
    // correct result is valid UTF-8 holding the Chinese text.
    const rightBytes = await workspace.fs.readFile(diff.modified);
    const leftBytes = await workspace.fs.readFile(diff.original);
    const right = new TextDecoder("utf-8", { fatal: true }).decode(rightBytes);
    const left = new TextDecoder("utf-8", { fatal: true }).decode(leftBytes);

    assert.ok(
      right.includes("/* 读取板卡状态寄存器 */"),
      `the modified side is not readable Chinese: ${JSON.stringify(right)}`
    );
    assert.ok(
      left.includes("/* 设备状态监测 */"),
      `the original side is not readable Chinese: ${JSON.stringify(left)}`
    );
  });
});
