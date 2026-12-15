import * as assert from "assert";
import * as vscode from "vscode";
import * as testUtil from "./testUtil";

suite("Extension Tests", () => {
  setup(async () => {});

  teardown(() => {
    testUtil.destroyAllTempPaths();
  });

  test("should be present", () => {
    assert.ok(vscode.extensions.getExtension("gagmeng.svn-scm-next"));
  });

  // The extension is already activated by vscode before running mocha test framework.
  // No need to test activate any more. So commenting this case.
  // tslint:disable-next-line: only-arrow-functions
  test("should be able to activate the extension", function (done) {
    this.timeout(60 * 1000);
    const extension = vscode.extensions.getExtension(
      "gagmeng.svn-scm-next"
    ) as vscode.Extension<any>;

    if (!extension) {
      assert.fail("Extension not found");
    }

    if (!extension.isActive) {
      extension.activate().then(
        _api => {
          done();
        },
        () => {
          assert.fail("Failed to activate extension");
        }
      );
    } else {
      done();
    }
  });

  // Regression test: the log view's commands are registered by
  // `RepoLogProvider`'s constructor. A throw anywhere in that constructor
  // (or in a provider constructed before it) used to leave them missing, and
  // "Show log for this file/folder" then failed with
  // "command 'svn.repolog.showPathLog' not found".
  test("registers every SVN log command", async () => {
    const allCommands = await vscode.commands.getCommands(true);
    const logCommands = [
      "svn.repolog.refresh",
      "svn.repolog.addrepolike",
      "svn.repolog.openRepoLog",
      "svn.repolog.remove",
      "svn.repolog.openDiff",
      "svn.repolog.openFileRemote",
      "svn.repolog.openFileLocal",
      "svn.repolog.copymsg",
      "svn.repolog.copyrevision",
      "svn.repolog.revertRevision",
      "svn.repolog.updateTo",
      "svn.repolog.revertPathTo",
      "svn.repolog.compareWith",
      "svn.repolog.blameAtRevision",
      "svn.repolog.showPathLog",
      "svn.showLogForPath"
    ];

    const missing = logCommands.filter(c => !allCommands.includes(c));
    assert.deepStrictEqual(missing, [], `missing commands: ${missing}`);
  });
});
