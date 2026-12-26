import * as crypto from "crypto";
import { commands, Uri, ViewColumn, WebviewPanel, window, l10n } from "vscode";
import { configuration } from "./helpers/configuration";
import { readFile } from "./fs";
import type { CommitGroup } from "./helpers/commitPaths";
import { renderCommitMessageHtml } from "./commitMessageHtml";
import { stylesheet } from "./webview";

export function noChangesToCommit() {
  return window.showInformationMessage(
    l10n.t("There are no changes to commit.")
  );
}

let panel: WebviewPanel | undefined;
let callback: ((message: string) => void) | undefined;
// Test hook, registered only under SVN_TEST: in production builds this
// command must not exist, otherwise any script could resolve an in-progress
// commit dialog. `npm test` and the smoke runner both export SVN_TEST=1 into
// the test host.
if (process.env.SVN_TEST === "1") {
  commands.registerCommand("svn.forceCommitMessageTest", (message: string) =>
    callback?.(message)
  );
}

export function dispose() {
  panel?.dispose();
}

function showCommitInput(
  message: string | undefined,
  groups: readonly CommitGroup[]
) {
  return new Promise<string | undefined>(resolve => {
    // A second invocation must not dispose an unrelated, unsaved draft.
    if (panel) {
      panel.reveal();
      resolve(undefined);
      return;
    }
    const allowed = new Map(
      groups.flatMap(group =>
        group.paths.map(file => [file, group.root] as const)
      )
    );
    const current = window.createWebviewPanel(
      "svnCommitMessage",
      l10n.t("Commit message"),
      ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel = current;
    const finish = (value?: string) => {
      if (panel !== current) return;
      resolve(value);
      current.dispose();
    };
    callback = finish;
    current.onDidDispose(() => {
      if (panel === current) {
        panel = undefined;
        callback = undefined;
      }
      resolve(undefined);
    });
    let picking = false;
    let previewed = false;
    const restorePreviewFocus = () => {
      if (panel === current && current.active && previewed) {
        previewed = false;
        void current.webview.postMessage({ command: "restorePreviewFocus" });
      }
    };
    current.onDidChangeViewState(restorePreviewFocus);
    current.webview.onDidReceiveMessage(async event => {
      if (panel !== current || !event) return;
      if (event.command === "pickCommitMessage" && !picking) {
        picking = true;
        let previous: string | undefined;
        try {
          const root =
            groups.length > 1
              ? await window.showQuickPick(
                  groups.map(group => group.root),
                  {
                    placeHolder: l10n.t(
                      "Select a working copy for message history"
                    )
                  }
                )
              : groups[0]?.root;
          if (root && panel === current) {
            previous = await commands.executeCommand<string>(
              "svn.pickCommitMessage",
              root,
              "selectOnly"
            );
          }
        } finally {
          picking = false;
          // Also signal dismissal, so the editor can re-enable its controls.
          if (panel === current) {
            await current.webview.postMessage({
              command: "setMessage",
              message: previous
            });
          }
        }
      } else if (
        event.command === "previewFile" &&
        !previewed &&
        allowed.has(event.file)
      ) {
        previewed = true;
        let opened: boolean | undefined;
        try {
          opened = await commands.executeCommand<boolean>(
            "svn.previewCommitFile",
            event.file,
            allowed.get(event.file)
          );
        } finally {
          // An empty diff or error may not take focus away from this panel.
          // For a real document wait for the next activation, not showTextDocument.
          if (!opened) restorePreviewFocus();
        }
      } else if (
        event.command === "commit" &&
        !picking &&
        allowed.size > 0 &&
        typeof event.message === "string"
      ) {
        finish(event.message);
      } else if (event.command === "cancel") {
        finish();
      }
    });
    current.webview.html = renderCommitMessageHtml({
      message,
      groups,
      nonce: crypto.randomBytes(16).toString("hex"),
      cspSource: current.webview.cspSource,
      styleUri: stylesheet(current.webview, "commit-message")
    });
  });
}

/**
 * Resolve the commit template, if configured.
 *
 * `svn.commit.template` accepts either an inline string or a `file://` URI
 * pointing at a template file. The template is only used when the input box
 * is empty, so it never overwrites a message the user already typed.
 */
async function resolveCommitTemplate(): Promise<string | undefined> {
  const template = configuration.get<string>("commit.template");
  if (!template) {
    return undefined;
  }

  if (template.startsWith("file://")) {
    try {
      const filePath = Uri.parse(template).fsPath;
      return await readFile(filePath, { encoding: "utf8" });
    } catch (error) {
      console.warn("SVN: unable to read commit template file", error);
      return undefined;
    }
  }

  return template;
}

export async function inputCommitMessage(
  message?: string,
  promptNew: boolean = true,
  groups: readonly CommitGroup[] = []
): Promise<string | undefined> {
  // Pre-fill from the commit template when the input box is empty. Assigning
  // the result unconditionally used to turn an empty box into `undefined`
  // when no template is configured — indistinguishable from a cancel, so the
  // "commit without a message" warning below was never reached.
  let templateApplied = false;
  if (!message) {
    const template = await resolveCommitTemplate();
    if (template !== undefined) {
      message = template;
      templateApplied = true;
    }
  }

  // A template the user never saw must not be committed verbatim (the SCM
  // input-box path never shows it): open the editor panel for review.
  if (promptNew || templateApplied) {
    message = await showCommitInput(message, groups);
  }

  const checkEmptyMessage = configuration.get<boolean>(
    "commit.checkEmptyMessage",
    true
  );

  if (message === "" && checkEmptyMessage) {
    const confirm = l10n.t("Commit anyway");
    const allowEmpty = await window.showWarningMessage(
      l10n.t("Commit without a message?"),
      { modal: true },
      confirm
    );

    if (allowEmpty === confirm) {
      return "";
    } else {
      return undefined;
    }
  }
  return message;
}
