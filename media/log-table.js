  (function () {
    const vscode = acquireVsCodeApi();
    const S = __SVN_LOG_TABLE_STRINGS__;

    const el = {
      source: document.getElementById("source"),
      find: document.getElementById("find"),
      switchPane: document.getElementById("switchPane"),
      refresh: document.getElementById("refresh"),
      addSource: document.getElementById("addSource"),
      removeSource: document.getElementById("removeSource"),
      filter: document.getElementById("filter"),
      status: document.getElementById("status"),
      commits: document.getElementById("commits"),
      commitsPlaceholder: document.getElementById("commitsPlaceholder"),
      commitsTable: document.getElementById("commitsTable"),
      commitsBody: document.getElementById("commitsBody"),
      files: document.getElementById("files"),
      fileCount: document.getElementById("fileCount"),
      filesTotal: document.getElementById("filesTotal"),
      footer: document.getElementById("footer"),
      retry: document.getElementById("retry"),
      filesHeader: document.getElementById("filesHeader"),
      filesBody: document.getElementById("filesBody"),
      loadMore: document.getElementById("loadMore"),
      loadAll: document.getElementById("loadAll"),
      loadMoreHint: document.getElementById("loadMoreHint"),
      loadSentinel: document.getElementById("loadSentinel"),
      menu: document.getElementById("menu"),
      compareBar: document.getElementById("compareBar"),
      compareBarLabel: document.getElementById("compareBarLabel"),
      compareBarClear: document.getElementById("compareBarClear")
    };

    // Mirrors the extension-side state message; kept whole so a redraw never
    // has to ask the extension for something it already sent.
    let state = {
      sources: [],
      activeKey: undefined,
      entries: [],
      paths: {},
      stats: {},
      baseRevision: undefined,
      isComplete: true,
      loading: false,
      loadingAll: false,
      error: undefined
    };

    let sort = { column: "revision", ascending: false };
    let filterText = "";
    let selectedRevision = undefined;
    /**
     * The pinned first revision of a comparison, or undefined.
     *
     * A plain click selects; a Ctrl/Cmd-click pins a row as the other end of
     * a comparison. Keeping it separate from `selectedRevision` is what lets
     * the row keep its ordinary selection while the anchor is marked.
     */
    let compareFrom = undefined;
    let selectedPath = undefined;

    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

    function formatDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) {
        return iso || "";
      }
      return d.toLocaleString(document.documentElement.lang, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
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
        return new Intl.RelativeTimeFormat(document.documentElement.lang, { numeric: "auto" }).format(-value, unit);
      } catch (e) {
        return "";
      }
    }

    /**
     * Parse the filter box into the fields a log query can name.
     *
     * Free words match revision, author or message; `author:`, `path:` and
     * `date:` narrow by one field, and combine with each other and with free
     * words (all conditions must hold). The syntax is deliberately the same
     * shape as the search boxes users already know from other tools: a typo
     * degrades to a plain word, never to an error state.
     *
     * `date:` takes one day (`2026-12-10`), an inclusive range
     * (`2026-01-01..2026-06-30`, either end may be empty), or an open bound
     * (`date:>=2026-01-01`, `date:<=2026-06-30`). Days are compared in local
     * time, which is the day the commit appears to have been made.
     */
    function parseQuery(text) {
      const query = {
        words: [],
        authors: [],
        paths: [],
        from: undefined,
        to: undefined
      };
      const tokens = String(text || "").trim().split(/\s+/).filter(Boolean);
      const day = /^\d{4}-\d{2}-\d{2}$/;

      tokens.forEach(function (token) {
        const field = /^(author|path|date):(.*)$/i.exec(token);
        const name = field ? field[1].toLowerCase() : "";
        const value = field ? field[2].trim() : "";

        if (!value) {
          // `author:` with nothing after it is not a useful filter; keep it as
          // a word so the user sees their own typing have an effect.
          query.words.push(token.toLowerCase());
          return;
        }

        if (name === "author") {
          query.authors.push(value.toLowerCase());
          return;
        }

        if (name === "path") {
          query.paths.push(value.toLowerCase().replace(/^\/+/, ""));
          return;
        }

        if (name !== "date") {
          query.words.push(token.toLowerCase());
          return;
        }

        // A bound with either comparator; `=`, `==`, `>=` and `<=` all read the
        // same way to someone typing a date.
        const bound = /^(>=|<=|==|=)?(.*)$/.exec(value);
        const operator = bound[1] || "";
        const body = bound[2].trim();
        const range = body.split("..");

        if (day.test(body)) {
          if (operator === ">=") query.from = body;
          else if (operator === "<=") query.to = body;
          else {
            query.from = body;
            query.to = body;
          }
          return;
        }

        if (body.indexOf("..") !== -1) {
          if (range[0] && day.test(range[0])) query.from = range[0];
          if (range[1] && day.test(range[1])) query.to = range[1];
          if (query.from !== undefined || query.to !== undefined) {
            return;
          }
        }

        // Anything else is searched for literally, like a free word.
        query.words.push(token.toLowerCase());
      });

      return query;
    }

    /** The entry's date as a local calendar day, `YYYY-MM-DD`. */
    function localDay(iso) {
      const date = new Date(iso);
      if (isNaN(date.getTime())) {
        return undefined;
      }
      const pad = n => (n < 10 ? "0" + n : String(n));
      return (
        date.getFullYear() +
        "-" +
        pad(date.getMonth() + 1) +
        "-" +
        pad(date.getDate())
      );
    }

    function entryMatchesQuery(entry, query) {
      if (query.from !== undefined || query.to !== undefined) {
        const day = localDay(entry.date);
        if (day === undefined) {
          return false;
        }
        // `YYYY-MM-DD` sorts lexicographically, which is date order.
        if (query.from !== undefined && day < query.from) {
          return false;
        }
        if (query.to !== undefined && day > query.to) {
          return false;
        }
      }

      const author = String(entry.author || "").toLowerCase();
      if (
        query.authors.length &&
        !query.authors.every(function (needle) {
          return author.indexOf(needle) !== -1;
        })
      ) {
        return false;
      }

      if (query.paths.length) {
        const paths = (state.paths[entry.revision] || []).map(function (p) {
          return String(p.path).toLowerCase();
        });
        if (
          !query.paths.every(function (needle) {
            return paths.some(function (path) {
              return path.indexOf(needle) !== -1;
            });
          })
        ) {
          return false;
        }
      }

      if (query.words.length) {
        const haystack = (
          String(entry.revision) +
          " " +
          author +
          " " +
          String(entry.message || "")
        ).toLowerCase();
        if (
          !query.words.every(function (needle) {
            return haystack.indexOf(needle) !== -1;
          })
        ) {
          return false;
        }
      }

      return true;
    }

    function visibleEntries() {
      const needle = filterText.trim();
      let rows = state.entries;
      if (needle) {
        const query = parseQuery(needle);
        rows = rows.filter(function (e) {
          return entryMatchesQuery(e, query);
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

    function setStatus(count) {
      el.status.textContent = state.loading
        ? S.loading
        : filterText.trim() ? S.results.replace("{0}", count).replace("{1}", state.entries.length)
        : S.rowCount.replace("{0}", state.entries.length);
      el.commitsTable.setAttribute("aria-busy", String(Boolean(state.loading)));
      // The refresh button's own progress: a query in flight spins the icon,
      // which is the standard way a toolbar shows work without moving.
      el.refresh.classList.toggle("spinning", Boolean(state.loading));
      el.refresh.disabled = state.loading || !state.sources.length;
      el.filter.disabled = el.find.disabled = !state.sources.length;
      el.find.classList.toggle("filtered", Boolean(filterText.trim()));
    }

    // 相同目录名常见于不同仓库的 trunk，保留足以区分它们的上级路径。
    function sourceLabel(key) {
      const parts = key.split("/").filter(Boolean);
      for (let depth = 1; depth < parts.length; depth++) {
        const tail = parts.slice(-depth).join("/");
        if (depth === 1 && /^(trunk|branches|tags)$/i.test(tail)) continue;
        if (!state.sources.some(other => other.key !== key && other.key.endsWith("/" + tail))) return tail;
      }
      return key;
    }

    function renderSources() {
      el.source.textContent = "";
      el.source.title = state.activeKey || S.source;
      // 只允许移除用户自己添加的源：自动列出的工作副本源随仓库开关，
      // 移除它没有意义，下一条仓库变更事件也会把它加回来。
      const active = state.sources.find(function (src) {
        return src.key === state.activeKey;
      });
      el.removeSource.disabled = !(active && active.userAdded);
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
        option.textContent = sourceLabel(src.key);
        option.title = src.userAdded ? S.custom + ": " + src.key : src.key;
        option.selected = src.key === state.activeKey;
        el.source.appendChild(option);
      });
    }

    /**
     * What the previous render drew, so an appended page costs one row per
     * new entry instead of a full rebuild.
     *
     * A page that lands only *appends* rows to the end of the list. Rebuilding
     * the whole body for it is O(loaded) DOM work on every page boundary and
     * is what made "load all" on a large history feel like a freeze: 40 pages
     * of 500 rebuilt ~410k rows in total (see the analysis's performance
     * note). The body is only cleared when the *shape* changes — another
     * source, a filter, a sort, a refresh — which is rare and expected.
     */
    let lastRenderKey;
    let lastRenderFirst;
    let lastRenderSort;
    let lastRenderFilter;
    let lastRenderBase;
    /** The revisions currently in the body, in draw order. */
    let drawnRevisions = [];

    function rowFor(entry) {
      const tr = document.createElement("tr");
      tr.dataset.revision = entry.revision;
      tr.id = "rev-" + entry.revision;
      tr.setAttribute("aria-selected", String(entry.revision === selectedRevision));
      if (entry.revision === selectedRevision) {
        tr.className = "selected";
        el.commitsTable.setAttribute("aria-activedescendant", tr.id);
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
      messageText.title = entry.message || S.blankMessage;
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
      return tr;
    }

    function baseMarkerRow(base) {
      const marker = document.createElement("tr");
      marker.className = "base-marker";
      marker.title = S.baseMarkerHint;
      const cell = document.createElement("td");
      cell.colSpan = 4;
      cell.textContent = S.baseMarker + " (r" + base + ")";
      marker.appendChild(cell);
      return marker;
    }

    /**
     * Where the BASE marker belongs: above the first entry at or below the
     * base revision, and only when the list starts above it (a list already
     * entirely below BASE has nothing to separate). Returns -1 for "none".
     */
    function markerIndex(rows, base) {
      if (
        base === undefined ||
        sort.column !== "revision" ||
        !rows.length ||
        Number(rows[0].revision) <= base
      ) {
        return -1;
      }
      const index = rows.findIndex(row => Number(row.revision) <= base);
      return index === -1 ? rows.length : index;
    }

    // ------------------------------------------------------------------
    // Virtualized rendering for very large histories
    //
    // Below the threshold the incremental-append path is kept as-is; above
    // it, mounting ten thousand rows into the DOM at once stalls the webview,
    // so only a window around the scroll position is mounted and spacer rows
    // preserve the scrollbar geometry. Row heights vary (long messages wrap),
    // so the spacer math uses a measured average that self-corrects after
    // every window draw.
    // ------------------------------------------------------------------
    const VIRTUAL_THRESHOLD = 1500;
    const WINDOW_OVERSCAN = 15;
    const virtual = { rowHeight: 26, markerHeight: 24, rows: [] };
    let virtualActive = false;
    let scrollRaf = 0;

    function spacerRow(px) {
      const tr = document.createElement("tr");
      tr.className = "vspace";
      tr.setAttribute("aria-hidden", "true");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.style.height = px + "px";
      td.style.padding = "0";
      td.style.border = "0";
      tr.appendChild(td);
      return tr;
    }

    function drawWindow(rows, base) {
      const container = el.commits;
      const vpH = container.clientHeight || 400;
      const rowH = virtual.rowHeight;
      const markerH = virtual.markerHeight;
      const mi = markerIndex(rows, base);
      const winSize = Math.ceil(vpH / rowH) + WINDOW_OVERSCAN * 2;
      // The BASE marker sits above row `mi` and shifts every row after it
      // down by its height, so the scroll position translates into a row
      // index only after accounting for that shift.
      let estimate = Math.floor(container.scrollTop / rowH);
      if (mi !== -1 && mi < estimate) {
        estimate = Math.floor(Math.max(0, container.scrollTop - markerH) / rowH);
      }
      const first = Math.max(
        0,
        Math.min(estimate - WINDOW_OVERSCAN, Math.max(0, rows.length - winSize))
      );
      const last = Math.min(rows.length, first + winSize);

      el.commitsBody.textContent = "";

      if (first > 0) {
        // Marker above the window lives inside the top spacer.
        const topHeight =
          first * rowH + (mi !== -1 && mi < first ? markerH : 0);
        el.commitsBody.appendChild(spacerRow(topHeight));
      }
      for (let i = first; i < last; i++) {
        if (mi !== -1 && i === mi) {
          el.commitsBody.appendChild(baseMarkerRow(base));
        }
        el.commitsBody.appendChild(rowFor(rows[i]));
      }
      // A BASE marker below every row only appears when the window reaches
      // the very end of the list.
      if (mi === rows.length && last === rows.length) {
        el.commitsBody.appendChild(baseMarkerRow(base));
      }
      if (last < rows.length) {
        // Marker at or below the window's last row lives inside the bottom
        // spacer. (mi === rows.length with last === rows.length was mounted
        // above and is excluded by last < rows.length.)
        const bottomHeight =
          (rows.length - last) * rowH +
          (mi !== -1 && mi >= last ? markerH : 0);
        el.commitsBody.appendChild(spacerRow(bottomHeight));
      }

      // Correct the height estimates from what was actually mounted.
      let total = 0;
      let count = 0;
      const drawn = el.commitsBody.querySelectorAll("tr[data-revision]");
      Array.prototype.forEach.call(drawn, function (tr) {
        total += tr.offsetHeight;
        count++;
      });
      if (count > 0 && total > 0) {
        virtual.rowHeight = total / count;
      }
      const marker = el.commitsBody.querySelector("tr.base-marker");
      if (marker && marker.offsetHeight > 0) {
        virtual.markerHeight = marker.offsetHeight;
      }

      drawnRevisions = rows.map(row => row.revision);
      applyCommitSelection();
    }

    el.commits.addEventListener(
      "scroll",
      function () {
        if (!virtualActive || scrollRaf) {
          return;
        }
        scrollRaf = requestAnimationFrame(function () {
          scrollRaf = 0;
          if (!virtualActive) {
            return;
          }
          drawWindow(virtual.rows, state.baseRevision);
        });
      },
      { passive: true }
    );

    function renderCommits() {
      const rows = visibleEntries();
      setStatus(rows.length);
      if (!rows.some(row => row.revision === selectedRevision)) {
        selectedRevision = rows.length ? rows[0].revision : undefined;
        selectedPath = undefined;
      }
      const previousScrollTop = el.commits.scrollTop;

      if (rows.length === 0) {
        // Clear the virtualized state too: leaving virtualActive/rows behind
        // lets keyboard navigation re-mount filtered-out rows and select a
        // revision the filter hides.
        virtualActive = false;
        virtual.rows = [];
        el.commitsBody.textContent = "";
        drawnRevisions = [];
        el.commitsTable.hidden = true;
        el.commitsPlaceholder.hidden = Boolean(state.error);
        el.commitsTable.removeAttribute("aria-activedescendant");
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
        lastRenderSort = undefined;
        lastRenderFilter = undefined;
        lastRenderBase = undefined;
        return;
      }

      el.commitsTable.hidden = false;
      el.commitsPlaceholder.hidden = true;

      const base = state.baseRevision;
      const sortKey = sort.column + (sort.ascending ? "+" : "-");

      if (rows.length > VIRTUAL_THRESHOLD) {
        virtualActive = true;
        virtual.rows = rows;

        // Same redraw semantics as the classic path: an unchanged view
        // (append/refresh of the same source, sort, filter) keeps the scroll
        // position; anything else restarts at the top.
        const sameView =
          lastRenderKey === state.activeKey &&
          lastRenderSort === sortKey &&
          lastRenderFilter === filterText &&
          String(lastRenderBase) === String(base);
        if (!sameView) {
          el.commits.scrollTop = 0;
        }

        const headersV = el.commitsTable.querySelectorAll("thead th");
        headersV.forEach(function (th) {
          const column = th.dataset.sort;
          th.setAttribute("aria-sort", column !== sort.column ? "none" : sort.ascending ? "ascending" : "descending");
          const arrow = th.querySelector(".arrow");
          if (arrow) {
            arrow.remove();
          }
          if (column === sort.column) {
            const span = document.createElement("span");
            span.className = "arrow";
            span.setAttribute("aria-hidden", "true");
            th.appendChild(span);
          }
        });

        lastRenderKey = state.activeKey;
        lastRenderFirst = rows[0].revision;
        lastRenderSort = sortKey;
        lastRenderFilter = filterText;
        lastRenderBase = base;

        drawWindow(rows, base);
        return;
      }
      virtualActive = false;
      virtual.rows = [];

      // The body can only be *appended* when nothing that affects the drawn
      // order changed: same source, same sort, same filter, and the previous
      // rows are still a prefix of the new ones. A refresh replaces the first
      // entry and falls through to the rebuild below, which belongs at the
      // top anyway.
      const sortChanged = sortKey !== lastRenderSort;
      const filterChanged = filterText !== lastRenderFilter;
      const baseChanged = String(base) !== String(lastRenderBase);
      const sameSource = lastRenderKey === state.activeKey;
      const isPrefix =
        !sortChanged &&
        !filterChanged &&
        !baseChanged &&
        sameSource &&
        drawnRevisions.length > 0 &&
        drawnRevisions.length <= rows.length &&
        String(rows[0].revision) === String(lastRenderFirst) &&
        drawnRevisions.every(
          (revision, index) => String(rows[index].revision) === String(revision)
        );
      const isAppend = isPrefix && rows.length > drawnRevisions.length;
      // A state that carries the *same* rows in the same order — typically a
      // loading-flag flip while a request starts or ends — must not rebuild
      // the body at all: rebuilding wiped the scroll position even though
      // nothing the user is looking at had moved.
      const isSame = isPrefix && rows.length === drawnRevisions.length;

      if (!isSame) {
        if (!isAppend) {
          el.commitsBody.textContent = "";
          drawnRevisions = [];
        }

        const startIndex = isAppend ? drawnRevisions.length : 0;
        const newMarkerIndex = markerIndex(rows, base);
        if (isAppend) {
          // BASE 此前画在表尾（已加载区间全在 BASE 之上）。追加的更早提交
          // 可能落在 BASE 之下，标记就该上移；先移除旧标记再按新位置重画，
          // 否则会出现两个 BASE。
          const last = el.commitsBody.lastElementChild;
          if (last && last.classList.contains("base-marker")) {
            last.remove();
          }
        }
        const markerAfterAppend =
          newMarkerIndex !== -1 && newMarkerIndex >= startIndex;

        for (let index = startIndex; index < rows.length; index++) {
          if (markerAfterAppend && index === newMarkerIndex) {
            el.commitsBody.appendChild(baseMarkerRow(base));
          }
          el.commitsBody.appendChild(rowFor(rows[index]));
        }
        // BASE 位于全部新增行之后（本页每条都在 BASE 之上）。
        if (markerAfterAppend && newMarkerIndex === rows.length) {
          el.commitsBody.appendChild(baseMarkerRow(base));
        }

        drawnRevisions = rows.map(row => row.revision);
      }

      const headers = el.commitsTable.querySelectorAll("thead th");
      headers.forEach(function (th) {
        const column = th.dataset.sort;
        th.setAttribute("aria-sort", column !== sort.column ? "none" : sort.ascending ? "ascending" : "descending");
        const arrow = th.querySelector(".arrow");
        if (arrow) {
          arrow.remove();
        }
        if (column === sort.column) {
          const span = document.createElement("span");
          span.className = "arrow";
          span.setAttribute("aria-hidden", "true");
          th.appendChild(span);
        }
      });

      // Appending a page (or redrawing unchanged rows) must not jump the list
      // back to the top: the user is at the bottom, reading the end. Any other
      // redraw (a new source, a refresh, a filter) belongs at the top.
      el.commits.scrollTop = isAppend || isSame ? previousScrollTop : 0;

      lastRenderKey = state.activeKey;
      lastRenderFirst = rows[0].revision;
      lastRenderSort = sortKey;
      lastRenderFilter = filterText;
      lastRenderBase = base;

      // A freshly appended row must carry the comparison anchor too, or the
      // marker would be invisible until the next full redraw. `rowFor` cannot
      // apply it because the anchor changes without a redraw.
      applyCompareMarkers();
    }

    const shortView = window.matchMedia?.("(max-height: 270px)");
    function showFiles(show) {
      const files = Boolean(show && shortView?.matches && selectedRevision !== undefined);
      document.body.classList.toggle("show-files",files);
      el.switchPane.setAttribute("aria-pressed",String(files));
      const count = (state.paths[selectedRevision] || []).length;
      el.switchPane.textContent = files ? S.revisions : S.files + " (" + count + ")";
      el.switchPane.disabled = selectedRevision === undefined;
    }
    function showSearch(show) {
      document.body.classList.toggle("searching",show);
      el.find.setAttribute("aria-expanded",String(show));
      if (show) el.filter.focus();
    }
    shortView?.addEventListener("change", () => {showFiles(false);showSearch(false);});
    el.switchPane.addEventListener("click", () => {
      showFiles(!document.body.classList.contains("show-files"));
      (document.body.classList.contains("show-files") ? el.filesBody : el.commitsTable).focus({preventScroll:true});
    });
    el.find.addEventListener("click", () => showSearch(!document.body.classList.contains("searching")));

    // The selected commit and its stats are reported back to the host so it
    // can run `svn diff -c` for that revision; one token per (source,
    // revision) keeps redraws of the same selection from re-posting.
    let requestedSelection;
    function notifySelection() {
      if (selectedRevision === undefined) {
        return;
      }
      const token = String(state.activeKey) + "\u0000" + selectedRevision;
      if (token === requestedSelection) {
        return;
      }
      requestedSelection = token;
      post("selectRevision", { revision: selectedRevision });
    }

    function statPathKey(path) {
      return String(path).replace(/\\/g, "/").replace(/^\/+/, "");
    }

    function statsDescription(stats) {
      return [
        S.statsAdded.replace("{0}", stats.added),
        S.statsDeleted.replace("{0}", stats.deleted),
        S.statsModified.replace("{0}", stats.modified)
      ].join(", ");
    }

    function statsNode(stats) {
      const wrap = document.createElement("span");
      wrap.className = "stats";
      if (!stats) {
        wrap.className += " stats-empty";
        wrap.textContent = "—";
        return wrap;
      }
      [
        ["stat-add", "+", stats.added],
        ["stat-del", "−", stats.deleted],
        ["stat-mod", "~", stats.modified]
      ].forEach(function (part) {
        const span = document.createElement("span");
        span.className = "stat " + part[0] + (part[2] ? "" : " zero");
        span.textContent = part[1] + part[2];
        wrap.appendChild(span);
      });
      return wrap;
    }

    function renderFiles() {
      notifySelection();
      showFiles(document.body.classList.contains("show-files"));
      const same = el.filesBody.dataset.revision === selectedRevision && el.filesBody.dataset.key === state.activeKey;
      const scroll = same ? el.filesBody.scrollTop : 0;
      el.filesBody.dataset.revision = selectedRevision || "";
      el.filesBody.dataset.key = state.activeKey || "";
      el.filesBody.textContent = "";
      el.filesBody.removeAttribute("aria-activedescendant");
      el.files.hidden = selectedRevision === undefined;
      el.fileCount.textContent = "";
      el.filesTotal.textContent = "";
      el.filesTotal.removeAttribute("title");

      if (selectedRevision === undefined) {
        el.filesHeader.textContent = S.files;
        return;
      }

      el.filesHeader.textContent = S.changedFiles.replace("{0}", selectedRevision);

      const paths = state.paths[selectedRevision] || [];
      el.fileCount.textContent = String(paths.length);
      if (paths.length === 0) {
        const p = document.createElement("div");
        p.className = "placeholder";
        p.textContent = S.noFiles;
        el.filesBody.appendChild(p);
        return;
      }

      const attempted = Object.prototype.hasOwnProperty.call(state.stats || {}, selectedRevision);
      const revisionStats = attempted ? state.stats[selectedRevision] : undefined;
      if (attempted) {
        const total = { added: 0, deleted: 0, modified: 0 };
        let found = false;
        paths.forEach(function (entry) {
          const stats = revisionStats ? revisionStats[statPathKey(entry.path)] : undefined;
          if (stats) {
            found = true;
            total.added += stats.added;
            total.deleted += stats.deleted;
            total.modified += stats.modified;
          }
        });
        if (found) {
          const totalNode = statsNode(total);
          totalNode.className += " files-total";
          totalNode.title = statsDescription(total);
          el.filesTotal.appendChild(totalNode);
        }
      } else {
        const pending = document.createElement("span");
        pending.className = "stats stats-pending";
        pending.textContent = "…";
        el.filesTotal.appendChild(pending);
      }

      paths.forEach(function (entry, index) {
        const row = document.createElement("div");
        row.className = "file-row";
        if (entry.path === selectedPath) {
          row.className += " selected";
        }
        row.id = "path-" + index;
        row.title = entry.path;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected",String(entry.path === selectedPath));
        if (entry.path === selectedPath) el.filesBody.setAttribute("aria-activedescendant",row.id);
        row.dataset.path = entry.path;
        row.dataset.action = entry.action;

        const action = document.createElement("span");
        action.className = "action action-" + (entry.action || "M");
        action.textContent = entry.action || "M";
        action.title = S.actions[entry.action] || entry.action || "M";

        const name = document.createElement("span");
        name.className = "name";
        const parts = String(entry.path).split("/");
        name.textContent = parts[parts.length - 1];

        const dir = document.createElement("span");
        dir.className = "dir";
        dir.textContent = parts.slice(0, -1).join("/");
        dir.title = entry.path;

        const fileStats = revisionStats ? revisionStats[statPathKey(entry.path)] : undefined;
        const stats = statsNode(attempted ? fileStats || null : undefined);
        if (!attempted) {
          stats.className = "stats stats-pending";
          stats.textContent = "…";
        } else if (fileStats) {
          stats.title = statsDescription(fileStats);
        } else {
          stats.title = S.statsUnavailable;
        }
        row.setAttribute(
          "aria-label",
          action.title + ": " + entry.path +
            (attempted ? ", " + (fileStats ? statsDescription(fileStats) : S.statsUnavailable) : "")
        );

        row.appendChild(action);
        row.appendChild(name);
        row.appendChild(dir);
        row.appendChild(stats);
        el.filesBody.appendChild(row);
      });
      el.filesBody.scrollTop = scroll;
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
     * Whether the in-flight request is a "load all" walk started from this
     * page. While one runs, the footer button flips to a cancel action; the
     * flag is cleared by the next state message (the walk finished, failed,
     * or the cancellation landed).
     *
     * Only a *latch* for the click-to-first-state round trip: the walk itself
     * is owned by the provider and reported in `state.loadingAll`, which is
     * what survives switching to another source and back.
     */
    let loadingAll = false;

    /**
     * A cancellable "load all" walk is running for the active source — either
     * the provider says so (`state.loadingAll`) or this page just sent the
     * request and the first acknowledging state has not arrived yet.
     */
    function isWalkRunning() {
      return Boolean(state.loadingAll) || (loadingAll && state.loading);
    }

    /**
     * Whether another page can be requested right now.
     *
     * A request is already in flight, or everything is already loaded.
     */
    function canLoadMore() {
      return !state.error && !state.loading && !state.isComplete && pendingLoads === 0;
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
      const autoLoadable = show && !state.error && !state.isComplete && !el.commitsTable.hidden;
      const failed = !!state.error && !state.loading;
      el.footer.classList.toggle("finished", state.isComplete && !failed);
      el.footer.hidden = !show || (!failed && state.isComplete && !state.entries.length);
      el.footer.classList.toggle("failed",failed);
      el.retry.hidden = !failed;
      el.retry.disabled = !failed;
      el.loadMoreHint.title = state.error || "";
      if (failed) {
        el.loadMore.hidden = el.loadAll.hidden = el.loadSentinel.hidden = true;
        el.loadMoreHint.textContent = state.error;
        return;
      }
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
      // tree without page boundaries. Hidden while a *paging* request is in
      // flight, since the request it would send is the same one already
      // running — but while the walk itself runs it becomes the cancel action.
      // `isWalkRunning` reads the provider-owned flag, so the cancel action is
      // still there after switching to another source and back mid-walk.
      if (isWalkRunning()) {
        el.loadAll.hidden = false;
        el.loadAll.disabled = false;
        el.loadAll.textContent = S.cancelLoading;
      } else {
        el.loadAll.hidden = state.loading;
        el.loadAll.disabled = state.loading;
        el.loadAll.textContent = S.loadAll;
      }

      // No standing hint in the footer: the automatic loading needs no
      // instruction, and a line that never changes reads as furniture.
      el.loadMoreHint.textContent = "";
    }

    function render() {
      renderSources();
      renderCommits();
      renderFiles();
      renderFooter();
      renderCompareBar();
    }

    let menuAnchor;
    function closeMenu() {
      if (el.menu.contains(document.activeElement) && menuAnchor) menuAnchor.focus({preventScroll:true});
      menuAnchor = undefined;
      el.menu.className = "menu";
      el.menu.textContent = "";
    }

    function openMenu(x, y, items) {
      menuAnchor = document.activeElement;
      el.menu.textContent = "";
      items.forEach(function (spec) {
        if (spec === "-") {
          const sep = document.createElement("div");
          sep.className = "separator";
          sep.setAttribute("role", "separator");
          el.menu.appendChild(sep);
          return;
        }
        const item = document.createElement("button");
        item.setAttribute("role","menuitem");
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
      el.menu.style.left = Math.max(4,Math.min(x, window.innerWidth - rect.width - 4)) + "px";
      el.menu.style.top = Math.max(4,Math.min(y, window.innerHeight - rect.height - 4)) + "px";
      el.menu.querySelector("button").focus();
    }

    el.menu.addEventListener("keydown", function(event) {
      if (event.key === "Tab") {closeMenu(); return;}
      if (!["ArrowUp","ArrowDown","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(el.menu.querySelectorAll("button"));
      const index = items.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length-1 : (index + step + items.length) % items.length].focus();
    });

    function post(command, extra) {
      vscode.postMessage(Object.assign({ command: command, key: state.activeKey }, extra || {}));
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

    /**
     * The other end of a comparison: Ctrl/Cmd-click pins a row as the anchor,
     * then a plain click on another row diffs the two.
     *
     * A range diff is what the pinned pair means — `svn diff -r A:B` covers
     * every file the two revisions differ in, which comparing one file's two
     * `svn cat` outputs cannot show.
     */
    function toggleCompareFrom(revision) {
      compareFrom = compareFrom === revision ? undefined : revision;
      applyCommitSelection();
      renderCompareBar();
    }

    /**
     * The persistent "comparing from rN ×" bar.
     *
     * The anchor used to exist only as a marker on its row: filtering the
     * list or scrolling it out of the virtual window left an invisible mode
     * active, so the next plain click compared against a revision the user
     * could not see and had no way to cancel. The bar is outside the list,
     * so the mode is visible — and exitable — no matter what the rows show.
     */
    function renderCompareBar() {
      const active = compareFrom !== undefined;
      el.compareBar.hidden = !active;
      if (!active) {
        return;
      }
      const visible = visibleEntries().some(function (row) {
        return row.revision === compareFrom;
      });
      el.compareBarLabel.textContent =
        S.compareFromLabel.replace("{0}", compareFrom) +
        (visible ? "" : " — " + S.compareAnchorFiltered);
    }

    el.compareBarClear.addEventListener("click", function () {
      compareFrom = undefined;
      applyCommitSelection();
      renderCompareBar();
      el.commitsTable.focus({ preventScroll: true });
    });

    function runCompare(from, to) {
      const bounds = revisionBounds(from, to);
      compareFrom = undefined;
      applyCommitSelection();
      renderCompareBar();
      runAction("compareRevisions", { revision: bounds.to, from: bounds.from });
    }

    /** `svn diff -r A:B` wants the older revision first. */
    function revisionBounds(a, b) {
      const na = Number(a);
      const nb = Number(b);
      // A non-numeric revision (a branch name a log cannot produce, but the
      // rows carry what the host sent) keeps the click order.
      if (isNaN(na) || isNaN(nb) || na <= nb) {
        return { from: String(a), to: String(b) };
      }
      return { from: String(b), to: String(a) };
    }

    function selectPath(path) {
      selectedPath = path;
      applyFileSelection();
    }

    function applyCommitSelection() {
      const rows = el.commitsBody.querySelectorAll("tr[data-revision]");
      Array.prototype.forEach.call(rows, function (tr) {
        const selected = tr.dataset.revision === selectedRevision;
        const anchor = tr.dataset.revision === compareFrom;
        tr.classList.toggle("selected", selected);
        tr.classList.toggle("compare-from", anchor);
        tr.setAttribute("aria-selected", String(selected));
        if (anchor) {
          tr.setAttribute("aria-describedby", "status");
        } else {
          tr.removeAttribute("aria-describedby");
        }
        if(selected) el.commitsTable.setAttribute("aria-activedescendant", tr.id);
      });
      applyCompareMarkers();
    }

    /**
     * Reflect the comparison anchor on the revision cell's title.
     *
     * The anchor marker is text in the cell, not an extra element: rows are
     * appended incrementally, so the anchor has to be applied to rows that
     * already exist without rebuilding them.
     */
    function applyCompareMarkers() {
      const rows = el.commitsBody.querySelectorAll("tr[data-revision]");
      Array.prototype.forEach.call(rows, function (tr) {
        const cell = tr.querySelector(".cell-revision");
        if (!cell) return;
        const label = "r" + tr.dataset.revision;
        const anchored = tr.dataset.revision === compareFrom;
        cell.textContent = anchored ? label + " ⇄" : label;
        if (anchored) cell.title = S.compareAnchor;
        else cell.removeAttribute("title");
      });
    }

    function applyFileSelection() {
      const rows = el.filesBody.querySelectorAll(".file-row");
      Array.prototype.forEach.call(rows, function (row) {
        const selected = row.dataset.path === selectedPath;
        row.classList.toggle("selected", selected);
        row.setAttribute("aria-selected",String(selected));
        if(selected) el.filesBody.setAttribute("aria-activedescendant",row.id);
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

    // 源管理原先只在日志树的标题栏和右键菜单里；树退役后，表格必须
    // 自己能加、能删，否则用户没有任何入口添加自定义日志源。
    el.addSource.addEventListener("click", function () {
      post("addSource");
    });

    el.removeSource.addEventListener("click", function () {
      const active = state.sources.find(function (src) {
        return src.key === state.activeKey;
      });
      if (active && active.userAdded) post("removeSource");
    });

    el.filter.addEventListener("input", function () {
      showFiles(false);
      filterText = el.filter.value;
      renderCommits();
      renderFiles();
      // The footer follows the list: hiding every row takes the sentinel with
      // it (see renderFooter), or an in-view sentinel would page through the
      // whole history while the table shows "no matches".
      renderFooter();
      // The compare anchor may have just left the visible rows; say so.
      renderCompareBar();
    });

    el.retry.addEventListener("click", function () {
      if (!state.error || state.loading || pendingLoads) return;
      pendingLoads++;
      loadingAll = state.retryAction === "loadAll";
      el.retry.disabled = true;
      post(state.retryAction || "loadMore");
    });

    el.loadMore.addEventListener("click", function () {
      // The same latch the sentinel uses, so a click made while the previous
      // page is still on its way is not a second query.
      requestMore();
    });

    el.loadAll.addEventListener("click", function () {
      if (isWalkRunning()) {
        // The walk is running: this press is the cancel action. Harmless if
        // the walk just finished — the provider has no controller to abort.
        loadingAll = false;
        post("cancelLoadAll");
        return;
      }
      if (canLoadMore()) {
        pendingLoads++;
        loadingAll = true;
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
            if (entry.isIntersecting && !el.loadSentinel.hidden) {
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
        if (remaining < 200 && !el.loadSentinel.hidden) {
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
      el.commitsTable.focus({preventScroll:true});
      // Ctrl/Cmd marks the row as one end of a comparison; a plain click on
      // another row then diffs the pair, and a plain click anywhere else just
      // selects.
      if (event.ctrlKey || event.metaKey) {
        toggleCompareFrom(tr.dataset.revision);
        return;
      }
      if (compareFrom !== undefined && compareFrom !== tr.dataset.revision) {
        selectRevision(tr.dataset.revision);
        runCompare(compareFrom, tr.dataset.revision);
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
      el.commitsTable.focus({preventScroll:true});

      const menu = [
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
        }
      ];

      // A pinned row turns the menu into the comparison: "compare with rN".
      if (compareFrom !== undefined && compareFrom !== entry.revision) {
        menu.push("-", {
          label: S.compareRevisionWith.replace("{0}", compareFrom),
          run: function () {
            runCompare(compareFrom, entry.revision);
          }
        });
      } else {
        menu.push(
          "-",
          {
            label: S.comparePickFrom,
            run: function () {
              toggleCompareFrom(entry.revision);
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
        );
      }

      selectRevision(entry.revision);
      openMenu(event.clientX, event.clientY, menu);
    });

    el.filesBody.addEventListener("click", function (event) {
      const row = event.target.closest(".file-row");
      if (!row) {
        return;
      }
      el.filesBody.focus({preventScroll:true});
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
      el.filesBody.focus({preventScroll:true});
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
          label: S.blameAtRevision,
          run: function () {
            runAction("blameAtRevision", commandFor(entry, pathEntry));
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

    el.commitsTable.querySelector("thead").addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.target.click();
      }
    });

    function navigate(event, files) {
      // Virtualized mode: the DOM only holds the visible window, so keyboard
      // navigation walks the data model, then scrolls the target row into
      // the mounted window before dispatching pointer-equivalent events.
      if (!files && virtualActive) {
        const dataRows = virtual.rows;
        if (!dataRows.length) return;
        const current = dataRows.findIndex(
          row => String(row.revision) === String(selectedRevision)
        );
        let index = current < 0 ? 0 : current;
        if (event.key === "ArrowDown") index = Math.min(index + 1, dataRows.length - 1);
        else if (event.key === "ArrowUp") index = Math.max(0, index - 1);
        else if (event.key === "Home") index = 0;
        else if (event.key === "End") index = dataRows.length - 1;
        else if (event.key !== "Enter" && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        selectRevision(dataRows[index].revision);

        const rowH = virtual.rowHeight;
        const mi = markerIndex(dataRows, state.baseRevision);
        const top =
          index * rowH +
          (mi !== -1 && index >= mi ? virtual.markerHeight : 0);
        const vpH = el.commits.clientHeight || 400;
        if (top < el.commits.scrollTop || top > el.commits.scrollTop + vpH - rowH) {
          el.commits.scrollTop = Math.max(0, top - Math.floor(vpH / 2));
        }
        drawWindow(dataRows, state.baseRevision);

        const tr = el.commitsBody.querySelector(
          'tr[data-revision="' + CSS.escape(String(dataRows[index].revision)) + '"]'
        );
        if (!tr) return;
        tr.scrollIntoView?.({ block: "nearest" });
        if (event.key === "Enter") {
          tr.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          if ((state.paths[selectedRevision] || []).length > 1) {
            showFiles(true);
            el.filesBody.focus();
          }
        } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          const rect = tr.getBoundingClientRect();
          tr.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: rect.left + 12, clientY: rect.bottom }));
        }
        return;
      }
      const rows = Array.from(files ? el.filesBody.querySelectorAll(".file-row") : el.commitsBody.querySelectorAll("tr[data-revision]"));
      if (!rows.length) return;
      const current = rows.findIndex(row => row.classList.contains("selected"));
      let index = current;
      if (event.key === "ArrowDown") index = Math.min(current + 1, rows.length - 1);
      else if (event.key === "ArrowUp") index = Math.max(0, current - 1);
      else if (event.key === "Home") index = 0;
      else if (event.key === "End") index = rows.length - 1;
      else if (event.key === "Enter" && current >= 0) {
        event.preventDefault();
        rows[current].dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));
        if (!files && (state.paths[selectedRevision] || []).length > 1) {
          showFiles(true);
          el.filesBody.focus();
        }
        return;
      } else if ((event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) && current >= 0) {
        event.preventDefault();
        const rect = rows[current].getBoundingClientRect();
        rows[current].dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, clientX:rect.left+12, clientY:rect.bottom}));
        return;
      } else return;
      event.preventDefault();
      if (files) selectPath(rows[index].dataset.path);
      else selectRevision(rows[index].dataset.revision);
      rows[index].scrollIntoView?.({block:"nearest"});
    }
    el.commits.addEventListener("keydown", event => navigate(event,false));
    el.filesBody.addEventListener("keydown", event => navigate(event,true));
    el.filesBody.addEventListener("focus", () => {
      if (!selectedPath && el.filesBody.querySelector(".file-row")) selectPath(el.filesBody.querySelector(".file-row").dataset.path);
    });

    window.addEventListener("message", function (event) {
      const message = event.data;
      switch (message.command) {
        case "state":
          if (state.activeKey !== message.state.activeKey) {
            closeMenu();
            showFiles(false);
            selectedRevision = selectedPath = compareFrom = undefined;
            requestedSelection = undefined;
          }
          state = message.state;
          // Every state the host posts is newer than any request this page
          // has already sent (it posts one when the request starts, with
          // "loading" set), so a page can be asked for again from here on.
          pendingLoads = 0;
          if (!state.loading) {
            loadingAll = false;
          }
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
        // Layered exit: menu first, then the temporary panes, then compare
        // mode — one press peels one layer, never several at once.
        if (el.menu.classList.contains("open")) closeMenu();
        else if (document.body.classList.contains("show-files")) {showFiles(false);el.commitsTable.focus();}
        else if (document.body.classList.contains("searching")) {showSearch(false);el.find.focus();}
        else if (compareFrom !== undefined) {
          compareFrom = undefined;
          applyCommitSelection();
          renderCompareBar();
        }
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !el.filter.disabled) {
        event.preventDefault();
        showSearch(true);
        el.filter.select();
      }
    });

    render();
    post("ready");
  })();
