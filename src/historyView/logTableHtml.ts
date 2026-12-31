import { env, l10n } from "vscode";
import { escapeHtml, toScriptJson, webviewScript } from "../webview";
import { logTableScript } from "./logTableScript";

/**
 * Strings the table view needs, resolved in the extension host where the
 * `l10n` bundle is loaded. The webview itself has no access to it.
 */
export interface ILogTableStrings {
  readonly title: string;
  readonly source: string;
  readonly refresh: string;
  /** Toolbar button: add a log source (a URL, `^/path`, or a local path). */
  readonly addSource: string;
  /** Toolbar button: remove the active user-added source. */
  readonly removeSource: string;
  readonly filter: string;
  readonly filterPlaceholder: string;
  readonly filterHelp: string;
  readonly filterHint: string;
  readonly filtered: string;
  readonly clearFilter: string;
  readonly more: string;
  readonly compare: string;
  readonly compareShort: string;
  readonly hidden: string;
  readonly fullMessage: string;
  readonly resize: string;
  readonly hideFiles: string;
  readonly showFiles: string;
  readonly ascending: string;
  readonly descending: string;
  readonly loading: string;
  readonly empty: string;
  readonly needExpand: string;
  readonly loadMore: string;
  readonly allLoaded: string;
  readonly noMatches: string;
  readonly loadingMore: string;
  readonly loadAll: string;
  /** Shown on the "load all" button while a walk is running: it becomes cancel. */
  readonly cancelLoading: string;
  readonly revision: string;
  readonly revisionActions: string;
  readonly author: string;
  readonly date: string;
  readonly message: string;
  readonly files: string;
  readonly changedFiles: string;
  readonly noFiles: string;
  readonly blankMessage: string;
  readonly showChanges: string;
  readonly undoRevision: string;
  readonly updateTo: string;
  readonly copyRevision: string;
  readonly copyMessage: string;
  readonly openFileLocal: string;
  readonly openFileRemote: string;
  readonly compareWith: string;
  readonly revertFileTo: string;
  readonly baseMarker: string;
  readonly baseMarkerHint: string;
  readonly rowCount: string;
  readonly retry: string;
  readonly results: string;
  readonly actions: Record<string, string>;
  readonly custom: string;
  readonly revisions: string;
  /** "Compare with r{0}" — the pair menu entry once an anchor is pinned. */
  readonly compareRevisionWith: string;
  readonly comparePickFrom: string;
  readonly compareAnchor: string;
  /** Persistent bar while an anchor is pinned: "Comparing from r{0}". */
  readonly compareFromLabel: string;
  /** Chip suffix when the pinned revision is filtered out of the visible rows. */
  readonly compareAnchorFiltered: string;
  /** aria-label/title of the chip's clear button. */
  readonly compareClear: string;
  readonly blameAtRevision: string;
  /** Row tooltip / aria-label parts for the added/deleted/modified counts. */
  readonly statsAdded: string;
  readonly statsDeleted: string;
  readonly statsModified: string;
  readonly statsUnavailable: string;
  readonly statsPending: string;
  readonly statsCoverage: string;
  readonly statsScope: string;
  readonly pathMatches: string;
  readonly jumpMatch: string;
  readonly pathMatch: string;
  /** Row context menu: heading of the AI group. */
  readonly aiGroup: string;
  readonly analyzeRevision: string;
  readonly reviewRevision: string;
  readonly purposeRevision: string;
  readonly testsRevision: string;
  readonly analyzeRange: string;
  readonly analyzeFile: string;
  readonly askAi: string;
  /** Lightweight ask popover shown next to the row before sending. */
  readonly askTitle: string;
  readonly askPlaceholder: string;
  readonly askSend: string;
  readonly askCancel: string;
  /** Suggestion chips under the question field. */
  readonly askSuggestReview: string;
  readonly askSuggestRisks: string;
  readonly askSuggestTests: string;
  readonly askSuggestSimplify: string;
}

