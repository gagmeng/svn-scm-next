import * as assert from "assert";
import { spawnSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import { commands, SaveDialogOptions, Uri, window } from "vscode";
import {
  defaultPatchFileName,
  defaultPatchUri,
  isPatchEmpty
} from "../commands/createPatch";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { iconv } from "../vscodeModules";

suite("create patch helpers", () => {
  test("uses the file name for one file and a generic name for many", () => {
    assert.strictEqual(
      defaultPatchFileName(["E:/wc/trunk/src/a.txt"]),
      "a.txt.patch"
    );
    assert.strictEqual(
      defaultPatchFileName(["E:/wc/a.txt", "E:/wc/b.txt"]),
      "changes.patch"
    );
  });

  test("defaults to the working-copy root", () => {
    const uri = defaultPatchUri("E:/wc", ["E:/wc/src/a.txt"]);
    assert.strictEqual(
      uri.fsPath,
      Uri.file(path.join("E:/wc", "a.txt.patch")).fsPath
    );
  });

  test("recognises empty output but not diff content", () => {
    assert.strictEqual(isPatchEmpty(Buffer.from([])), true);
    assert.strictEqual(isPatchEmpty(Buffer.from("  \r\n\t\n")), true);
    assert.strictEqual(isPatchEmpty(Buffer.from("Index: a.txt")), false);
  });
});

suite("Create Patch command", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;

  const originalShowSaveDialog = window.showSaveDialog;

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
  });

  suiteTeardown(() => {
    window.showSaveDialog = originalShowSaveDialog;
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  async function changedResource(filePath: string) {
    await repository.updateModelState();
    const resource = repository.changes.resourceStates.find(
      r => r.resourceUri.fsPath === filePath
    );
    assert.ok(resource, `no changed resource for ${filePath}`);
    return resource;
  }

  test("writes a .patch that applies to a clean checkout", async function () {
    this.timeout(30000);
    const filePath = path.join(checkoutDir.fsPath, "create-patch.txt");
    fs.writeFileSync(filePath, "line1\n");
    await repository.addFiles([filePath]);
    await repository.commitFiles("initial", [filePath]);
    fs.writeFileSync(filePath, "line1\nline2\n");

    const resource = await changedResource(filePath);
    const outDir = testUtil.newTempDir("svn_patch_out_");
    const target = path.join(outDir, "created.patch");
    let capturedOptions: SaveDialogOptions | undefined;
    window.showSaveDialog = async options => {
      capturedOptions = options;
      return Uri.file(target);
    };

    try {
      await commands.executeCommand("svn.createPatch", resource);
    } finally {
      window.showSaveDialog = originalShowSaveDialog;
    }

    assert.ok(capturedOptions, "showSaveDialog was not called");
    assert.ok(fs.existsSync(target), "patch file was not written");
    const patch = fs.readFileSync(target, "utf8");
    assert.match(patch, /Index: create-patch\.txt/);
    assert.match(patch, /^\+line2$/m);

    // The saved patch must apply cleanly to a fresh checkout.
    const fresh = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const applied = spawnSync("svn", ["patch", target], {
      cwd: fresh.fsPath,
      encoding: "utf8"
    });
    assert.strictEqual(
      applied.status,
      0,
      `svn patch failed: ${applied.stderr}`
    );
    assert.strictEqual(
      fs.readFileSync(path.join(fresh.fsPath, "create-patch.txt"), "utf8"),
      "line1\nline2\n"
    );
  });

  test("keeps non-UTF-8 bytes in the saved patch", async function () {
    this.timeout(30000);
    const filePath = path.join(checkoutDir.fsPath, "create-patch-gbk.txt");
    const first = "/* 设备状态监测 */\nint x = 1;\n";
    fs.writeFileSync(filePath, Buffer.from(iconv.encode(first, "gbk")));
    await repository.addFiles([filePath]);
    await repository.commitFiles("initial gbk", [filePath]);
    const second = "/* 设备状态监测 */\nint x = 2;\n";
    fs.writeFileSync(filePath, Buffer.from(iconv.encode(second, "gbk")));

    const resource = await changedResource(filePath);
    const outDir = testUtil.newTempDir("svn_patch_gbk_");
    const target = path.join(outDir, "gbk.patch");
    window.showSaveDialog = async () => Uri.file(target);
    try {
      await commands.executeCommand("svn.createPatch", resource);
    } finally {
      window.showSaveDialog = originalShowSaveDialog;
    }

    const raw = fs.readFileSync(target);
    assert.ok(
      raw.includes(Buffer.from(iconv.encode("设备状态监测", "gbk"))),
      "GBK context bytes must be preserved verbatim"
    );
  });

  test("does nothing when the save dialog is cancelled", async function () {
    this.timeout(30000);
    const filePath = path.join(checkoutDir.fsPath, "create-patch-cancel.txt");
    fs.writeFileSync(filePath, "cancelled\n");
    await repository.addFiles([filePath]);
    await repository.commitFiles("cancel base", [filePath]);
    fs.writeFileSync(filePath, "cancelled\nchanged\n");

    const resource = await changedResource(filePath);
    let dialogShown = false;
    window.showSaveDialog = async () => {
      dialogShown = true;
      return undefined;
    };
    try {
      await commands.executeCommand("svn.createPatch", resource);
    } finally {
      window.showSaveDialog = originalShowSaveDialog;
    }
    assert.strictEqual(dialogShown, true);
  });
});
