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
    dispose();
    const current = window.createWebviewPanel(
      "svnCommitMessage",
      l10n.t("Commit message"),
      ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel = current;
    const finish = (value?: string) => {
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
    current.webview.onDidReceiveMessage(async event => {
      if (event.command === "pickCommitMessage") {
        const previous = await commands.executeCommand<string>(
          "svn.pickCommitMessage",
          groups[0]?.root
        );
        if (panel === current && typeof previous === "string") {
          await current.webview.postMessage({
            command: "setMessage",
            message: previous
          });
        }
      } else if (
        event.command === "previewFile" &&
        typeof event.file === "string"
      ) {
        // Keep the dialog open: the user is looking at a file, not leaving.
        await commands.executeCommand("svn.previewCommitFile", event.file);
      } else if (
        event.command === "commit" &&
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
