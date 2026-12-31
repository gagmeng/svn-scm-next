"use strict";

import { env, l10n } from "vscode";
import { escapeHtml as esc, toScriptJson, webviewScript } from "../webview";

/**
 * Inline 16x16 stroked SVG icons, same stroke language as the log table
 * toolbar and the AI settings panel (currentColor, no emoji).
 */
export const ANALYSIS_ICONS: Record<string, string> = {
  sparkle:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/></svg>',
  chat: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v7.5h-5.2L5 13.5V11H2.5z"/><path d="M5 6.5h6M5 8.5h4"/></svg>',
  stop: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.4"/></svg>',
  retry:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 0 1 8.6-3.5L13 6"/><path d="M13 2.5V6H9.5"/><path d="M13 8a5 5 0 0 1-8.6 3.5L3 10"/><path d="M3 13.5V10h3.5"/></svg>',
  copy: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.3"/><path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7"/></svg>',
  export:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.5M5 7.2L8 10.2l3-3"/><path d="M3 11.5v1.3a.7.7 0 0 0 .7.7h8.6a.7.7 0 0 0 .7-.7v-1.3"/></svg>',
  settings:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h5M10.5 4.5h3M2.5 8h1.6M7 8h6.5M2.5 11.5h5.8M11 11.5h2.5"/><circle cx="9" cy="4.5" r="1.4"/><circle cx="5.6" cy="8" r="1.4"/><circle cx="9.7" cy="11.5" r="1.4"/></svg>',
  send: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 8L13.8 2.7 10.4 13.5 7.9 9.1z"/><path d="M7.9 9.1l5.9-6.4"/></svg>',
  alert:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.3l6 10.7H2z"/><path d="M8 6.3v2.9M8 11.3v.1"/></svg>',
  check:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.6"/></svg>',
  user: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="5.3" r="2.6"/><path d="M2.8 13.6c.6-2.5 2.6-3.9 5.2-3.9s4.6 1.4 5.2 3.9"/></svg>'
};

/** Everything the analysis page needs, localized on the host. */
export interface IAnalysisStrings {
  readonly title: string;
  readonly askingModel: string;
  readonly stopped: string;
  readonly requestFailed: string;
  readonly openSettings: string;
  readonly retry: string;
  readonly stop: string;
  readonly copy: string;
  readonly copied: string;
  readonly copyFailed: string;
  readonly exportDoc: string;
  readonly exported: string;
  readonly exportFailed: string;
  readonly followUpPlaceholder: string;
  readonly followUpLabel: string;
  readonly send: string;
  readonly working: string;
  readonly you: string;
  readonly assistant: string;
  readonly model: string;
  readonly noModel: string;
  readonly truncated: string;
  readonly binarySkipped: string;
  readonly diffHeading: string;
  readonly showDiff: string;
  readonly hideDiff: string;
  readonly emptyAnswer: string;
  readonly cancelledNotice: string;
  readonly questionLabel: string;
  readonly revision: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
  readonly changes: string;
  readonly ctxRevision: string;
  readonly ctxFile: string;
  readonly ctxRange: string;
  readonly ctxQuestion: string;
  readonly modelSettingsHint: string;
  readonly loadingContext: string;
  readonly copyUserQuestion: string;
}

export function getAnalysisStrings(): IAnalysisStrings {
  return {
    title: l10n.t("SVN: AI Analysis"),
    askingModel: l10n.t("Asking {0}…"),
    stopped: l10n.t("Stopped by user"),
    requestFailed: l10n.t("The request failed"),
    openSettings: l10n.t("Open AI Model Settings"),
    retry: l10n.t("Retry"),
    stop: l10n.t("Stop"),
    copy: l10n.t("Copy"),
    copied: l10n.t("Copied"),
    copyFailed: l10n.t("Copy failed"),
    exportDoc: l10n.t("Export Markdown"),
    exported: l10n.t("Exported"),
    exportFailed: l10n.t("Export failed"),
    followUpPlaceholder: l10n.t("Ask a follow-up question…"),
    followUpLabel: l10n.t("Follow-up question"),
    send: l10n.t("Send"),
    working: l10n.t("Generating…"),
    you: l10n.t("You"),
    assistant: l10n.t("Assistant"),
    model: l10n.t("Model"),
    noModel: l10n.t("Auto select"),
    truncated: l10n.t(
      "The diff was long: only the head and the tail were sent to the model."
    ),
    binarySkipped: l10n.t("Binary files were skipped: {0}"),
    diffHeading: l10n.t("Context sent to the model"),
    showDiff: l10n.t("Show the prepared diff"),
    hideDiff: l10n.t("Hide the prepared diff"),
    emptyAnswer: l10n.t("No text returned."),
    cancelledNotice: l10n.t("Cancelled."),
    questionLabel: l10n.t("Question"),
    revision: l10n.t("Revision"),
    author: l10n.t("Author"),
    date: l10n.t("Date"),
    message: l10n.t("Message"),
    changes: l10n.t("Changes"),
    ctxRevision: l10n.t("Revision"),
    ctxFile: l10n.t("File"),
    ctxRange: l10n.t("Revision range"),
    ctxQuestion: l10n.t("Question"),
    modelSettingsHint: l10n.t(
      "No language model is configured yet. Open AI Model Settings to add a custom model or enable a built-in one."
    ),
    loadingContext: l10n.t("Preparing the change context…"),
    copyUserQuestion: l10n.t("Copy question")
  };
}

