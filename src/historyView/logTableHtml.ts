import { env, l10n } from "vscode";

/**
 * Strings the table view needs, resolved in the extension host where the
 * `l10n` bundle is loaded. The webview itself has no access to it.
 */
export interface ILogTableStrings {
  readonly title: string;
  readonly source: string;
  readonly refresh: string;
  readonly filter: string;
  readonly filterPlaceholder: string;
  readonly loading: string;
  readonly empty: string;
  readonly needExpand: string;
  readonly loadMore: string;
  readonly allLoaded: string;
  readonly noMatches: string;
  readonly loadingMore: string;
  readonly loadAll: string;
  readonly revision: string;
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
}

export function getLogTableStrings(): ILogTableStrings {
  return {
    title: l10n.t("SVN Log (table)"),
    source: l10n.t("Source"),
    refresh: l10n.t("Refresh"),
    filter: l10n.t("Filter"),
    filterPlaceholder: l10n.t("Filter by revision, author or message"),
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
    revision: l10n.t("Revision"),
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
    rowCount: l10n.t("{0} revisions")
  };
}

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

/**
 * Build the log table document.
 *
 * Everything variable is injected as JSON (escaped so `</script>` inside a
 * commit message cannot end the script element) or as escaped markup; commit
 * messages and file names are rendered with `textContent` in the script, never
 * with `innerHTML`, because both come from the repository and are as
 * untrusted as any other file content.
 *
 * `retainContextWhenHidden` is off in the panel, so the document must be able
 * to rebuild itself from a single `state` message — no incremental DOM patches
 * that assume a long-lived page.
 */
