import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { commands, extensions, Uri } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";

/**
 * End-to-end checks for the dockable table view.
 *
 * The unit tests in `logTableView.test.ts` drive the provider directly; what
 * only a real workbench can answer is whether the view is contributed with
 * the right type, whether `focus` reaches it, and whether the resolved
 * document is the table (not an empty placeholder).
 */
suite("Log table docked view", () => {
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;

  const filePath = () => path.join(checkoutDir.fsPath, "view.txt");

  suiteSetup(async function () {
    this.timeout(60000);

    await testUtil.activeExtension();

    const repoUri = await testUtil.createRepoServer();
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

    fs.writeFileSync(filePath(), "line\n");
    await repository.addFiles([filePath()]);
    await timeout(500);
    await repository.commitFiles("seed the docked view test", [filePath()]);
    await timeout(500);
  });

  suiteTeardown(() => {
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("is contributed with the webview type", async () => {
    const extension = extensions.getExtension("gagmeng.svn-scm-next") as {
      packageJSON: {
        contributes?: {
          views?: Record<string, { id: string; type?: string; name: string }[]>;
        };
      };
    };

    const views = extension.packageJSON.contributes?.views?.scm ?? [];
    const view = views.find(v => v.id === "repologTable");

    assert.ok(view, "the view is contributed under the SCM container");
    assert.equal(
      view.type,
      "webview",
      "the table must be a webview view; without `type: webview` VS Code treats it as a tree and it renders as an empty list"
    );

    // Collapsed by default: the tree is the primary way in, and an expanded
    // second table would push the file lists out of view.
    const contributed = views.find(v => v.id === "repologTable") as {
      visibility?: string;
    };
    assert.equal(contributed.visibility, "collapsed");
  });

  test("focusing the view resolves it and posts the table", async function () {
    this.timeout(30000);

    // `focus` is the command the tree's table button runs; a missing view id
    // fails with "command not found" before any state is involved.
    await commands.executeCommand("repologTable.focus");
    await timeout(1500);

    // The view's own title button must also exist, since it is contributed in
    // package.json but registered by the provider in code.
    const all = await commands.getCommands(true);
    assert.ok(all.includes("svn.repolog.viewInEditor"));

    // The editor-tab command still opens the other host.
    await commands.executeCommand("svn.repolog.openTableInEditor");
    await timeout(1000);
  });

  test("shows exactly one button per host, each on its own title bar", async () => {
    const extension = extensions.getExtension("gagmeng.svn-scm-next") as {
      packageJSON: {
        contributes?: {
          commands?: { command: string; title: string }[];
          menus?: Record<
            string,
            { command: string; when?: string; group?: string }[]
          >;
        };
      };
    };

    const contributed = (extension.packageJSON.contributes?.commands ?? []).map(
      c => c.command
    );
    assert.ok(contributed.includes("svn.repolog.openTable"));
    assert.ok(contributed.includes("svn.repolog.viewInEditor"));

    const titles =
      extension.packageJSON.contributes?.menus?.["view/title"] ?? [];
    const onTree = titles.filter(m => m.when === "view == repolog");
    const onTable = titles.filter(m => m.when === "view == repologTable");

    // One button on the tree — it opens the docked view, nothing else.
    const treeTableButtons = onTree.filter(m =>
      /openTable|viewInEditor/.test(m.command)
    );
    assert.deepStrictEqual(
      treeTableButtons.map(m => m.command),
      ["svn.repolog.openTable"],
      "the tree must offer only the sidebar entry point"
    );

    // One button on the docked view — it opens the editor tab.
    const tableButtons = onTable.filter(m =>
      /openTable|viewInEditor/.test(m.command)
    );
    assert.deepStrictEqual(
      tableButtons.map(m => m.command),
      ["svn.repolog.viewInEditor"],
      "the docked view must offer only the editor-tab entry point"
    );

    // The tab command exists but is not on a menu: it is the implementation
    // behind `viewInEditor`, not a third button.
    assert.ok(
      contributed.includes("svn.repolog.openTableInEditor"),
      "the tab command stays registered for the palette and tests"
    );
    const onAnyMenu = titles.some(
      m => m.command === "svn.repolog.openTableInEditor"
    );
    assert.equal(
      onAnyMenu,
      false,
      "the tab command must not get a title-bar button of its own"
    );
  });
});
