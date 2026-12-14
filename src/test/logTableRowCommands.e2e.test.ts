import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { commands, TabInputTextDiff, Uri, window, workspace } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";
import { LogTreeItemKind, SvnPath } from "../historyView/common";

/**
 * End-to-end check that a log-table row action reaches a diff editor.
 *
 * The unit tests prove the page posts `{ command: "runCommand", action:
 * "openDiff" }` when a file row is double-clicked. What they cannot prove is
 * that the *host* does what the action names: the tab that opens, and that
 * both sides of it hold the revision's content. That is what this suite
 * checks, against a real repository and a real window.
 */
suite("Log table row commands", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let previousRevision: string;
  let secondRevision: string;

  const filePath = () => path.join(checkoutDir.fsPath, "diffed.txt");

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

    // Two revisions, so the second has a real "previous" to diff against.
    fs.writeFileSync(filePath(), "first line\n");
    await repository.addFiles([filePath()]);
    await timeout(500);
    const firstResult = await repository.commitFiles("add diffed.txt", [
      filePath()
    ]);
    const firstMatch = /revision (\d+)/i.exec(firstResult);
    assert.ok(
      firstMatch,
      `first commit reported no revision: "${firstResult}"`
    );
    previousRevision = firstMatch[1] as string;
    await timeout(500);

    fs.writeFileSync(filePath(), "first line\nsecond line\n");
    const result = await repository.commitFiles("modify diffed.txt", [
      filePath()
    ]);
    const match = /revision (\d+)/i.exec(result);
    assert.ok(match, `commit reported no revision: "${result}"`);
    secondRevision = match[1] as string;

    await repository.updateToRevision(undefined, "HEAD");
    await timeout(500);
  });

  suiteTeardown(() => {
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("openDiff from a table row opens a diff editor", async function () {
    this.timeout(30000);

    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(500);

    // Open the table, so `getTableStateForTest` reports on this suite's panel
    // rather than one another suite left behind.
    await commands.executeCommand("svn.repolog.openTableInEditor");

    // Wait for the table to load the commit this test acts on. The panel
    // posts its first state only after the page is ready.
    const deadline = Date.now() + 15000;
    let found = false;
    while (Date.now() < deadline && !found) {
      const state = (await commands.executeCommand(
        "svn.repolog.getTableStateForTest"
      )) as { entries: { revision: string }[] } | undefined;
      found = (state?.entries ?? []).some(e => e.revision === secondRevision);
      if (!found) {
        await timeout(300);
      }
    }
    assert.ok(found, `r${secondRevision} never appeared in the table`);

    // The command a row's "Show changes" resolves to, run the way the host
    // runs it. `LogTableController` dresses the row up as the tree node the
    // command expects; calling the command here with the same arguments is
    // the shortest path to "does this end in a diff tab".
    // The cache key is exactly what `syncRepositories` stores: the branch
    // root with `skipEncoding` set.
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
      data: { _: "/trunk/diffed.txt", action: "M", kind: "file" },
      parent: commitNode
    };

    await commands.executeCommand("svn.repolog.openDiff", pathNode);

    // A diff editor is an async command; give the workbench time to open it.
    await timeout(3000);

    const diffs = window.tabGroups.all
      .flatMap(group => group.tabs)
      .filter(tab => tab.input instanceof TabInputTextDiff);

    assert.equal(
      diffs.length > 0,
      true,
      `no diff tab opened; tabs: ${JSON.stringify(
        window.tabGroups.all.flatMap(g => g.tabs.map(t => t.label))
      )}`
    );

    const diff = diffs[0].input as TabInputTextDiff;

    // The tab's title names both sides; a wrong previous revision — the bug
    // this suite was written for — shows up here as "(new : N)".
    assert.ok(
      diffs[0].label.includes(`(${previousRevision} : ${secondRevision})`),
      `the diff compares the wrong revisions: ${diffs[0].label}`
    );

    // Read through the file system rather than `showTextDocument`: opening
    // the document a second time closes it on the way, and `tempsvnfs` deletes
    // a file the moment its document closes.
    const rightText = new TextDecoder().decode(
      await workspace.fs.readFile(diff.modified)
    );
    const leftText = new TextDecoder().decode(
      await workspace.fs.readFile(diff.original)
    );

    assert.equal(
      rightText,
      "first line\nsecond line\n",
      "the right side must be the revision's content"
    );
    assert.equal(
      leftText,
      "first line\n",
      "the left side must be the previous revision's content"
    );
  });
});