export function getLogTableStrings(): ILogTableStrings {
  return {
    title: l10n.t("SVN Log"),
    source: l10n.t("Source"),
    refresh: l10n.t("Refresh"),
    addSource: l10n.t("Add log source"),
    removeSource: l10n.t("Remove log source"),
    filter: l10n.t("Filter"),
    filterPlaceholder: l10n.t("Filter loaded revisions…"),
    filterHelp: l10n.t("Filter syntax"),
    filterHint: l10n.t(
      "Search loaded revisions by number, author or message. Combine fields with spaces: author:lin path:src date:2026-12-25"
    ),
    filtered: l10n.t("Filtered"),
    clearFilter: l10n.t("Clear filter"),
    more: l10n.t("More actions"),
    compare: l10n.t("Compare from here"),
    compareShort: l10n.t("Compare with r{0}"),
    hidden: l10n.t("Hidden"),
    fullMessage: l10n.t("Revision details"),
    resize: l10n.t("Resize the changed paths pane"),
    hideFiles: l10n.t("Hide changed paths"),
    showFiles: l10n.t("Show changed paths"),
    ascending: l10n.t("Ascending"),
    descending: l10n.t("Descending"),
    loading: l10n.t("Loading log…"),
    empty: l10n.t("No revisions loaded yet."),
    needExpand: l10n.t(
      "No log source to show. Add one with “Add log source”, or open a repository."
    ),
    loadMore: l10n.t("Load more revisions"),
    allLoaded: l10n.t("All revisions loaded"),
    noMatches: l10n.t("No loaded revision matches the filter."),
    loadingMore: l10n.t("Loading older revisions…"),
    loadAll: l10n.t("Load all revisions"),
    cancelLoading: l10n.t("Cancel loading"),
    revision: l10n.t("Revision"),
    revisionActions: l10n.t("Actions for r{0}"),
    author: l10n.t("Author"),
    date: l10n.t("Date"),
    message: l10n.t("Message"),
    files: l10n.t("Files"),
    changedFiles: l10n.t("Files changed in r{0}"),
    noFiles: l10n.t("No path information for this revision."),
    blankMessage: l10n.t("<blank>"),
    showChanges: l10n.t("Show changes"),
    undoRevision: l10n.t("Undo this revision"),
    updateTo: l10n.t("Update to this revision"),
    copyRevision: l10n.t("Copy revision number"),
    copyMessage: l10n.t("Copy commit message"),
    openFileLocal: l10n.t("Open local file"),
    openFileRemote: l10n.t("Open file at this revision"),
    compareWith: l10n.t("Compare with revision…"),
    revertFileTo: l10n.t("Revert file to this revision"),
    baseMarker: l10n.t("BASE"),
    baseMarkerHint: l10n.t(
      "Entries above this line do not exist in the working copy."
    ),
    rowCount: l10n.t("{0} revisions"),
    retry: l10n.t("Retry"),
    results: l10n.t("{0} of {1}"),
    actions: {
      A: l10n.t("Added"),
      D: l10n.t("Deleted"),
      M: l10n.t("Modified"),
      R: l10n.t("Replaced")
    },
    custom: l10n.t("Custom source"),
    revisions: l10n.t("Revisions"),
    compareRevisionWith: l10n.t("Compare with r{0}"),
    comparePickFrom: l10n.t("Compare with another revision"),
    compareAnchor: l10n.t(
      "Compare anchor: click another revision to compare, Ctrl/Cmd-click to clear"
    ),
    compareFromLabel: l10n.t(
      "Comparing from r{0} — click another revision to diff the pair"
    ),
    compareAnchorFiltered: l10n.t("hidden by the current filter"),
    compareClear: l10n.t("Clear the comparison anchor"),
    blameAtRevision: l10n.t("Blame at this revision"),
    statsAdded: l10n.t("{0} lines added"),
    statsDeleted: l10n.t("{0} lines deleted"),
    statsModified: l10n.t("{0} lines modified"),
    statsUnavailable: l10n.t("Line statistics unavailable"),
    statsPending: l10n.t("Counting lines…"),
    statsCoverage: l10n.t("{0}/{1} paths counted"),
    statsScope: l10n.t("Totals include only {0} of {1} paths."),
    pathMatches: l10n.t("Matching paths: {0}"),
    jumpMatch: l10n.t("Jump to the next matching path"),
    pathMatch: l10n.t("Matches path filter"),
    aiGroup: l10n.t("AI"),
    analyzeRevision: l10n.t("Analyze this revision"),
    reviewRevision: l10n.t("Review this change"),
    purposeRevision: l10n.t("Explain the change's purpose"),
    testsRevision: l10n.t("Suggest tests for this change"),
    analyzeRange: l10n.t("Analyze r{0}..r{1}"),
    analyzeFile: l10n.t("Analyze this file change"),
    askAi: l10n.t("Ask AI…"),
    askTitle: l10n.t("Ask AI about this change"),
    askPlaceholder: l10n.t("Ask a question about this change…"),
    askSend: l10n.t("Send"),
    askCancel: l10n.t("Cancel"),
    askSuggestReview: l10n.t("What should I check in this change?"),
    askSuggestRisks: l10n.t("What risks does this change introduce?"),
    askSuggestTests: l10n.t("Which tests should cover this change?"),
    askSuggestSimplify: l10n.t("Can this change be simplified?")
  };
}

