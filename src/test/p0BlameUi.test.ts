import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  commands,
  l10n,
  MarkdownString,
  TabInputTextDiff,
  Uri,
  window,
  workspace
} from "vscode";
import { createBlameHover } from "../blameHover";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

function plain(md: string): string {
  return md.replace(/&nbsp;/g, " ");
}

function allTabs() {
  return window.tabGroups.all.flatMap(group => group.tabs);
}

function tabLabels(): string[] {
  return allTabs().map(tab => tab.label);
}

function diffTabs() {
  return allTabs().filter(tab => tab.input instanceof TabInputTextDiff);
}

/**
 * P0 #5: blame tab UI against a real working copy.
 *
 * Drives the registered `svn.blame*` commands end to end: the `svn:` blame
 * tab title and content, the hover markdown (date/message and trusted trace
 * links), trace links opening another blame tab at the earlier revision, and
 * the revision-diff link opening a side-by-side diff of the file in that
 * revision.
 */
suite("P0 blame UI against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let filePath: string;
  let fileUri: Uri;
  let rInitial: string;
  let rSecond: string;
  let rDelete: string;
  let runSvn: (...args: string[]) => string;
  let youngest: () => string;

  const originalWarn = window.showWarningMessage;
  const originalInfo = window.showInformationMessage;
  const originalError = window.showErrorMessage;
  let warnings: unknown[] = [];
  let infos: unknown[] = [];
  let errors: unknown[] = [];

  function stubMessages(): void {
    warnings = [];
    infos = [];
    errors = [];
    window.showWarningMessage = ((message: unknown) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    }) as any;
    window.showInformationMessage = ((message: unknown) => {
      infos.push(message);
      return Promise.resolve(undefined);
    }) as any;
    window.showErrorMessage = ((message: unknown) => {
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
    ms = 8000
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
        tabLabels()
      )} active=${window.activeTextEditor?.document.uri.toString()} infos=${JSON.stringify(
        infos
      )} errors=${JSON.stringify(errors)}`
    );
  }

  function activeEditorIsBlame(suffix: string): boolean {
    const editor = window.activeTextEditor;
    return (
      Boolean(editor) &&
      editor!.document.uri.scheme === "svn" &&
      editor!.document.uri.path.endsWith(suffix)
    );
  }

  suiteSetup(async function () {
    this.timeout(90000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const cwd = checkoutDir.fsPath;
    runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();

    filePath = path.join(cwd, "ui.txt");
    fs.writeFileSync(filePath, "line one\nline two\nline three\n");
    runSvn("add", "ui.txt");
    runSvn("commit", "-m", "ui initial commit");
    rInitial = youngest();

    fs.writeFileSync(filePath, "line one\nline two changed\nline three\n");
    runSvn("commit", "-m", "ui second commit");
    rSecond = youngest();

    // A file added and later deleted: its deletion revision touched neither
    // `ui.txt` nor anything else in our test file's history.
    const removedPath = path.join(cwd, "removed.txt");
    fs.writeFileSync(removedPath, "doomed\n");
    runSvn("add", "removed.txt");
    runSvn("commit", "-m", "removed added");
    runSvn("delete", "removed.txt");
    runSvn("commit", "-m", "removed deleted");
    rDelete = youngest();

    runSvn("update");
    fileUri = Uri.file(filePath);

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(cwd);
    repository = sourceControlManager.getRepository(checkoutDir)!;
    assert.ok(repository, "repository was not opened");
  });

  suiteTeardown(() => {
    restoreMessages();
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  teardown(async () => {
    restoreMessages();
    await commands.executeCommand("svn.blame.clear");
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(400);
  });

  test("svn.blame opens a Blame HEAD tab with the file content", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("svn.blame", fileUri);
    await waitFor("Blame HEAD tab", () =>
      activeEditorIsBlame("ui.txt (Blame HEAD)")
    );

    const editor = window.activeTextEditor!;
    assert.strictEqual(editor.document.uri.scheme, "svn");
    assert.match(editor.document.uri.path, /ui\.txt \(Blame HEAD\)$/);
    assert.strictEqual(
      editor.document.getText(),
      "line one\nline two changed\nline three\n",
      "the blame tab shows the file content"
    );
    assert.ok(
      tabLabels().some(label => label.includes("Blame HEAD")),
      `no Blame HEAD tab in ${JSON.stringify(tabLabels())}`
    );
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(errors, []);

    // The blame hover's commit messages come from one batched `svn log`.
    const entries = await repository.logRevisions(
      [rInitial, rSecond],
      repository.getRepositoryRoot()
    );
    const byRev = new Map(entries.map(entry => [entry.revision, entry]));
    assert.strictEqual(byRev.get(rInitial)?.msg.trim(), "ui initial commit");
    assert.strictEqual(byRev.get(rSecond)?.msg.trim(), "ui second commit");
  });

  test("svn.blame with a revision opens a Blame rN tab at that revision", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("svn.blame", fileUri, `1:${rInitial}`);
    await waitFor(`Blame r${rInitial} tab`, () =>
      activeEditorIsBlame(`ui.txt (Blame r${rInitial})`)
    );
    const editor = window.activeTextEditor!;
    assert.match(
      editor.document.uri.path,
      new RegExp(`ui\\.txt \\(Blame r${rInitial}\\)$`)
    );
    // `svn cat -r` on the end of the range shows the content at that revision.
    assert.strictEqual(
      editor.document.getText(),
      "line one\nline two\nline three\n",
      "Blame rN shows the file at revision N"
    );
    assert.ok(
      tabLabels().some(label => label.includes(`Blame r${rInitial}`)),
      `no Blame r${rInitial} tab in ${JSON.stringify(tabLabels())}`
    );
    assert.deepStrictEqual(errors, []);
  });

  test("trace commands open blame tabs at the hovered revision and its predecessor", async function () {
    this.timeout(60000);
    stubMessages();
    await commands.executeCommand("svn.blame.traceRevision", {
      revision: rSecond,
      file: fileUri.toString()
    });
    await waitFor(`traceRevision Blame r${rSecond}`, () =>
      activeEditorIsBlame(`ui.txt (Blame r${rSecond})`)
    );
    assert.strictEqual(
      window.activeTextEditor!.document.getText(),
      "line one\nline two changed\nline three\n"
    );

    const previous = String(parseInt(rSecond, 10) - 1);
    await commands.executeCommand("svn.blame.tracePreviousRevision", {
      revision: rSecond,
      file: fileUri.toString()
    });
    await waitFor(`tracePreviousRevision Blame r${previous}`, () =>
      activeEditorIsBlame(`ui.txt (Blame r${previous})`)
    );
    assert.strictEqual(
      window.activeTextEditor!.document.getText(),
      "line one\nline two\nline three\n"
    );
    assert.deepStrictEqual(errors, []);
  });

  test("trace commands fall back to the cursor line of an active blame tab", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("svn.blame", fileUri);
    await waitFor("Blame HEAD tab active", () =>
      activeEditorIsBlame("ui.txt (Blame HEAD)")
    );
    // Without arguments the hover-less command reads the cursor line; the
    // default cursor is line 0, attributed to rInitial.
    await commands.executeCommand("svn.blame.traceRevision");
    await waitFor(`cursor trace Blame r${rInitial}`, () =>
      activeEditorIsBlame(`ui.txt (Blame r${rInitial})`)
    );

    // With no active blame session the same call is a silent no-op.
    await commands.executeCommand("svn.blame.clear");
    const tabsBefore = allTabs().length;
    await commands.executeCommand("svn.blame.traceRevision");
    await commands.executeCommand("svn.blame.tracePreviousRevision");
    await timeout(300);
    assert.deepStrictEqual(infos, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(allTabs().length, tabsBefore);
  });

  test("svn.blame.openRevisionDiff opens a real side-by-side diff for the revision", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("svn.blame.openRevisionDiff", {
      revision: rSecond,
      file: fileUri.toString()
    });
    await waitFor("revision diff tab", () => diffTabs().length > 0);
    const diffTab = diffTabs()[0];
    assert.ok(
      diffTab.label.includes(`(${rInitial} : ${rSecond})`),
      `unexpected diff title ${diffTab.label}`
    );
    const diff = diffTab.input as TabInputTextDiff;
    const right = new TextDecoder().decode(
      await workspace.fs.readFile(diff.modified)
    );
    const left = new TextDecoder().decode(
      await workspace.fs.readFile(diff.original)
    );
    assert.strictEqual(right, "line one\nline two changed\nline three\n");
    assert.strictEqual(left, "line one\nline two\nline three\n");
    assert.deepStrictEqual(errors, []);
  });

  test("openRevisionDiff on the file's first revision diffs against an empty side", async function () {
    this.timeout(40000);
    stubMessages();
    // `ui.txt` was added in rInitial, so its revision diff has no left content.
    await commands.executeCommand("svn.blame.openRevisionDiff", {
      revision: rInitial,
      file: fileUri.toString()
    });
    await waitFor("add-revision diff tab", () => diffTabs().length > 0);
    const diffTab = diffTabs()[0];
    assert.ok(
      diffTab.label.includes(`ui.txt (new : ${rInitial})`),
      `unexpected diff title ${diffTab.label}`
    );
    const diff = diffTab.input as TabInputTextDiff;
    const right = new TextDecoder().decode(
      await workspace.fs.readFile(diff.modified)
    );
    const left = new TextDecoder().decode(
      await workspace.fs.readFile(diff.original)
    );
    assert.strictEqual(right, "line one\nline two\nline three\n");
    assert.strictEqual(left, "");
  });

  test("openRevisionDiff reports when the revision did not touch the file", async function () {
    this.timeout(40000);
    stubMessages();
    // rDelete only touched removed.txt.
    await commands.executeCommand("svn.blame.openRevisionDiff", {
      revision: rDelete,
      file: fileUri.toString()
    });
    await waitFor("no-changes notice", () => infos.length > 0);
    assert.deepStrictEqual(infos, [
      l10n.t("No changes in r{0} for this file.", rDelete)
    ]);
    assert.strictEqual(
      diffTabs().length,
      0,
      "no diff tab opens when the file is untouched"
    );
  });

  test("openRevisionDiff without revision or repository explains why nothing opened", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(300);
    // No active editor and no revision argument: nothing to do, no message.
    await commands.executeCommand("svn.blame.openRevisionDiff", {});
    assert.strictEqual(infos.length, 0);
    assert.strictEqual(warnings.length, 0);

    // A revision for a file outside any repository hits the warning.
    const foreign = Uri.file(
      path.join(testUtil.newTempDir("svn_foreign_"), "a.txt")
    );
    await commands.executeCommand("svn.blame.openRevisionDiff", {
      revision: "1",
      file: foreign.toString()
    });
    assert.deepStrictEqual(warnings, [
      l10n.t("No SVN repository found for this file.")
    ]);
  });

  test("svn.blame.clear drops every blame session", async function () {
    this.timeout(40000);
    stubMessages();
    await commands.executeCommand("svn.blame", fileUri);
    await waitFor("Blame HEAD tab before clear", () =>
      activeEditorIsBlame("ui.txt (Blame HEAD)")
    );
    await commands.executeCommand("svn.blame.clear");
    const tabsBefore = allTabs().length;
    infos = [];
    // The tab stays open, but without a session the cursor trace is a no-op.
    await commands.executeCommand("svn.blame.traceRevision");
    await timeout(300);
    assert.deepStrictEqual(infos, []);
    assert.strictEqual(allTabs().length, tabsBefore);
  });

  test("blame-tab hover trusts the revision-diff and both trace links", function () {
    const md: MarkdownString = createBlameHover(
      {
        revision: rSecond,
        author: "unit",
        date: "2026-01-15T10:30:00.000000Z",
        message: "ui second commit"
      },
      { fileUri, includeTraceLinks: true }
    );
    const text = plain(md.value);
    assert.ok(text.includes("ui second commit"));
    assert.match(md.value, /svn\.blame\.openRevisionDiff\?/);
    assert.match(md.value, /svn\.blame\.traceRevision\?/);
    assert.match(md.value, /svn\.blame\.tracePreviousRevision\?/);
    assert.deepStrictEqual(
      (md.isTrusted as { enabledCommands: string[] }).enabledCommands,
      [
        "svn.blame.openRevisionDiff",
        "svn.blame.traceRevision",
        "svn.blame.tracePreviousRevision"
      ]
    );
  });
});
