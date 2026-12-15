import * as path from "path";
import { env, l10n } from "vscode";
import type { CommitGroup } from "./helpers/commitPaths";
import { escapeHtml as esc, toScriptJson } from "./webview";

const fileIcon = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M3.5 1.5h5l4 4v9h-9z M8.5 1.5v4h4"/></svg>`;
const historyIcon = `<svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true"><path d="M2 3v4h4M2 7a6 6 0 1 1 1.5 5M8 4v4l3 2"/></svg>`;

const diffIcon = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M4.5 2v12M11.5 2v12M2 5.5h2.5M11.5 5.5H14M2 10.5h2.5M11.5 10.5H14"/></svg>`;

function renderGroup(group: CommitGroup): string {
  const { root, paths } = group;
  const items = [...paths]
    .sort((a, b) => a.localeCompare(b))
    .map(file => {
      const folder = path.dirname(path.relative(root, file));
      // The button carries the absolute path, which the command resolves to a
      // repository; the label stays the file's own name for screen readers.
      return `<li title="${esc(file)}">${fileIcon}<span class="name">${esc(path.basename(file))}</span><span class="dir">${folder === "." ? "" : esc(folder)}</span><button type="button" class="preview" data-file="${esc(file)}" title="${esc(l10n.t("Preview changes"))}" aria-label="${esc(l10n.t("Preview changes in {0}", path.basename(file)))}">${diffIcon}</button></li>`;
    });
  return `<details open>
    <summary title="${esc(root)}"><span class="name">${esc(path.basename(root) || root)}</span><span class="dir">${esc(path.dirname(root))}</span><span class="status">${paths.length}</span></summary>
    <ul>${items.join("\n")}</ul>
  </details>`;
}

export function renderCommitMessageHtml(options: {
  nonce: string;
  cspSource: string;
  styleUri: string;
  message?: string;
  groups: readonly CommitGroup[];
}): string {
  const { nonce, cspSource, styleUri, message, groups } = options;
  const count = groups.reduce((n, group) => n + group.paths.length, 0);
  const shortcut = process.platform === "darwin" ? "⌘ Enter" : "Ctrl+Enter";
  const label = esc(l10n.t("Commit message"));
  return `<!DOCTYPE html>
<html lang="${esc(env.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${esc(cspSource)}; script-src 'nonce-${nonce}'; form-action 'none';">
  <title>${label}</title>
  <link rel="stylesheet" href="${esc(styleUri)}">
</head>
<body>
  <form>
    <section class="editor">
      <div class="editor-header">
        <label for="message">${label}</label>
        <button type="button" id="pickCommitMessage" class="quiet">${historyIcon}${esc(l10n.t("Use previous message…"))}</button>
      </div>
      <textarea id="message" rows="6" placeholder="${esc(l10n.t("Describe the changes"))}" aria-describedby="shortcut"></textarea>
    </section>
    <section class="targets" aria-labelledby="targetsHeading" ${count ? "" : "hidden"}>
      <h2 class="section-title" id="targetsHeading">${esc(l10n.t("Paths to commit"))}<span class="status">${count}</span></h2>
      <div class="list" tabindex="0">${groups.map(renderGroup).join("\n")}</div>
    </section>
    <div class="actions">
      <kbd id="shortcut">${shortcut}</kbd>
      <button id="cancel" type="button">${esc(l10n.t("Cancel"))}</button>
      <button id="commit" class="primary" type="submit">${esc(l10n.t("Commit"))}</button>
    </div>
  </form>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const text = document.getElementById("message");
    const form = document.querySelector("form");
    text.value = ${toScriptJson(message ?? "")};
    text.focus();
    let finished = false;
    function finish(command) {
      if (finished) return;
      finished = true;
      for (const button of form.querySelectorAll("button")) button.disabled = true;
      vscode.postMessage(command);
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      finish({command:"commit", message:text.value});
    });
    document.getElementById("cancel").addEventListener("click", () => finish({command:"cancel"}));
    text.addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        if (!event.repeat && !finished) form.requestSubmit();
      }
    });
    document.getElementById("pickCommitMessage").addEventListener("click", () => {
      vscode.postMessage({command:"pickCommitMessage"});
    });
    for (const button of document.querySelectorAll("button.preview")) {
      button.addEventListener("click", event => {
        event.preventDefault();
        vscode.postMessage({command:"previewFile", file:button.dataset.file});
      });
    }
    window.addEventListener("message", event => {
      if (event.data.command === "setMessage" && typeof event.data.message === "string") {
        text.value = event.data.message;
        text.focus();
      }
    });
  </script>
</body>
</html>`;
}