export function renderLogTableHtml(options: {
  nonce: string;
  cspSource: string;
  strings: ILogTableStrings;
  styleUri: string;
  sidebar?: boolean;
}): string {
  const { nonce, cspSource, strings } = options;
  const searchIcon = `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.7"/><path d="M10 10l4 4"/></svg>`;

  return `<!DOCTYPE html>
<html lang="${escapeHtml(env.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escapeHtml(cspSource)}; script-src 'nonce-${nonce}';">
  <title>${escapeHtml(strings.title)}</title>
  <link rel="stylesheet" href="${escapeHtml(options.styleUri)}">
</head>
<body class="${options.sidebar ? "sidebar" : "editor"}">
  <div class="toolbar">
    <div class="source-group">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M2.5 12V3a1.5 1.5 0 0 1 1.5-1.5h9.5v12H10M5 13.5H4a1.5 1.5 0 0 1 0-3h9M5.5 2v8M7 12v3l1-1 1 1v-3"/></svg>
      <select id="source" aria-label="${escapeHtml(strings.source)}"></select>
      <button id="addSource" class="quiet icon-button" title="${escapeHtml(strings.addSource)}" aria-label="${escapeHtml(strings.addSource)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg></button>
      <button id="removeSource" class="quiet icon-button" title="${escapeHtml(strings.removeSource)}" aria-label="${escapeHtml(strings.removeSource)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 8h10"/></svg></button>
      <button id="refresh" class="quiet icon-button" title="${escapeHtml(strings.refresh)}" aria-label="${escapeHtml(strings.refresh)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3 8C3 5.23858 5.23858 3 8 3C9.63527 3 11.0878 3.78495 12.0005 5H10C9.72386 5 9.5 5.22386 9.5 5.5C9.5 5.77614 9.72386 6 10 6H12.8904C12.8973 6.00014 12.9041 6.00014 12.911 6H13C13.2761 6 13.5 5.77614 13.5 5.5V2.5C13.5 2.22386 13.2761 2 13 2C12.7239 2 12.5 2.22386 12.5 2.5V4.03138C11.4009 2.78613 9.79253 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14C11.1301 14 13.6999 11.6035 13.9756 8.54488C14.0003 8.26985 13.7975 8.0268 13.5225 8.00202C13.2474 7.97723 13.0044 8.1801 12.9796 8.45512C12.75 11.003 10.6079 13 8 13C5.23858 13 3 10.7614 3 8Z"/></svg></button>
    </div>
    <button class="quiet compact" id="find" aria-label="${escapeHtml(strings.filter)}" title="${escapeHtml(strings.filter)}" aria-expanded="false" aria-controls="filter">
      ${searchIcon}
      <span id="filtered" class="filter-count" aria-hidden="true" hidden></span>
    </button>
    <div class="search">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.7"/><path d="M10 10l4 4"/></svg>
      <input id="filter" type="search" placeholder="${escapeHtml(strings.filterPlaceholder)}" aria-label="${escapeHtml(strings.filterPlaceholder)}" aria-describedby="filterHint">
      <button id="filterHelp" class="quiet icon-button" aria-controls="filterHint" aria-expanded="false" aria-label="${escapeHtml(strings.filterHelp)}" title="${escapeHtml(strings.filterHelp)}">?</button>
    </div>
    <span id="status" role="status" class="status"></span>
    <button id="compare" class="quiet" title="${escapeHtml(strings.compare)}" aria-label="${escapeHtml(strings.compare)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M2 5h11l-3-3M14 11H3l3 3"/></svg><span>${escapeHtml(strings.compare)}</span></button>
    <button class="quiet" id="switchPane" aria-controls="files" aria-expanded="false"></button>
    <button class="quiet compact icon-button" id="more" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(strings.more)}" title="${escapeHtml(strings.more)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="13" cy="8" r="1.3"/></svg></button>
    <div id="filterHint" hidden>${escapeHtml(strings.filterHint)}</div>
  </div>
  <div class="compare-bar" id="compareBar" hidden>
    <span id="compareBarLabel" class="ellipsis" role="status"></span>
    <button id="compareFind" class="quiet compact" aria-controls="filter" aria-expanded="false" aria-label="${escapeHtml(strings.filter)}">
      ${searchIcon}<span class="filter-label">${escapeHtml(strings.filter)}</span>
      <span class="filter-count" aria-hidden="true" hidden></span>
    </button>
    <button id="compareBarClear" class="quiet icon-button" title="${escapeHtml(strings.compareClear)}" aria-label="${escapeHtml(strings.compareClear)}"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
  </div>
  <div class="split">
    <div class="commits" id="commits">
      <div class="placeholder" id="commitsPlaceholder" role="status"></div>
      <button id="emptyAction" class="quiet" hidden></button>
      <table id="commitsTable" tabindex="0" role="grid" aria-label="${escapeHtml(strings.title)}" hidden>
        <thead>
          <tr>
            <th scope="col" tabindex="0" data-sort="revision" class="num">${escapeHtml(strings.revision)}</th>
            <th scope="col" tabindex="0" data-sort="message">${escapeHtml(strings.message)}</th>
            <th scope="col" tabindex="0" data-sort="date">${escapeHtml(strings.date)}</th>
            <th scope="col" tabindex="0" data-sort="author">${escapeHtml(strings.author)}</th>
          </tr>
        </thead>
        <tbody id="commitsBody"></tbody>
      </table>
      <div class="load-sentinel" id="loadSentinel" hidden></div>
    </div>

    <div id="divider" role="separator" aria-orientation="horizontal" aria-controls="files" aria-label="${escapeHtml(strings.resize)}" aria-valuemin="20" aria-valuemax="70" aria-valuenow="40" tabindex="0" hidden></div>
    <div class="files" id="files" hidden>
      <div class="files-header">
        <div class="files-heading">
          <button id="messageButton" class="quiet" aria-controls="details" aria-expanded="false" title="${escapeHtml(strings.fullMessage)}"><span id="filesHeader">${escapeHtml(strings.files)}</span></button>
          <span id="fileCount" class="count"></span>
          <button type="button" id="jumpMatch" class="quiet" aria-controls="filesBody" title="${escapeHtml(strings.jumpMatch)}" hidden></button>
        </div>
        <span id="filesTotal" role="group"></span>
      </div>
      <div id="details" tabindex="0" aria-label="${escapeHtml(strings.fullMessage)}" role="region" hidden>
        <div id="metadata" class="status"></div>
        <div id="messageText"></div>
        <div id="fullPath" class="status"></div>
      </div>
      <div class="files-body" id="filesBody" role="listbox" tabindex="0" aria-labelledby="filesHeader"></div>
    </div>
  </div>
  <div class="footer" id="footer">
    <button id="loadMore" class="quiet" hidden></button>
    <button id="loadAll" class="quiet" hidden></button>
    <span id="loadMoreHint" role="status" class="status"></span>
    <button id="retry" hidden>${escapeHtml(strings.retry)}</button>
  </div>

  <div class="menu" id="menu" role="menu"></div>
  <div class="ask-popover" id="askPopover" role="dialog" aria-modal="false" hidden>
    <div class="ask-head">
      <span class="ask-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v7.5h-5.2L5 13.5V11H2.5z"/><path d="M5 6.5h6M5 8.5h4"/></svg></span>
      <span id="askTitle" class="ask-title"></span>
      <span class="spacer"></span>
      <button type="button" id="askClose" class="quiet icon-button" aria-label="${escapeHtml(strings.askCancel)}" title="${escapeHtml(strings.askCancel)}"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
    </div>
    <div id="askContext" class="ask-context" role="list"></div>
    <div id="askSuggest" class="ask-suggest" role="group"></div>
    <textarea id="askInput" rows="3" aria-labelledby="askTitle"></textarea>
    <div class="ask-actions">
      <span id="askHint" class="status"></span>
      <button type="button" id="askCancel" class="quiet small">${escapeHtml(strings.askCancel)}</button>
      <button type="button" id="askSend" class="primary small">${escapeHtml(strings.askSend)}</button>
    </div>
  </div>

  <script nonce="${nonce}">${webviewScript("path-highlight")}
${logTableScript(toScriptJson(strings))}</script>
</body>
</html>`;
}
