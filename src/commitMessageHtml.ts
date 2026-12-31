import * as path from "path";
import { env, l10n } from "vscode";
import type { CommitGroup, CommitPathInfo } from "./helpers/commitPaths";
import { getCommitAiStrings } from "./ai/commitMessageAi";
import { escapeHtml as esc, toScriptJson, webviewScript } from "./webview";

const historyIcon = `<svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true"><path d="M2 3v4h4M2 7a6 6 0 1 1 1.5 5M8 4v4l3 2"/></svg>`;
const diffIcon = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M4.5 2v12M11.5 2v12M2 5.5h2.5M11.5 5.5H14M2 10.5h2.5M11.5 10.5H14"/></svg>`;
const sparkleIcon = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/></svg>`;

function pathCount(n: number): string {
  return n === 1 ? l10n.t("1 path") : l10n.t("{0} paths", n);
}

function relatedPaths(root: string, info?: CommitPathInfo): string {
  const reasons: string[] = [];
  if (info?.addedParent) reasons.push(l10n.t("Added parent directory"));
  if (info?.move) {
    const move = info.move;
    reasons.push(
      "from" in move
        ? l10n.t("Moved from {0}", path.relative(root, move.from))
        : l10n.t("Moved to {0}", path.relative(root, move.to))
    );
  }
  return reasons.length
    ? `<span class="reason">${esc(reasons.join(" · "))}</span>`
    : "";
}

function renderGroup(
  { root, paths, details }: CommitGroup,
  showCount: boolean
): string {
  // Preserve the plan's order as well as its membership. A path can be a
  // directory, or the other end of a move with no independently known status.
  const items = paths.map(file => {
    const info = details?.get(file);
    const status = info?.status;
    const relative = path.relative(root, file) || ".";
    const folder = path.dirname(relative);
    return `<li title="${esc(file)}">
      ${status ? `<span class="change" data-status="${esc(status.letter)}" title="${esc(status.label)}" aria-label="${esc(status.label)}">${esc(status.letter)}</span>` : ""}
      <div class="path"><bdi class="name">${esc(path.basename(relative))}</bdi>${folder === "." ? "" : `<bdi class="dir">${esc(folder)}</bdi>`}${relatedPaths(root, info)}</div>
      <button type="button" class="preview quiet" data-file="${esc(file)}" title="${esc(l10n.t("Preview changes"))}" aria-label="${esc(l10n.t("Preview changes in {0}", file))}">${diffIcon}${esc(l10n.t("Preview"))}</button>
    </li>`;
  });
  const split = root.lastIndexOf(path.basename(root));
  const prefix = root.slice(0, split);
  const name = root.slice(split);
  const count = showCount
    ? `<span class="status count">${esc(pathCount(paths.length))}</span>`
    : "";
  return `<details open>
    <summary title="${esc(root)}"><bdi><span class="root-parent">${esc(prefix)}</span>${esc(name)}</bdi>${count}</summary>
    <ul>${items.join("\n")}</ul>
  </details>`;
}

function renderPathFinder(): string {
  const icon = (d: string) =>
    `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="${d}"/></svg>`;
  const button = (id: string, label: string, svg: string, disabled = false) =>
    `<button type="button" class="quiet" id="${id}" title="${esc(label)}" aria-label="${esc(label)}"${disabled ? " disabled" : ""}>${svg}</button>`;
  return `<div id="pathFinder">
    <button type="button" class="quiet" id="locatePaths" aria-controls="locator" aria-expanded="false">${icon("M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0M10 10l4 4")}${esc(l10n.t("Find paths"))}</button>
    <div id="locator" hidden>
      <input id="pathQuery" aria-label="${esc(l10n.t("Find in all commit paths"))}" placeholder="${esc(l10n.t("File name or folder"))}" autocomplete="off" spellcheck="false">
      <div class="group">
        <span id="locCount" class="status" role="status" data-match="${esc(l10n.t("Match {0} of {1}"))}"></span>
        ${button("locPrev", l10n.t("Previous match (Shift+Enter)"), icon("M3 10l5-5 5 5"))}
        ${button("locNext", l10n.t("Next match (Enter)"), icon("M3 6l5 5 5-5"))}
        ${button("locPreview", l10n.t("Preview current match"), diffIcon, true)}
        ${button("locClose", l10n.t("Close find (Esc)"), icon("M3 3l10 10M3 13 13 3"))}
      </div>
    </div>
  </div>`;
}

export function renderCommitMessageHtml(options: {
  nonce: string;
  cspSource: string;
  styleUri: string;
  message?: string;
  groups: readonly CommitGroup[];
  aiEnabled?: boolean;
  modelName?: string;
}): string {
  const { nonce, cspSource, styleUri, message } = options;
  const aiEnabled = options.aiEnabled === true;
  const ai = getCommitAiStrings();
  const groups = options.groups.filter(group => group.paths.length);
  const count = groups.reduce((n, group) => n + group.paths.length, 0);
  const copies =
    groups.length === 1
      ? l10n.t("1 working copy")
      : l10n.t("{0} working copies", groups.length);
  const scope = groups.every(group => group.staged)
    ? l10n.t("Staged changes and required paths")
    : l10n.t("Selected changes and required paths");
  const shortcut = process.platform === "darwin" ? "⌘ Enter" : "Ctrl+Enter";
  const label = esc(l10n.t("Commit message"));
  const canFind = count >= 10 || groups.length > 1;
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
        <label for="message" id="messageLabel" data-normal="${label}" data-draft="${esc(l10n.t("Current draft"))}">${label}</label>
        <button type="button" id="restoreDraft" class="quiet" hidden>${esc(l10n.t("Restore draft"))}</button>
        <button type="button" id="aiGenerate" class="quiet ai-generate" title="${esc(ai.generateTitle)}" aria-label="${esc(ai.generateTitle)}"${aiEnabled ? "" : " hidden"}>${sparkleIcon}<span id="aiGenerateLabel">${esc(ai.generate)}</span></button>
        <button type="button" id="pickCommitMessage" class="quiet">${historyIcon}${esc(l10n.t("Use previous message…"))}</button>
      </div>
      <textarea id="message" rows="6" placeholder="${esc(l10n.t("Describe the changes"))}" aria-describedby="shortcut"></textarea>
      <div id="historyChoice" hidden>
        <span id="candidateLabel" data-history="${esc(l10n.t("Previous commit message"))}" data-restore="${esc(l10n.t("Earlier draft"))}" data-ai="${esc(ai.aiCandidate)}"></span>
        <pre id="candidate" tabindex="0" aria-labelledby="candidateLabel"></pre>
      </div>
      <div id="draftActions" class="choices" role="group" aria-labelledby="question" hidden>
        <span id="question" data-history="${esc(l10n.t("Replace your draft with this commit message?"))}" data-restore="${esc(l10n.t("Replace the current text with your earlier draft?"))}" data-ai="${esc(ai.replaceQuestion)}"></span>
        <button type="button" id="replaceDraft" data-history="${esc(l10n.t("Replace my draft"))}">${esc(l10n.t("Replace my draft"))}</button>
        <button type="button" id="keepDraft">${esc(l10n.t("Keep my draft"))}</button>
      </div>
      <div id="aiStatus" class="ai-status" data-kind="idle" hidden>
        <span id="aiSpinner" class="ai-spinner" aria-hidden="true" hidden></span>
        <span id="aiStatusText" role="status" aria-live="polite"></span>
        <button type="button" id="aiStop" class="quiet" title="${esc(ai.stopTitle)}" hidden>${esc(ai.stop)}</button>
        <button type="button" id="aiRetry" class="quiet" hidden>${esc(ai.retry)}</button>
        <button type="button" id="aiSettings" class="quiet" hidden>${esc(ai.openSettings)}</button>
        <span id="aiNotice" class="ai-notice" hidden></span>
      </div>
    </section>
    <header class="targets">
      <h2 id="targetsHeading">${count ? `${esc(copies)} · ${esc(pathCount(count))}` : esc(l10n.t("There are no changes to commit."))}</h2>
      ${count ? `<span class="status">${esc(scope)}</span>` : ""}
      ${canFind ? renderPathFinder() : ""}
      ${groups.length > 1 ? `<p>${esc(l10n.t("Each working copy is committed separately. Some commits may succeed even if others fail."))}</p>` : ""}
    </header>
    <div class="list" role="region" aria-labelledby="targetsHeading" tabindex="0" ${count ? "" : "hidden"}>${groups.map(group => renderGroup(group, groups.length > 1)).join("\n")}</div>
    <div class="actions">
      <kbd id="shortcut">${shortcut}</kbd>
      <button id="cancel" type="button">${esc(l10n.t("Cancel"))}</button>
      <button id="commit" class="primary" type="button" ${count ? "" : "disabled"}>${esc(l10n.t("Commit {0}", pathCount(count)))}</button>
    </div>
  </form>
  <script nonce="${nonce}">
    const initialMessage = ${toScriptJson(message ?? "")};
    const commitAiTexts = ${toScriptJson(ai)};
    const commitAiInitial = ${toScriptJson({
      enabled: aiEnabled && count > 0,
      modelName: options.modelName ?? ""
    })};
    ${canFind ? webviewScript("path-highlight") : ""}
    ${webviewScript("commit-message")}
  </script>
</body>
</html>`;
}