export function renderLogTableHtml(options: {
  nonce: string;
  cspSource: string;
  strings: ILogTableStrings;
}): string {
  const { nonce, cspSource, strings } = options;

  return `<!DOCTYPE html>
<html lang="${escapeHtml(documentLanguage())}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;">
  <title>${escapeHtml(strings.title)}</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
    }
    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
    }
    body {
      display: flex;
      flex-direction: column;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      overflow: hidden;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent));
      flex: 0 0 auto;
    }
    .toolbar label {
      white-space: nowrap;
      color: var(--vscode-descriptionForeground);
    }
    select, input[type="search"], button {
      font-family: inherit;
      font-size: inherit;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 2px;
      padding: 2px 6px;
    }
    select:focus, input[type="search"]:focus, button:focus {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    button {
      cursor: pointer;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    button:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    button.primary {
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    button.primary:hover {
      background: var(--vscode-button-hoverBackground);
    }
    /* The refresh button is an icon, not a glyph: an inline SVG keeps it sharp
       at any zoom and inherits the toolbar's foreground colour, where a text
       character depended on the font that happened to render it. */
    button.icon-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border-color: transparent;
      background: transparent;
      color: var(--vscode-foreground);
    }
    button.icon-button:hover {
      background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground));
    }
    button.icon-button svg {
      display: block;
    }
    /* While a query is running the icon turns, which is the only progress
       indication a refresh has: the button itself stays put so the toolbar
       does not shift between states. */
    button.icon-button.spinning svg {
      animation: icon-spin 1s linear infinite;
      transform-origin: 50% 50%;
    }
    @keyframes icon-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      button.icon-button.spinning svg {
        animation: none;
      }
    }
    #source { min-width: 220px; max-width: 44ch; }
    #filter { min-width: 180px; flex: 0 1 320px; }
    .spacer { flex: 1 1 auto; }
    .status {
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
    }

    .split {
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-height: 0;
    }

    .commits {
      flex: 3 1 0;
      min-height: 120px;
      overflow: auto;
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent));
    }

    table {
      border-collapse: separate;
      border-spacing: 0;
      width: 100%;
      /* Auto layout: each column is sized from what it holds, then capped by
         its max width below. A fixed layout cut every long message at a
         guessed column width; this keeps short columns short and only spends
         width where there is text to show. */
      table-layout: auto;
    }
    thead th {
      position: sticky;
      top: 0;
      z-index: 1;
      text-align: left;
      font-weight: 600;
      padding: 4px 8px;
      background: var(--vscode-editor-background);
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent));
      cursor: pointer;
      user-select: none;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    thead th:hover {
      background: var(--vscode-list-hoverBackground);
    }
    thead th .arrow {
      opacity: 0.85;
      margin-left: 4px;
    }
    tbody td {
      padding: 3px 8px;
      border-bottom: 1px solid transparent;
      /* One line by default. A date or a revision number has a fixed shape,
         and letting those break produced a five-line "2026/12/14 08:49" once
         the column got tight. Only the free-text columns below wrap. */
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      vertical-align: top;
    }
    /* The two free-text cells hold a block that wraps at its cap (see the
       .clamp-* rules below), so the cell itself is told not to clip it. */
    tbody td.cell-message,
    tbody td.cell-author {
      overflow: visible;
    }
    tbody tr {
      cursor: default;
    }
    tbody tr:hover {
      background: var(--vscode-list-hoverBackground);
    }
    tbody tr.selected {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
    }
    tbody tr.selected td {
      color: inherit;
    }
    /* Column widths, in a table with auto layout.

       Revision and date hold fixed-shape text: they take exactly what they
       need ("width: 1%" is the auto-layout idiom for that) and are never
       squeezed. Message absorbs all the leftover width ("width: 100%") and
       wraps at whatever width the column actually has; the author sits beside
       it, capped so a long name cannot eat into the message.

       The message has no cap of its own. A fixed 70ch cap left a message that
       was wider than 70ch wrapping inside a column several times that wide —
       the text stopped at the cap while the column carried on to the date
       column, leaving a dead stretch of blank space on every row. A Chinese
       message makes it plain: each CJK character is about two "ch" units, so 70ch
       holds only ~35 of them and typical commit messages wrapped almost
       immediately. Wrapping belongs to the column, not to a number. */
    thead th[data-sort="revision"],
    tbody td.cell-revision,
    thead th[data-sort="date"],
    tbody td.cell-date {
      width: 1%;
      white-space: nowrap;
    }
    /* The author column is sized by its content, but bounded: a typical
       account name fits on one line, and anything longer wraps rather than
       pushing the message narrower. */
    thead th[data-sort="author"],
    tbody td.cell-author {
      width: 1%;
    }
    thead th[data-sort="message"],
    tbody td.cell-message {
      width: 100%;
      min-width: 18ch;
    }
    /* The wrapping blocks stretch to the cell that holds them: the cell sets
       the width (auto layout sizes it from the table), and the block fills it
       and lets the words wrap there. */
    tbody td > .clamp-message {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    /* The author is the exception: its column is content-sized, so a single
       very long account name would otherwise widen it without bound. */
    tbody td > .clamp-author {
      min-width: 10ch;
      max-width: 24ch;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .muted { color: var(--vscode-descriptionForeground); }
    tr.selected .muted { color: inherit; opacity: 0.85; }

    tr.base-marker td {
      color: var(--vscode-descriptionForeground);
      font-style: italic;
      border-top: 1px dashed var(--vscode-panel-border, var(--vscode-contrastBorder, currentColor));
      border-bottom: 1px dashed var(--vscode-panel-border, var(--vscode-contrastBorder, currentColor));
      cursor: help;
    }

    .files {
      flex: 2 1 0;
      min-height: 80px;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .files-header {
      padding: 4px 10px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent));
      flex: 0 0 auto;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .files-body {
      flex: 1 1 auto;
      overflow: auto;
    }
    .file-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 10px;
      cursor: default;
      white-space: nowrap;
    }
    .file-row:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .file-row.selected {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
    }
    .file-row .action {
      flex: 0 0 auto;
      width: 1.4em;
      text-align: center;
      font-weight: 700;
    }
    .action-A { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
    .action-D { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
    .action-M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
    .action-R { color: var(--vscode-gitDecoration-renamedResourceForeground, #73c991); }
    .file-row.selected .action { color: inherit; }
    .file-row .name { flex: 0 0 auto; }
    .file-row .dir {
      flex: 1 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
      color: var(--vscode-descriptionForeground);
      direction: rtl;
      text-align: left;
    }
    .file-row.selected .dir { color: inherit; opacity: 0.85; }

    .footer {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 5px 10px;
      border-top: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent));
    }

    .placeholder {
      padding: 18px 14px;
      color: var(--vscode-descriptionForeground);
    }
    /* Marks the end of the commit list. When it scrolls into view the next
       page is requested, so a long log can be read by scrolling rather than
       by clicking a button at every page boundary. It is a spacer rather than
       a sentinel with text: "loading" is reported in the footer, which is
       outside the scrolling area and always readable. */
    .load-sentinel {
      height: 1px;
    }

    .menu {
      position: fixed;
      z-index: 10;
      min-width: 220px;
      padding: 4px 0;
      background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border, transparent));
      box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,0.3));
      display: none;
    }
    .menu.open { display: block; }
    .menu .item {
      padding: 4px 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .menu .item:hover {
      background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground));
      color: var(--vscode-menu-selectionForeground, inherit);
    }
    .menu .separator {
      height: 1px;
      margin: 4px 0;
      background: var(--vscode-menu-separatorBackground, var(--vscode-panel-border, transparent));
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <label for="source">${escapeHtml(strings.source)}</label>
    <select id="source"></select>
    <button id="refresh" class="icon-button" title="${escapeHtml(strings.refresh)}" aria-label="${escapeHtml(strings.refresh)}"><svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3 8C3 5.23858 5.23858 3 8 3C9.63527 3 11.0878 3.78495 12.0005 5H10C9.72386 5 9.5 5.22386 9.5 5.5C9.5 5.77614 9.72386 6 10 6H12.8904C12.8973 6.00014 12.9041 6.00014 12.911 6H13C13.2761 6 13.5 5.77614 13.5 5.5V2.5C13.5 2.22386 13.2761 2 13 2C12.7239 2 12.5 2.22386 12.5 2.5V4.03138C11.4009 2.78613 9.79253 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14C11.1301 14 13.6999 11.6035 13.9756 8.54488C14.0003 8.26985 13.7975 8.0268 13.5225 8.00202C13.2474 7.97723 13.0044 8.1801 12.9796 8.45512C12.75 11.003 10.6079 13 8 13C5.23858 13 3 10.7614 3 8Z"/></svg></button>
    <input id="filter" type="search" placeholder="${escapeHtml(strings.filterPlaceholder)}" aria-label="${escapeHtml(strings.filter)}">
    <span class="spacer"></span>
    <span id="status" class="status"></span>
  </div>

  <div class="split">
    <div class="commits" id="commits" tabindex="0">
      <div class="placeholder" id="commitsPlaceholder"></div>
      <table id="commitsTable" hidden>
        <thead>
          <tr>
            <th data-sort="revision" class="num">${escapeHtml(strings.revision)}</th>
            <th data-sort="message">${escapeHtml(strings.message)}</th>
            <th data-sort="date">${escapeHtml(strings.date)}</th>
            <th data-sort="author">${escapeHtml(strings.author)}</th>
          </tr>
        </thead>
        <tbody id="commitsBody"></tbody>
      </table>
      <div class="load-sentinel" id="loadSentinel" hidden></div>
    </div>

    <div class="files">
      <div class="files-header" id="filesHeader">${escapeHtml(strings.files)}</div>
      <div class="files-body" id="filesBody"></div>
    </div>
  </div>

  <div class="footer">
    <button id="loadMore" hidden></button>
    <button id="loadAll" hidden></button>
    <span id="loadMoreHint" class="status"></span>
  </div>

  <div class="menu" id="menu" role="menu"></div>

  <script nonce="${nonce}">
  (function () {
    const vscode = acquireVsCodeApi();
    const S = ${toScriptJson(strings)};

    const el = {
      source: document.getElementById("source"),
      refresh: document.getElementById("refresh"),
      filter: document.getElementById("filter"),
      status: document.getElementById("status"),
      commits: document.getElementById("commits"),
      commitsPlaceholder: document.getElementById("commitsPlaceholder"),
      commitsTable: document.getElementById("commitsTable"),
      commitsBody: document.getElementById("commitsBody"),
      filesHeader: document.getElementById("filesHeader"),
      filesBody: document.getElementById("filesBody"),
      loadMore: document.getElementById("loadMore"),
      loadAll: document.getElementById("loadAll"),
      loadMoreHint: document.getElementById("loadMoreHint"),
      loadSentinel: document.getElementById("loadSentinel"),
      menu: document.getElementById("menu")
    };

    // Mirrors the extension-side state message; kept whole so a redraw never
    // has to ask the extension for something it already sent.
    let state = {
      sources: [],
      activeKey: undefined,
      entries: [],
      paths: {},
      baseRevision: undefined,
      isComplete: true,
      loading: false,
      error: undefined
    };

    let sort = { column: "revision", ascending: false };
    let filterText = "";
    let selectedRevision = undefined;
    let selectedPath = undefined;

    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

    function formatDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) {
        return iso || "";
      }
      return d.toLocaleString(undefined, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      });
    }

    function formatRelative(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) {
        return "";
      }
      const diff = Date.now() - d.getTime();
      const abs = Math.abs(diff);
      const minute = 60000, hour = 60 * minute, day = 24 * hour;
      let value, unit;
      if (abs < minute) { value = 0; unit = "second"; }
      else if (abs < hour) { value = Math.round(diff / minute); unit = "minute"; }
      else if (abs < day) { value = Math.round(diff / hour); unit = "hour"; }
      else if (abs < 30 * day) { value = Math.round(diff / day); unit = "day"; }
      else if (abs < 365 * day) { value = Math.round(diff / (30 * day)); unit = "month"; }
      else { value = Math.round(diff / (365 * day)); unit = "year"; }
      try {
        return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-value, unit);
      } catch (e) {
        return "";
      }
    }

    function visibleEntries() {
      const needle = filterText.trim().toLowerCase();
      let rows = state.entries;
      if (needle) {
        rows = rows.filter(function (e) {
          return (
            String(e.revision).toLowerCase().indexOf(needle) !== -1 ||
            String(e.author || "").toLowerCase().indexOf(needle) !== -1 ||
            String(e.message || "").toLowerCase().indexOf(needle) !== -1
          );
        });
      }
      const dir = sort.ascending ? 1 : -1;
      const column = sort.column;
      return rows.slice().sort(function (a, b) {
        if (column === "revision") {
          return (Number(a.revision) - Number(b.revision)) * dir;
        }
        if (column === "date") {
          return (new Date(a.date).getTime() - new Date(b.date).getTime()) * dir;
        }
        const av = column === "author" ? a.author : a.message;
        const bv = column === "author" ? b.author : b.message;
        return collator.compare(String(av || ""), String(bv || "")) * dir;
      });
    }

    function setStatus() {
      el.status.textContent = state.loading
        ? S.loading
        : S.rowCount.replace("{0}", String(state.entries.length));
      // The refresh button's own progress: a query in flight spins the icon,
      // which is the standard way a toolbar shows work without moving.
      el.refresh.classList.toggle("spinning", Boolean(state.loading));
      el.refresh.disabled = Boolean(state.loading);
    }

    function renderSources() {
      el.source.textContent = "";
      if (state.sources.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = S.needExpand;
        el.source.appendChild(option);
        el.source.disabled = true;
        return;
      }
      el.source.disabled = false;
      state.sources.forEach(function (src) {
        const option = document.createElement("option");
        option.value = src.key;
        option.textContent = src.key + (src.userAdded ? " (*)" : "");
        option.selected = src.key === state.activeKey;
        el.source.appendChild(option);
      });
    }

    /**
     * The entry the last render started with, and the source it belonged to.
     *
     * A page that lands only *appends* rows, and rebuilding the list would
     * otherwise reset the scroll position on the very page boundary the user
     * is scrolling past. renderCommits() only keeps the position when the
     * top entry is unchanged, which is what "the page below grew" looks like:
     * switching sources or refreshing replaces the entries from the first
     * revision on and belongs back at the top.
     */
    let lastRenderKey;
    let lastRenderFirst;

    function renderCommits() {
      const rows = visibleEntries();
      const previousScrollTop = el.commits.scrollTop;
      const isAppend =
        lastRenderKey === state.activeKey &&
        lastRenderFirst !== undefined &&
        rows.length > 0 &&
        String(rows[0].revision) === String(lastRenderFirst);

      el.commitsBody.textContent = "";

      if (rows.length === 0) {
        el.commitsTable.hidden = true;
        el.commitsPlaceholder.hidden = false;
        el.commitsPlaceholder.textContent =
          state.loading && state.entries.length === 0
            ? S.loading
            : state.error
              ? state.error
              : state.sources.length === 0
                ? S.needExpand
                : filterText.trim()
                  ? S.noMatches
                  : S.empty;
        lastRenderKey = state.activeKey;
        lastRenderFirst = undefined;
        return;
      }

      el.commitsTable.hidden = false;
      el.commitsPlaceholder.hidden = true;

      const base = state.baseRevision;
      let markerDrawn = false;

      rows.forEach(function (entry) {
        if (
          !markerDrawn &&
          base !== undefined &&
          Number(entry.revision) <= base &&
          Number(rows[0].revision) > base &&
          sort.column === "revision"
        ) {
          markerDrawn = true;
          const marker = document.createElement("tr");
          marker.className = "base-marker";
          marker.title = S.baseMarkerHint;
          const cell = document.createElement("td");
          cell.colSpan = 4;
          cell.textContent = S.baseMarker + " (r" + base + ")";
          marker.appendChild(cell);
          el.commitsBody.appendChild(marker);
        }

        const tr = document.createElement("tr");
        tr.dataset.revision = entry.revision;
        if (entry.revision === selectedRevision) {
          tr.className = "selected";
        }

        // Column order matches the header: Revision, Message, Date, Author.
        // Message sits next to the revision so the thing a log is read for is
        // visible without scanning past the metadata columns.
        const rev = document.createElement("td");
        rev.className = "num cell-revision";
        rev.textContent = "r" + entry.revision;

        const message = document.createElement("td");
        message.className = "cell-message";
        // The whole message, not its first line: the clamp block wraps it at
        // its max width, so a multi-line commit message is readable in the
        // table instead of forcing a hover on every row.
        const messageText = document.createElement("div");
        messageText.className = "clamp-message";
        messageText.textContent = entry.message || S.blankMessage;
        message.appendChild(messageText);

        const date = document.createElement("td");
        date.className = "cell-date";
        const rel = formatRelative(entry.date);
        date.textContent = formatDate(entry.date);
        if (rel) {
          date.title = rel;
        }

        const author = document.createElement("td");
        author.className = "cell-author";
        const authorText = document.createElement("div");
        authorText.className = "clamp-author";
        authorText.textContent = entry.author || "";
        authorText.title = entry.author || "";
        author.appendChild(authorText);

        tr.appendChild(rev);
        tr.appendChild(message);
        tr.appendChild(date);
        tr.appendChild(author);
        el.commitsBody.appendChild(tr);
      });

      const headers = el.commitsTable.querySelectorAll("thead th");
      headers.forEach(function (th) {
        const column = th.dataset.sort;
        const arrow = th.querySelector(".arrow");
        if (arrow) {
          arrow.remove();
        }
        if (column === sort.column) {
          const span = document.createElement("span");
          span.className = "arrow";
          span.textContent = sort.ascending ? "\\u25B2" : "\\u25BC";
          th.appendChild(span);
        }
      });

      // Appending a page must not jump the list back to the top: the user is
      // at the bottom, reading the end. Any other redraw (a new source, a
      // refresh, a filter) belongs at the top.
      el.commits.scrollTop = isAppend ? previousScrollTop : 0;

      lastRenderKey = state.activeKey;
      lastRenderFirst = rows[0].revision;
    }

    function renderFiles() {
      el.filesBody.textContent = "";

      if (selectedRevision === undefined) {
        el.filesHeader.textContent = S.files;
        return;
      }

      el.filesHeader.textContent = S.changedFiles.replace("{0}", selectedRevision);

      const paths = state.paths[selectedRevision] || [];
      if (paths.length === 0) {
        const p = document.createElement("div");
        p.className = "placeholder";
        p.textContent = S.noFiles;
        el.filesBody.appendChild(p);
        return;
      }

      paths.forEach(function (entry) {
        const row = document.createElement("div");
        row.className = "file-row";
        if (entry.path === selectedPath) {
          row.className += " selected";
        }
        row.dataset.path = entry.path;
        row.dataset.action = entry.action;

        const action = document.createElement("span");
        action.className = "action action-" + (entry.action || "M");
        action.textContent = entry.action || "M";
        action.title = entry.action || "M";

        const name = document.createElement("span");
        name.className = "name";
        const parts = String(entry.path).split("/");
        name.textContent = parts[parts.length - 1];

        const dir = document.createElement("span");
        dir.className = "dir";
        dir.textContent = parts.slice(0, -1).join("/");
        dir.title = entry.path;

        row.appendChild(action);
        row.appendChild(name);
        row.appendChild(dir);
        el.filesBody.appendChild(row);
      });
    }

    /**
     * Requests sent that the host has not acknowledged yet.
     *
     * The host acknowledges a page request by posting a state with "loading"
     * true, which takes a message round trip. An IntersectionObserver fires
     * several callbacks while the list is being scrolled, and a scroll from
     * top to bottom crosses the sentinel more than once; without this local
     * latch every one of them would become another "svn log" call, since
     * "loading" catches up only later. Cleared by the next state the host
     * posts.
     */
    let pendingLoads = 0;

    /**
     * Whether another page can be requested right now.
     *
     * A request is already in flight, or everything is already loaded.
     */
    function canLoadMore() {
      return !state.loading && !state.isComplete && pendingLoads === 0;
    }

    /**
     * Show or hide the end-of-list sentinel and the footer's states.
     *
     * The sentinel is only present while there is another page, so the
     * IntersectionObserver never fires once the list is complete; the button
     * stays as the manual path (and the thing screen readers and keyboards
     * can reach).
     */
    function renderFooter() {
      const show = state.sources.length > 0;
      // The sentinel only makes sense under a list that is on screen: with no
      // visible rows (an empty source, a filter that matches nothing) it would
      // sit in the middle of the viewport, keep reporting itself as in view,
      // and page through the whole history unprompted. A filter that matches
      // nothing can still be widened with the button.
      const autoLoadable = show && !state.isComplete && !el.commitsTable.hidden;
      el.loadSentinel.hidden = !autoLoadable;

      if (!show) {
        el.loadMore.hidden = true;
        el.loadAll.hidden = true;
        el.loadMoreHint.textContent = "";
        return;
      }
      if (state.isComplete) {
        el.loadMore.hidden = true;
        el.loadAll.hidden = true;
        el.loadMoreHint.textContent = state.entries.length ? S.allLoaded : "";
        return;
      }
      el.loadMore.hidden = false;
      el.loadMore.disabled = state.loading;
      el.loadMore.textContent = state.loading ? S.loadingMore : S.loadMore;

      // "Load all" is for the case scrolling cannot express: someone who wants
      // the whole history in the table to search it, or to scroll it in the
      // tree without page boundaries. Hidden while a page is in flight, since
      // the request it would send is the same one already running.
      el.loadAll.hidden = state.loading;
      el.loadAll.disabled = state.loading;
      el.loadAll.textContent = S.loadAll;

      // No standing hint in the footer: the automatic loading needs no
      // instruction, and a line that never changes reads as furniture.
      el.loadMoreHint.textContent = "";
    }

    function render() {
      renderSources();
      setStatus();
      renderCommits();
      renderFiles();
      renderFooter();
    }

    function closeMenu() {
      el.menu.className = "menu";
      el.menu.textContent = "";
    }

    function openMenu(x, y, items) {
      el.menu.textContent = "";
      items.forEach(function (spec) {
        if (spec === "-") {
          const sep = document.createElement("div");
          sep.className = "separator";
          el.menu.appendChild(sep);
          return;
        }
        const item = document.createElement("div");
        item.className = "item";
        item.textContent = spec.label;
        item.addEventListener("click", function () {
          closeMenu();
          spec.run();
        });
        el.menu.appendChild(item);
      });

      el.menu.classList.add("open");
      // Keep the menu inside the viewport.
      const rect = el.menu.getBoundingClientRect();
      el.menu.style.left = Math.min(x, window.innerWidth - rect.width - 4) + "px";
      el.menu.style.top = Math.min(y, window.innerHeight - rect.height - 4) + "px";
    }

    function post(command, extra) {
      vscode.postMessage(Object.assign({ command: command }, extra || {}));
    }

    /**
     * Ask the extension to run one of the tree's row commands.
     *
     * The action travels in "action", never in "command": post() merges the
     * extra fields over the base message, so a "command" field here would
     * replace "runCommand" and the host would drop the message entirely.
     */
    function runAction(action, args) {
      post("runCommand", { action: action, args: args });
    }

    /**
     * Move the selection without rebuilding the rows.
     *
     * Rebuilding on a single click replaced the very node under the pointer
     * between the two clicks of a double click, and a browser only fires
     * "dblclick" when both clicks land on the same element — so a double
     * click on a file row never reached its handler and no diff opened. The
     * context menu was unaffected, which is why the two paths disagreed.
     */
    function selectRevision(revision) {
      selectedRevision = revision;
      selectedPath = undefined;
      applyCommitSelection();
      renderFiles();
    }

    function selectPath(path) {
      selectedPath = path;
      applyFileSelection();
    }

    function applyCommitSelection() {
      const rows = el.commitsBody.querySelectorAll("tr[data-revision]");
      Array.prototype.forEach.call(rows, function (tr) {
        tr.classList.toggle(
          "selected",
          tr.dataset.revision === selectedRevision
        );
      });
    }

    function applyFileSelection() {
      const rows = el.filesBody.querySelectorAll(".file-row");
      Array.prototype.forEach.call(rows, function (row) {
        row.classList.toggle("selected", row.dataset.path === selectedPath);
      });
    }

    function commandFor(entry, pathEntry) {
      return {
        revision: entry.revision,
        path: pathEntry ? pathEntry.path : undefined,
        action: pathEntry ? pathEntry.action : undefined
      };
    }

    function findEntry(revision) {
      return state.entries.find(function (e) {
        return e.revision === revision;
      });
    }

    function entryHasPath(revision, path) {
      const paths = state.paths[revision] || [];
      return paths.some(function (p) {
        return p.path === path;
      });
    }

    el.source.addEventListener("change", function () {
      selectedRevision = undefined;
      selectedPath = undefined;
      post("selectSource", { key: el.source.value });
    });

    el.refresh.addEventListener("click", function () {
      post("refreshSource");
    });

    el.filter.addEventListener("input", function () {
      filterText = el.filter.value;
      renderCommits();
      // The footer follows the list: hiding every row takes the sentinel with
      // it (see renderFooter), or an in-view sentinel would page through the
      // whole history while the table shows "no matches".
      renderFooter();
    });

    el.loadMore.addEventListener("click", function () {
      // The same latch the sentinel uses, so a click made while the previous
      // page is still on its way is not a second query.
      requestMore();
    });

    el.loadAll.addEventListener("click", function () {
      if (canLoadMore()) {
        pendingLoads++;
        post("loadAll");
      }
    });

    /**
     * Load the next page when the end of the list scrolls into view.
     *
     * This is the answer to "100 revisions, 50 per page, one click per page":
     * reading a long log is scrolling, and a page boundary should not be a
     * chore. The button in the footer stays, because a mouse wheel is not the
     * only way to browse — but it no longer has to be clicked repeatedly.
     *
     * The sentinel sits in the scrolling container after the table, so it
     * intersects only near the bottom. Like the page itself, this is re-armed
     * by every state message: the observer lives only while there is another
     * page (renderFooter() hides the sentinel otherwise), and "loading" blocks
     * a second request while one is in flight.
     */
    function requestMore() {
      if (canLoadMore()) {
        pendingLoads++;
        post("loadMore");
      }
    }

    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(
        function (entries) {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              requestMore();
              return;
            }
          }
        },
        // A page is cheap to fetch but not free (a "svn log" round trip), so
        // start when the end is a screen's worth away rather than exactly at
        // the bottom: the list grows before the user reaches it.
        { root: el.commits, rootMargin: "0px 0px 200px 0px" }
      );
      observer.observe(el.loadSentinel);
    } else {
      // Older webview engines: no observer. The button still works, so the
      // table degrades to the old one-click-per-page behaviour rather than
      // silently loading nothing.
      el.commits.addEventListener("scroll", function () {
        const remaining =
          el.commits.scrollHeight - el.commits.scrollTop - el.commits.clientHeight;
        if (remaining < 200) {
          requestMore();
        }
      });
    }

    el.commitsTable.querySelector("thead").addEventListener("click", function (event) {
      const th = event.target.closest("th");
      if (!th || !th.dataset.sort) {
        return;
      }
      const column = th.dataset.sort;
      if (sort.column === column) {
        sort.ascending = !sort.ascending;
      } else {
        sort.column = column;
        // Revisions and dates read newest-first by default; text sorts A-Z.
        sort.ascending = column === "author" || column === "message";
      }
      renderCommits();
    });

    el.commitsBody.addEventListener("click", function (event) {
      const tr = event.target.closest("tr");
      if (!tr || !tr.dataset.revision) {
        return;
      }
      selectRevision(tr.dataset.revision);
    });

    el.commitsBody.addEventListener("dblclick", function (event) {
      const tr = event.target.closest("tr");
      if (!tr || !tr.dataset.revision) {
        return;
      }
      const entry = findEntry(tr.dataset.revision);
      const paths = state.paths[tr.dataset.revision] || [];
      // A commit with exactly one changed file opens that file's diff, which
      // is what a double click on a log row is expected to do. Anything else
      // just pins the row and its file list.
      if (entry && paths.length === 1) {
        selectRevision(entry.revision);
        runAction("openDiff", commandFor(entry, paths[0]));
      }
    });

    el.commitsBody.addEventListener("contextmenu", function (event) {
      const tr = event.target.closest("tr");
      if (!tr || !tr.dataset.revision) {
        return;
      }
      event.preventDefault();
      const entry = findEntry(tr.dataset.revision);
      if (!entry) {
        return;
      }
      selectRevision(entry.revision);

      openMenu(event.clientX, event.clientY, [
        {
          label: S.copyRevision,
          run: function () {
            runAction("copyRevision", commandFor(entry));
          }
        },
        {
          label: S.copyMessage,
          run: function () {
            runAction("copyMessage", commandFor(entry));
          }
        },
        "-",
        {
          label: S.updateTo,
          run: function () {
            runAction("updateTo", commandFor(entry));
          }
        },
        {
          label: S.undoRevision,
          run: function () {
            runAction("undoRevision", commandFor(entry));
          }
        }
      ]);
    });

    el.filesBody.addEventListener("click", function (event) {
      const row = event.target.closest(".file-row");
      if (!row) {
        return;
      }
      selectPath(row.dataset.path);
    });

    el.filesBody.addEventListener("dblclick", function (event) {
      const row = event.target.closest(".file-row");
      if (!row || selectedRevision === undefined) {
        return;
      }
      const entry = findEntry(selectedRevision);
      if (!entry) {
        return;
      }
      runAction(
        "openDiff",
        commandFor(entry, { path: row.dataset.path, action: row.dataset.action })
      );
    });

    el.filesBody.addEventListener("contextmenu", function (event) {
      const row = event.target.closest(".file-row");
      if (!row || selectedRevision === undefined) {
        return;
      }
      event.preventDefault();
      const entry = findEntry(selectedRevision);
      if (!entry) {
        return;
      }
      selectPath(row.dataset.path);
      const pathEntry = { path: row.dataset.path, action: row.dataset.action };

      openMenu(event.clientX, event.clientY, [
        {
          label: S.showChanges,
          run: function () {
            runAction("openDiff", commandFor(entry, pathEntry));
          }
        },
        "-",
        {
          label: S.openFileLocal,
          run: function () {
            runAction("openFileLocal", commandFor(entry, pathEntry));
          }
        },
        {
          label: S.openFileRemote,
          run: function () {
            runAction("openFileRemote", commandFor(entry, pathEntry));
          }
        },
        {
          label: S.compareWith,
          run: function () {
            runAction("compareWith", commandFor(entry, pathEntry));
          }
        },
        "-",
        {
          label: S.revertFileTo,
          run: function () {
            runAction("revertPathTo", commandFor(entry, pathEntry));
          }
        }
      ]);
    });

    document.addEventListener("click", function (event) {
      if (!el.menu.contains(event.target)) {
        closeMenu();
      }
    });

    el.commits.addEventListener("keydown", function (event) {
      const rows = Array.prototype.slice.call(el.commitsBody.querySelectorAll("tr[data-revision]"));
      if (rows.length === 0) {
        return;
      }
      const current = rows.findIndex(function (tr) {
        return tr.dataset.revision === selectedRevision;
      });
      let next = current;
      if (event.key === "ArrowDown") {
        next = current < 0 ? 0 : Math.min(rows.length - 1, current + 1);
      } else if (event.key === "ArrowUp") {
        next = current < 0 ? 0 : Math.max(0, current - 1);
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = rows.length - 1;
      } else if (event.key === "Enter" && current >= 0) {
        next = current;
      } else if (event.key === "Escape") {
        closeMenu();
        return;
      } else {
        return;
      }
      event.preventDefault();
      if (next !== current) {
        selectRevision(rows[next].dataset.revision);
        rows[next].scrollIntoView({ block: "nearest" });
      }
    });

    window.addEventListener("message", function (event) {
      const message = event.data;
      switch (message.command) {
        case "state":
          state = message.state;
          // Every state the host posts is newer than any request this page
          // has already sent (it posts one when the request starts, with
          // "loading" set), so a page can be asked for again from here on.
          pendingLoads = 0;
          if (selectedRevision !== undefined && !findEntry(selectedRevision)) {
            selectedRevision = undefined;
            selectedPath = undefined;
          }
          if (
            selectedPath !== undefined &&
            selectedRevision !== undefined &&
            !entryHasPath(selectedRevision, selectedPath)
          ) {
            selectedPath = undefined;
          }
          render();
          break;
      }
    });

    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeMenu();
      }
    });

    render();
    post("ready");
  })();
  </script>
</body>
</html>`;
}

/** Language tag for the document, taken from the editor's display language. */
function documentLanguage(): string {
  return env.language || "en";
}

/**
 * JSON for embedding inside a `<script>` element.
 *
 * `JSON.stringify` leaves `</script>` intact and that closes the element, so
 * `<`, `>`, `&` and the line separators are written as `\uXXXX` escapes; the
 * decoded string is unchanged.
 */
function toScriptJson(value: unknown): string {
  // The two line separators are matched by code point rather than written
  // literally: a raw U+2028 inside a script is a parse error in older
  // engines, and it is invisible in a diff.
  return JSON.stringify(value ?? null).replace(
    /[<>&\u2028\u2029]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}
