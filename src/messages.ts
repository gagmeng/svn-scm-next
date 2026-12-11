import * as path from "path";
import * as crypto from "crypto";
import { commands, Uri, ViewColumn, WebviewPanel, window, l10n } from "vscode";
import { SourceControlManager } from "./source_control_manager";
import { configuration } from "./helpers/configuration";
import { readFile } from "./fs";

export function noChangesToCommit() {
  return window.showInformationMessage("There are no changes to commit.");
}

let panel: WebviewPanel;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

// JSON.stringify does not escape `</script>`, so a commit message containing it
// would close the script element early. Escape every character that could
// terminate the script element or be read as a line break by the JS parser, so
// the value can be embedded verbatim and decodes back to the same string.
function toInlineScriptString(value: string | undefined): string {
  return JSON.stringify(value ?? "").replace(
    /[<>&\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function getNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

// for tests only
let callback: (message: string) => void;
commands.registerCommand("svn.forceCommitMessageTest", (message: string) => {
  if (callback) {
    return callback(message);
  }
});

export function dispose() {
  if (panel) {
    panel.dispose();
  }
}

async function showCommitInput(message?: string, filePaths?: string[]) {
  const promise = new Promise<string | undefined>(resolve => {
    // Close previous commit message input
    if (panel) {
      panel.dispose();
    }

    // for tests only
    callback = (m: string) => {
      resolve(m);
      panel.dispose();
    };

    panel = window.createWebviewPanel(
      "svnCommitMessage",
      "Commit Message",
      {
        preserveFocus: false,
        viewColumn: ViewColumn.Active
      },
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    const stylePathOnDisk = Uri.file(
      path.join(__dirname, "..", "css", "commit-message.css")
    );
    const styleUri = panel.webview.asWebviewUri(stylePathOnDisk);

    let beforeForm = "";
    if (filePaths && filePaths.length) {
      // File names are attacker-controlled in the sense that they come from
      // the working copy: escape them or a file called `<img onerror=...>`
      // would run script inside this webview.
      const selectedFiles = filePaths
        .sort()
        .map(f => `<li>${escapeHtml(f)}</li>`);

      if (selectedFiles.length) {
        beforeForm = `
<div class="file-list">
  <h3 class="title">Files to commit</h3>
  <ul>
    ${selectedFiles.join("\n")}
  </ul>
</div>`;
      }
    }

    const nonce = getNonce();

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">

  <!--
  Use a content security policy to only allow loading images from https or from our extension directory,
  and only allow scripts that have a specific nonce.
  -->
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${
    panel.webview.cspSource
  } https:; script-src 'nonce-${nonce}'; style-src ${panel.webview.cspSource};">

  <title>Commit Message</title>
  <link rel="stylesheet" href="${styleUri}">
</head>
<body>
  <section class="container">
    ${beforeForm}
    <form>
      <fieldset>
        <div class="float-right">
          <a href="#" id="pickCommitMessage">Pick a previous commit message</a>
        </div>
        <label for="message">Commit message</label>
        <textarea id="message" rows="3" placeholder="${escapeHtml(l10n.t("Message (press Ctrl+Enter to commit)"))}"></textarea>
        <button id="commit" class="button-primary">Commit</button>
        <div class="float-right">
          <button id="cancel" class="button button-outline">Cancel</button>
        </div>
      </fieldset>
    </form>
  </section>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    const txtMessage = document.getElementById("message");
    const btnCommit = document.getElementById("commit");
    const btnCancel = document.getElementById("cancel");
    const linkPickCommitMessage = document.getElementById("pickCommitMessage");

    // load current message
    txtMessage.value = ${toInlineScriptString(message)};

    btnCommit.addEventListener("click", function() {
      vscode.postMessage({
        command: "commit",
        message: txtMessage.value
      });
    });

    btnCancel.addEventListener("click", function() {
      vscode.postMessage({
        command: "cancel"
      });
    });

    // Allow CTRL + Enter
    txtMessage.addEventListener("keydown", function(e) {
      if (event.ctrlKey && event.keyCode === 13) {
        btnCommit.click();
      }
    });

    // Auto resize the height of message
    txtMessage.addEventListener("input", function(e) {
      txtMessage.style.height = "auto";
      txtMessage.style.height = (txtMessage.scrollHeight) + "px";
    });

    window.addEventListener("load", function() {
      setTimeout(() => {
        txtMessage.focus();
      }, 1000);
    });

    linkPickCommitMessage.addEventListener("click", function() {
      vscode.postMessage({
        command: "pickCommitMessage"
      });
    });

    // Message from VSCode
    window.addEventListener("message", function(event) {
      const message = event.data;
      switch (message.command) {
        case "setMessage":
          txtMessage.value = message.message;
          txtMessage.dispatchEvent(new Event("input"));
          break;
      }
    });
  </script>
</body>
</html>`;

    panel.webview.html = html;

    // On close
    panel.onDidDispose(() => {
      resolve(undefined);
    });

    const pickCommitMessage = async () => {
      let repository;

      if (filePaths && filePaths[0]) {
        const sourceControlManager = (await commands.executeCommand(
          "svn.getSourceControlManager",
          ""
        )) as SourceControlManager;
        repository = await sourceControlManager.getRepositoryFromUri(
          Uri.file(filePaths[0])
        );
      }

      const message = await commands.executeCommand(
        "svn.pickCommitMessage",
        repository
      );
      if (message !== undefined) {
        panel.webview.postMessage({
          command: "setMessage",
          message
        });
      }
    };

    // On button click
    panel.webview.onDidReceiveMessage(message => {
      switch (message.command) {
        case "commit":
          resolve(message.message);
          panel.dispose();
          break;
        case "pickCommitMessage":
          pickCommitMessage();
          break;
        default:
          resolve(undefined);
          panel.dispose();
      }
    });

    // Force show and activate
    panel.reveal(ViewColumn.Active, false);
  });

  return promise;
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
  filePaths?: string[]
): Promise<string | undefined> {
  // Pre-fill from the commit template when the input box is empty.
  if (!message) {
    message = await resolveCommitTemplate();
  }

  if (promptNew) {
    message = await showCommitInput(message, filePaths);
  }

  const checkEmptyMessage = configuration.get<boolean>(
    "commit.checkEmptyMessage",
    true
  );

  if (message === "" && checkEmptyMessage) {
    const allowEmpty = await window.showWarningMessage(
      "Do you really want to commit an empty message?",
      { modal: true },
      "Yes"
    );

    if (allowEmpty === "Yes") {
      return "";
    } else {
      return undefined;
    }
  }
  return message;
}
