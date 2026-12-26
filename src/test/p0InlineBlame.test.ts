import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  commands,
  ConfigurationTarget,
  DecorationOptions,
  l10n,
  MarkdownString,
  Position,
  Selection,
  StatusBarItem,
  TextDocument,
  TextEditor,
  TextEditorDecorationType,
  Uri,
  window,
  workspace
} from "vscode";
import { InlineBlameProvider } from "../inlineBlameProvider";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import { timeout } from "../util";
import * as testUtil from "./testUtil";

interface IStatusBarRecord {
  item: StatusBarItem;
  shown: boolean;
  disposed: boolean;
}

interface IDecorationCall {
  uri: string;
  type: TextEditorDecorationType;
  options: DecorationOptions[];
}

/**
 * A stand-in for the active `TextEditor` handed to the provider. The API's
 * editor object is a deep read-only proxy (assigning `setDecorations` throws),
 * so `window.activeTextEditor` / `window.visibleTextEditors` are temporarily
 * redirected to this wrapper to observe the decorations the provider sets.
 */
interface IRecordingEditor {
  document: TextDocument;
  selection: Selection;
  setDecorations(
    type: TextEditorDecorationType,
    options: DecorationOptions[]
  ): void;
}

/**
 * P0 #4/#5: inline blame decorations, current-line status bar item, hover
 * message enrichment and the enable/disable switch against a real working
 * copy.
 *
 * `window.createStatusBarItem` and the active editor are wrapped only to
 * observe what the provider renders; the real status bar item still runs and
 * the real repository/blame data drives the text.
 */