/** The host-side description of the session, posted to the page. */
export interface IAnalysisSessionState {
  readonly kind: "revision" | "file" | "range" | "ask";
  readonly label: string;
  readonly chips: readonly string[];
  readonly diff: string;
  readonly truncated: boolean;
  readonly skippedBinary: readonly string[];
  readonly meta: Readonly<{
    revision: string;
    author?: string;
    date?: string;
    message?: string;
    from?: string;
    to?: string;
    path?: string;
    action?: string;
    question?: string;
  }>;
  readonly modelName?: string;
  readonly busy: boolean;
  readonly turns: readonly IAnalysisTurnView[];
  readonly notice?: string;
  readonly error?: string;
  readonly configError?: boolean;
}

/** One turn of the conversation, as the page renders it. */
export interface IAnalysisTurnView {
  readonly role: "user" | "assistant";
  readonly text: string;
  /** The preset or follow-up question label shown above a user turn. */
  readonly preset?: string;
  /** Model label recorded when the assistant turn was produced. */
  readonly model?: string;
  readonly status: "streaming" | "done" | "stopped" | "error";
  readonly error?: string;
  readonly configError?: boolean;
}

/**
 * The analysis page. CSP allows only the extension's own stylesheet and one
 * nonce'd inline script; the page itself only renders — every model call runs
 * in the host, so closing the sidebar log table never interrupts a request.
 */
export function renderAiAnalysisHtml(options: {
  nonce: string;
  cspSource: string;
  styleUri: string;
}): string {
  const { nonce, cspSource, styleUri } = options;
  const strings = getAnalysisStrings();
  const title = esc(strings.title);
  return `<!DOCTYPE html>
<html lang="${esc(env.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${esc(cspSource)}; script-src 'nonce-${nonce}'; form-action 'none';">
  <title>${title}</title>
  <link rel="stylesheet" href="${esc(styleUri)}">
</head>
<body>
  <div id="app" class="analysis">
    <header class="analysis-header">
      <div class="title-row">
        <span class="brand-mark" aria-hidden="true">${ANALYSIS_ICONS.sparkle}</span>
        <h1 id="pageTitle">${title}</h1>
        <span class="spacer"></span>
        <span id="modelChip" class="model-chip" hidden></span>
        <button type="button" id="settingsButton" class="quiet icon-button" hidden></button>
      </div>
      <div id="contextRow" class="context-row" hidden>
        <div id="contextChips" class="context-chips" role="list"></div>
        <p id="contextLabel" class="context-label"></p>
      </div>
      <div id="metaRow" class="meta-row" hidden></div>
      <p id="notice" class="notice" role="status" hidden></p>
      <p id="loadingNotice" class="notice" role="status">${esc(strings.loadingContext)}</p>
    </header>

    <main id="transcript" class="transcript" aria-live="polite"></main>

    <div id="contextPanel" class="context-panel" hidden>
      <button type="button" id="contextToggle" class="quiet small" aria-expanded="false" aria-controls="contextDiff"></button>
      <pre id="contextDiff" class="context-diff" tabindex="0" hidden></pre>
    </div>

    <div id="errorBanner" class="error-banner" role="alert" hidden>
      <span id="errorIcon" class="error-icon" aria-hidden="true"></span>
      <div class="error-copy">
        <p id="errorText"></p>
        <div class="error-actions">
          <button type="button" id="errorRetry" class="secondary small" hidden></button>
          <button type="button" id="errorSettings" class="secondary small" hidden></button>
        </div>
      </div>
    </div>

    <footer class="composer">
      <label for="followUp" class="sr-only" id="followUpLabelEl"></label>
      <div class="input-box">
        <span id="composerIcon" class="composer-icon" aria-hidden="true"></span>
        <textarea id="followUp" rows="2"></textarea>
      </div>
      <div class="composer-actions">
        <span id="composerHint" class="status"></span>
        <button type="button" id="stopButton" class="secondary small danger" hidden></button>
        <button type="button" id="copyButton" class="secondary small"></button>
        <button type="button" id="exportButton" class="secondary small"></button>
        <button type="button" id="sendButton" class="primary small"></button>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}">
    const analysisTexts = ${toScriptJson(strings)};
    const analysisIcons = ${toScriptJson(ANALYSIS_ICONS)};
    ${webviewScript("ai-analysis")}
  </script>
</body>
</html>`;
}