suite("P0 inline blame against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let filePath: string;
  let fileUri: Uri;
  let expectedLine0: { author: string; revision: string };
  let expectedLine1: { author: string; revision: string };
  let firstMessage: string;

  const originalCreateStatusBarItem = window.createStatusBarItem;
  const originalCreateDecorationType = window.createTextEditorDecorationType;

  let statusBarRecords: IStatusBarRecord[] = [];
  let decorationCalls: IDecorationCall[] = [];
  let provider: InlineBlameProvider | undefined;
  let providerDecorationType: TextEditorDecorationType | undefined;
  let realEditor: TextEditor | undefined;
  let recordingEditor: IRecordingEditor | undefined;
  let selectionListeners: Array<(e: { textEditor: any }) => any> = [];
  let savedDescriptors: Array<{
    key: string;
    descriptor: PropertyDescriptor | undefined;
  }> = [];

  function overrideWindowProperty(key: string, getter: () => unknown): void {
    savedDescriptors.push({
      key,
      descriptor: Object.getOwnPropertyDescriptor(window, key)
    });
    Object.defineProperty(window, key, {
      configurable: true,
      enumerable: true,
      get: getter
    });
  }

  function patchObservers(): void {
    statusBarRecords = [];
    decorationCalls = [];
    selectionListeners = [];

    assert.ok(realEditor, "an active editor is required");
    recordingEditor = {
      document: realEditor!.document,
      selection: new Selection(0, 0, 0, 0),
      setDecorations(
        type: TextEditorDecorationType,
        options: DecorationOptions[]
      ) {
        decorationCalls.push({
          uri: recordingEditor!.document.uri.toString(),
          type,
          options: options ?? []
        });
      }
    };

    overrideWindowProperty("activeTextEditor", () => recordingEditor);
    overrideWindowProperty("visibleTextEditors", () =>
      recordingEditor ? [recordingEditor] : []
    );
    // Capture the provider's selection listener so the test can drive it with
    // the recording editor (a real cursor move is not needed to prove the
    // debounced refresh).
    savedDescriptors.push({
      key: "onDidChangeTextEditorSelection",
      descriptor: Object.getOwnPropertyDescriptor(
        window,
        "onDidChangeTextEditorSelection"
      )
    });
    Object.defineProperty(window, "onDidChangeTextEditorSelection", {
      configurable: true,
      enumerable: true,
      value: (listener: any) => {
        selectionListeners.push(listener);
        return { dispose() {} };
      }
    });

    window.createStatusBarItem = ((...args: any[]) => {
      const real = (originalCreateStatusBarItem as any).apply(window, args);
      const record: IStatusBarRecord = {
        item: real,
        shown: false,
        disposed: false
      };
      statusBarRecords.push(record);
      const wrapper = {
        get text() {
          return real.text;
        },
        set text(value: string) {
          real.text = value;
        },
        get tooltip() {
          return real.tooltip;
        },
        set tooltip(value: any) {
          real.tooltip = value;
        },
        get command() {
          return real.command;
        },
        set command(value: any) {
          real.command = value;
        },
        show() {
          record.shown = true;
          real.show();
        },
        hide() {
          record.shown = false;
          real.hide();
        },
        dispose() {
          record.disposed = true;
          real.dispose();
        }
      };
      return wrapper as unknown as StatusBarItem;
    }) as typeof window.createStatusBarItem;

    window.createTextEditorDecorationType = ((
      options: any
    ): TextEditorDecorationType => {
      const type = (originalCreateDecorationType as any).call(window, options);
      providerDecorationType = type;
      return type;
    }) as typeof window.createTextEditorDecorationType;
  }

  function restoreObservers(): void {
    window.createStatusBarItem = originalCreateStatusBarItem;
    window.createTextEditorDecorationType = originalCreateDecorationType;
    // Restore in reverse order (visibleTextEditors was overridden second).
    for (const { key, descriptor } of savedDescriptors.reverse()) {
      if (descriptor) {
        Object.defineProperty(window, key, descriptor);
      } else {
        delete (window as any)[key];
      }
    }
    savedDescriptors = [];
    recordingEditor = undefined;
    realEditor = undefined;
    selectionListeners = [];
  }

  async function waitFor(
    label: string,
    predicate: () => boolean,
    ms = 12000
  ): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) {
        return;
      }
      await timeout(100);
    }
    const texts = decorationCalls.map(call => ({
      uri: call.uri,
      options: call.options.map(o => o.renderOptions?.after?.contentText)
    }));
    assert.fail(
      `timed out waiting for ${label}; calls=${JSON.stringify(texts)} status=${JSON.stringify(
        statusBarRecords.map(record => ({
          text: (record.item as any).text,
          shown: record.shown
        }))
      )}`
    );
  }

  function latestDecorationOptions(): DecorationOptions | undefined {
    for (let i = decorationCalls.length - 1; i >= 0; i--) {
      const call = decorationCalls[i];
      if (call.type === providerDecorationType && call.options.length > 0) {
        return call.options[0];
      }
    }
    return undefined;
  }

  function latestDecorationText(): string | undefined {
    const options = latestDecorationOptions();
    return options?.renderOptions?.after?.contentText as string | undefined;
  }

  function statusBar(): IStatusBarRecord {
    assert.strictEqual(
      statusBarRecords.length,
      1,
      "expected the inline blame provider's status bar item"
    );
    return statusBarRecords[0];
  }

  function moveCursor(line: number): void {
    const selection = new Selection(
      line,
      0,
      line,
      recordingEditor!.document.lineAt(line).text.length
    );
    recordingEditor!.selection = selection;
    for (const listener of selectionListeners) {
      listener({ textEditor: recordingEditor });
    }
  }

  async function startProvider(): Promise<void> {
    await commands.executeCommand("workbench.action.closeAllEditors");
    await timeout(300);
    const document = await workspace.openTextDocument(filePath);
    const active = await window.showTextDocument(document);
    assert.ok(active, "file document was not opened");
    realEditor = active;
    patchObservers();
    provider = new InlineBlameProvider(sourceControlManager);
    assert.ok(providerDecorationType, "decoration type was not created");
  }

  async function stopProvider(): Promise<void> {
    if (provider) {
      provider.dispose();
      provider = undefined;
    }
    if (savedDescriptors.length > 0 || statusBarRecords.length > 0) {
      restoreObservers();
    }
    providerDecorationType = undefined;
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
    const runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });

    filePath = path.join(cwd, "inline.txt");
    fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");
    runSvn("add", "inline.txt");
    runSvn("commit", "-m", "inline initial commit");
    fs.writeFileSync(filePath, "alpha\nbeta changed\ngamma\n");
    runSvn("commit", "-m", "inline second commit");
    runSvn("update");
    fileUri = Uri.file(filePath);

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(cwd);
    repository = sourceControlManager.getRepository(checkoutDir)!;
    assert.ok(repository, "repository was not opened");

    const blame = await repository.blame(fileUri);
    assert.strictEqual(blame.length, 3);
    expectedLine0 = {
      author: blame[0].author!,
      revision: blame[0].revision!
    };
    expectedLine1 = {
      author: blame[1].author!,
      revision: blame[1].revision!
    };
    assert.ok(expectedLine0.author);
    assert.ok(expectedLine1.author);
    assert.notStrictEqual(expectedLine0.revision, expectedLine1.revision);
    firstMessage = "inline initial commit";
  });

  suiteTeardown(async () => {
    await stopProvider();
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("shows the current line's author and revision inline and in the status bar", async function () {
    this.timeout(40000);
    await startProvider();
    try {
      const line0Text = `${expectedLine0.author} • r${expectedLine0.revision}`;
      await waitFor(
        "line 0 inline blame text",
        () => latestDecorationText() === line0Text
      );
      assert.strictEqual(latestDecorationText(), line0Text);

      const record = statusBar();
      assert.strictEqual(record.shown, true);
      assert.strictEqual(record.item.text, `$(person) ${line0Text}`);
      const command = record.item.command as any;
      assert.strictEqual(command.command, "svn.blame.openRevisionDiff");
      assert.strictEqual(command.title, l10n.t("Open Revision Changes"));
      assert.deepStrictEqual(command.arguments, [
        { revision: expectedLine0.revision, file: fileUri.toString() }
      ]);

      // Commit message enrichment updates both the hover and the tooltip.
      // `appendText` renders spaces as non-breaking spaces in the markdown.
      const plain = (md: MarkdownString | undefined) =>
        (md?.value ?? "").replace(/&nbsp;/g, " ");
      await waitFor("line 0 message enrichment", () => {
        const options = latestDecorationOptions();
        const hover = options?.hoverMessage as MarkdownString | undefined;
        const tooltip = statusBar().item.tooltip as MarkdownString | undefined;
        return Boolean(
          plain(hover).includes(firstMessage) &&
          plain(tooltip).includes(firstMessage)
        );
      });
      const options = latestDecorationOptions()!;
      const hover = options.hoverMessage as MarkdownString;
      const hoverText = plain(hover);
      assert.ok(hoverText.includes(l10n.t("Revision")));
      assert.ok(hoverText.includes(l10n.t("Author")));
      assert.ok(hoverText.includes(l10n.t("Date")));
      assert.ok(hoverText.includes(l10n.t("Message")));
      assert.ok(hoverText.includes(firstMessage));
      assert.match(hover.value, /svn\.blame\.openRevisionDiff\?/);
      assert.doesNotMatch(
        hover.value,
        /traceRevision|tracePreviousRevision/,
        "inline hover must not offer blame-tab trace links"
      );
      assert.deepStrictEqual(
        (hover.isTrusted as { enabledCommands: string[] }).enabledCommands,
        ["svn.blame.openRevisionDiff"]
      );

      const tooltip = statusBar().item.tooltip as MarkdownString;
      assert.ok(plain(tooltip).includes(firstMessage));
      assert.match(tooltip.value, /svn\.blame\.openRevisionDiff\?/);
      assert.doesNotMatch(tooltip.value, /traceRevision|tracePreviousRevision/);

      // The decoration sits at the end of the current line.
      assert.strictEqual(options.range.start.line, 0);
      assert.strictEqual(options.range.end.line, 0);
    } finally {
      await stopProvider();
    }
  });

  test("moving the cursor updates the inline text and status bar to the new line", async function () {
    this.timeout(40000);
    await startProvider();
    try {
      const line0Text = `${expectedLine0.author} • r${expectedLine0.revision}`;
      const line1Text = `${expectedLine1.author} • r${expectedLine1.revision}`;
      await waitFor(
        "line 0 inline blame",
        () => latestDecorationText() === line0Text
      );

      moveCursor(1);
      // Selection changes are debounced by 200 ms.
      await waitFor(
        "line 1 inline blame after cursor move",
        () =>
          latestDecorationText() === line1Text &&
          statusBar().item.text === `$(person) ${line1Text}`
      );
      assert.strictEqual(latestDecorationText(), line1Text);
      const command = statusBar().item.command as any;
      assert.deepStrictEqual(command.arguments, [
        { revision: expectedLine1.revision, file: fileUri.toString() }
      ]);

      // Line 2 has the same revision as line 0.
      moveCursor(2);
      await waitFor(
        "line 2 inline blame",
        () => latestDecorationText() === line0Text
      );
      assert.strictEqual(latestDecorationText(), line0Text);
    } finally {
      await stopProvider();
    }
  });

  test("an unsaved new line says Not committed yet without a command", async function () {
    this.timeout(40000);
    await startProvider();
    try {
      const line0Text = `${expectedLine0.author} • r${expectedLine0.revision}`;
      await waitFor(
        "line 0 inline blame",
        () => latestDecorationText() === line0Text
      );

      // Insert a brand-new first line without saving. The line map marks it
      // as uncommitted while the old line 0 shifts down to line 1.
      const atTop = new Position(0, 0);
      const applied = await realEditor!.edit(edit => {
        edit.insert(atTop, "local unsaved line\n");
      });
      assert.strictEqual(applied, true);
      moveCursor(0);

      await waitFor(
        "Not committed yet inline text",
        () =>
          latestDecorationText() === l10n.t("Not committed yet") &&
          statusBar().item.text === `$(person) ${l10n.t("Not committed yet")}`
      );
      const record = statusBar();
      assert.strictEqual(record.shown, true);
      assert.strictEqual(record.item.command, undefined);
      assert.strictEqual(
        record.item.tooltip,
        l10n.t("This line has no committed revision yet.")
      );
      assert.strictEqual(latestDecorationOptions()!.hoverMessage, undefined);

      // The shifted original line 0 still carries its committed author.
      moveCursor(1);
      await waitFor(
        "shifted committed line after unsaved insert",
        () =>
          latestDecorationText() === line0Text &&
          statusBar().item.text === `$(person) ${line0Text}`
      );
      assert.strictEqual(latestDecorationText(), line0Text);
    } finally {
      await stopProvider();
      // Discard the unsaved edit so the working copy stays clean for later
      // checks and the temp checkout teardown.
      await commands.executeCommand("workbench.action.files.revert");
      await timeout(300);
    }
  });

  test("disabling inline blame clears decorations and hides the item", async function () {
    this.timeout(40000);
    const key = "inlineBlame.enabled";
    const original = workspace
      .getConfiguration("svn")
      .inspect<boolean>(key)?.globalValue;
    await startProvider();
    try {
      const line0Text = `${expectedLine0.author} • r${expectedLine0.revision}`;
      await waitFor(
        "line 0 inline blame before disabling",
        () => latestDecorationText() === line0Text
      );
      assert.strictEqual(statusBar().shown, true);

      await workspace
        .getConfiguration("svn")
        .update(key, false, ConfigurationTarget.Global);
      await waitFor(
        "decorations cleared and status bar hidden when disabled",
        () => {
          const last = decorationCalls[decorationCalls.length - 1];
          return (
            Boolean(last) &&
            last!.type === providerDecorationType &&
            last!.options.length === 0 &&
            statusBar().shown === false
          );
        }
      );
      assert.strictEqual(statusBar().shown, false);

      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      await waitFor(
        "inline blame restored when re-enabled",
        () => latestDecorationText() === line0Text && statusBar().shown === true
      );
      assert.strictEqual(latestDecorationText(), line0Text);
      assert.strictEqual(statusBar().shown, true);
    } finally {
      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      await stopProvider();
    }
  });

  test("释放行内 Blame 后，迟到的提交说明不再创建装饰或重新显示状态栏", async function () {
    this.timeout(40000);
    const log = repository.logRevisions;
    let finish!: () => void;
    const pending = new Promise<never[]>(resolve => {
      finish = () => resolve([]);
    });
    let requested = false;
    repository.logRevisions = () => {
      requested = true;
      return pending;
    };
    try {
      await startProvider();
      const line0Text = `${expectedLine0.author} • r${expectedLine0.revision}`;
      await waitFor(
        "line 0 inline blame before dispose",
        () => requested && latestDecorationText() === line0Text
      );
      const record = statusBar();
      assert.strictEqual(record.shown, true);
      provider!.dispose();
      provider = undefined;
      assert.strictEqual(record.shown, false);
      assert.strictEqual(record.disposed, true);
      const count = decorationCalls.length;
      finish();
      await pending;
      assert.strictEqual(record.shown, false);
      assert.strictEqual(decorationCalls.length, count);
    } finally {
      repository.logRevisions = log;
      finish();
      await stopProvider();
    }
  });
});
