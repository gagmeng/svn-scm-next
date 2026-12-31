  (function () {
    const vscode = acquireVsCodeApi();
    const S = __SVN_LOG_TABLE_STRINGS__;

    const el = {
      source: document.getElementById("source"),
      more: document.getElementById("more"),
      compare: document.getElementById("compare"),
      compareFind: document.getElementById("compareFind"),
      filterHelp: document.getElementById("filterHelp"),
      filterHint: document.getElementById("filterHint"),
      emptyAction: document.getElementById("emptyAction"),
      divider: document.getElementById("divider"),
      messageButton: document.getElementById("messageButton"),
      details: document.getElementById("details"),
      metadata: document.getElementById("metadata"),
      messageText: document.getElementById("messageText"),
      fullPath: document.getElementById("fullPath"),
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
      jumpMatch: document.getElementById("jumpMatch"),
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
      compareBarClear: document.getElementById("compareBarClear"),
      askPopover: document.getElementById("askPopover"),
      askTitle: document.getElementById("askTitle"),
      askClose: document.getElementById("askClose"),
      askContext: document.getElementById("askContext"),
      askSuggest: document.getElementById("askSuggest"),
      askInput: document.getElementById("askInput"),
      askHint: document.getElementById("askHint"),
      askCancel: document.getElementById("askCancel"),
      askSend: document.getElementById("askSend")
    };

    // Inline 16px stroked icons for the row context menu (no emoji, no
    // external assets: the webview CSP allows only the nonce'd script).
    const AI_ICONS = {
      sparkle: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z"/><path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/></svg>',
      chat: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v7.5h-5.2L5 13.5V11H2.5z"/><path d="M5 6.5h6M5 8.5h4"/></svg>',
      review: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.5 6h5M5.5 8.3h5M5.5 10.6h3"/></svg>',
      purpose: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5.2a1.9 1.9 0 1 1 .1 3.4c-.1.5-.1.8-.1 1.4M8 11.6v.1"/></svg>',
      tests: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 2.5h3.6M7.2 2.5v4L3.8 12.6a.9.9 0 0 0 .8 1.3h6.8a.9.9 0 0 0 .8-1.3L8.8 6.5v-4"/><path d="M5.5 9.5h5"/></svg>',
      range: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5h11l-3-3M13.5 11h-11l3 3"/></svg>',
      file: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 2h6l3 3v9h-9z"/><path d="M9.5 2v3h3M5.7 8.5h4.6M5.7 10.8h3"/></svg>'
    };

    function menuIcon(name) {
      const span = document.createElement("span");
      span.className = "item-icon";
      span.setAttribute("aria-hidden", "true");
      span.innerHTML = AI_ICONS[name] || "";
      return span;
    }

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
      error: undefined,
      aiEnabled: true,
      aiModelName: undefined
    };

    let sort = { column: "revision", ascending: false };
    let filterText = "";
    let query = parseQuery(filterText);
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
      el.filter.disabled = !state.sources.length;
      const filtered = Boolean(filterText.trim());
      const title = filtered ? S.filtered + ": " + filterText + " · " + el.status.textContent : S.filter;
      for (const button of [el.find, el.compareFind]) {
        const badge = button.querySelector(".filter-count");
        badge.hidden = !filtered;
        badge.textContent = filtered ? String(count) : "";
        button.disabled = el.filter.disabled;
        button.classList.toggle("filtered", filtered);
        button.title = title;
        button.setAttribute("aria-label", title);
      }
      el.emptyAction.hidden = !!state.error || (state.sources.length > 0 && (!filtered || count > 0));
      el.emptyAction.textContent = state.sources.length ? S.clearFilter : S.addSource;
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
    /** 保存实际渲染的条目；同一修订的说明、作者和时间仍可能改变。 */
    let drawnEntries = [];

    // 仅当修订号、作者和首行无法解释命中时，才用正文片段替换摘要。
    function messageSummary(entry) {
      const message = (entry.message || "").trim();
      const first = message.split(/\r?\n/, 1)[0];
      if (!query.words.length || first.length === message.length) return first || S.blankMessage;
      const visible = (entry.revision + " " + (entry.author || "") + " " + first).toLowerCase();
      const word = query.words.find(term => !visible.includes(term));
      if (!word) return first;
      const body = message.slice(first.length).trimStart();
      const folded = body.toLowerCase();
      let hit = folded.indexOf(word);
      if (hit < 0) return first;
      // 少数 Unicode 字符转为小写后长度会变，片段仍要从原文的同一位置截取。
      if (folded.length !== body.length) {
        let original = 0;
        for (const char of body) {
          hit -= char.toLowerCase().length;
          if (hit < 0) break;
          original += char.length;
        }
        hit = original;
      }
      // 留出少量上下文，长行中的命中也能出现在窄侧栏的开头。
      let start = Math.max(body.lastIndexOf("\n", hit) + 1, hit - 10);
      if (start > 0 && /[\uDC00-\uDFFF]/.test(body[start])) start--;
      const end = body.indexOf("\n", hit);
      return "… " + body.slice(start, end < 0 ? undefined : end).trim();
    }

    function rowFor(entry, inlineBase) {
      const tr = document.createElement("tr");
      tr.dataset.revision = entry.revision;
      tr.id = "rev-" + entry.revision;
      // Column order matches the header: Revision, Message, Date, Author.
      // Message sits next to the revision so the thing a log is read for is
      // visible without scanning past the metadata columns.
      const rev = document.createElement("td");
      rev.className = "num cell-revision";
      rev.textContent = "r" + entry.revision;
      if (inlineBase) {
        const label = document.createElement("span");
        label.className = "base-label";
        label.textContent = S.baseMarker;
        label.title = S.baseMarkerHint;
        rev.appendChild(label);
      }

      const message = document.createElement("td");
      message.className = "cell-message";
      const messageText = document.createElement("div");
      messageText.className = "clamp-message";
      messageText.textContent = messageSummary(entry);
      messageText.title = entry.message || S.blankMessage;
      message.appendChild(messageText);

      const date = document.createElement("td");
      date.className = "cell-date";
      const rel = formatRelative(entry.date);
      const timestamp = formatDate(entry.date);
      date.textContent = timestamp;
      date.title = rel ? timestamp + " · " + rel : timestamp;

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

    // 只有分界处正好是 BASE 本身时才能合并。被筛掉或未加载的修订仍用独立分隔行。
    function baseLayout(rows, base) {
      const index = markerIndex(rows, base);
      if (compact && index >= 0 && Number(rows[index]?.revision) === base) {
        return { marker: -1, inline: index };
      }
      return { marker: index, inline: -1 };
    }

    // ------------------------------------------------------------------
    // Virtualized rendering for very large histories
    //
    // Below the threshold the incremental-append path is kept as-is; above
    // it, mounting ten thousand rows into the DOM at once stalls the webview,
    // so only a window around the scroll position is mounted and spacer rows
    // preserve the scrollbar geometry.
    // 两行摘要与宽表格行高不同，布局或字号变化时按实际高度重算占位。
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
      const { marker: mi, inline } = baseLayout(rows, base);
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
        el.commitsBody.appendChild(rowFor(rows[i], i === inline));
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
        total += tr.getBoundingClientRect().height;
        count++;
      });
      if (count > 0 && total > 0) {
        virtual.rowHeight = total / count;
        // 首次挂载就修正占位高度，避免 End 或拖动滚动条时先跳到错误的行。
        const delta = virtual.rowHeight - rowH;
        if (delta && first > 0) {
          const cell = el.commitsBody.firstElementChild.firstElementChild;
          cell.style.height = parseFloat(cell.style.height) + first * delta + "px";
        }
        if (delta && last < rows.length) {
          const cell = el.commitsBody.lastElementChild.firstElementChild;
          cell.style.height = parseFloat(cell.style.height) + (rows.length - last) * delta + "px";
        }
      }
      const marker = el.commitsBody.querySelector("tr.base-marker");
      if (marker && marker.offsetHeight > 0) {
        virtual.markerHeight = marker.offsetHeight;
      }

      // 虚拟窗口只挂载少量行，不能当作完整列表的可复用前缀。
      drawnEntries = [];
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
      el.compare.disabled = selectedRevision === undefined;

      if (rows.length === 0) {
        // Clear the virtualized state too: leaving virtualActive/rows behind
        // lets keyboard navigation re-mount filtered-out rows and select a
        // revision the filter hides.
        virtualActive = false;
        virtual.rows = [];
        el.commitsBody.textContent = "";
        drawnEntries = [];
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
        drawnEntries.length > 0 &&
        drawnEntries.length <= rows.length &&
        String(rows[0].revision) === String(lastRenderFirst) &&
        drawnEntries.every(
          (entry, index) => rows[index].revision === entry.revision
        );
      const isAppend = isPrefix && rows.length > drawnEntries.length;
      // A state that carries the *same* rows in the same order — typically a
      // loading-flag flip while a request starts or ends — must not rebuild
      // the body at all: rebuilding wiped the scroll position even though
      // nothing the user is looking at had moved.
      const isSame = isPrefix && rows.length === drawnEntries.length;

      const { marker: newMarkerIndex, inline } = baseLayout(rows, base);
      if (isPrefix) {
        // 只替换元数据改变的行；分页、统计结果到达时保留原节点和双击目标。
        drawnEntries.forEach((entry, index) => {
          const next = rows[index];
          if (entry.message !== next.message || entry.author !== next.author || entry.date !== next.date) {
            document.getElementById("rev-" + entry.revision)?.replaceWith(rowFor(next, index === inline));
          }
        });
      }
      if (!isSame) {
        if (!isAppend) {
          el.commitsBody.textContent = "";
          drawnEntries = [];
        }

        const startIndex = isAppend ? drawnEntries.length : 0;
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
          el.commitsBody.appendChild(rowFor(rows[index], index === inline));
        }
        // BASE 位于全部新增行之后（本页每条都在 BASE 之上）。
        if (markerAfterAppend && newMarkerIndex === rows.length) {
          el.commitsBody.appendChild(baseMarkerRow(base));
        }

      }
      drawnEntries = rows;

      // Appending a page (or redrawing unchanged rows) must not jump the list
      // back to the top: the user is at the bottom, reading the end. Any other
      // redraw (a new source, a refresh, a filter) belongs at the top.
      el.commits.scrollTop = isAppend || isSame ? previousScrollTop : 0;

      lastRenderKey = state.activeKey;
      lastRenderFirst = rows[0].revision;
      lastRenderSort = sortKey;
      lastRenderFilter = filterText;
      lastRenderBase = base;

      // 筛选、排序、翻页与虚拟滚动共享同一套选中态和比较基准。
      applyCommitSelection();
    }

    const sidebar = document.body.classList.contains("sidebar");
    const narrow = window.matchMedia?.("(max-width: 639px), (max-height: 359px)");
    let compact = sidebar || Boolean(narrow?.matches);
    let collapsed = false;
    let listScroll = 0;
    // Chromium 在 display:none 后把滚动容器的位置归零；极矮侧栏的滚动容器是
    // #files，其余情况是 #filesBody。离开文件页时按修订/来源记下位置，回来时
    // 若选中的仍是同一路径则恢复，避免重新进入后首匹配或已选行被滚到视口外。
    let fileScroll = undefined;
    document.body.classList.toggle("compact-layout", compact);

    // 侧栏只在请求详情时切换整页；宽编辑器保留用户设置的分区高度和折叠状态。
    function showFiles(show) {
      const hasSelection = selectedRevision !== undefined;
      const wasInFiles = document.body.classList.contains("show-files");
      const inFiles = compact && show && hasSelection;
      const wasVisible = !el.files.hidden;
      const visible = hasSelection && (compact ? inFiles : !collapsed);
      // 必须在移除 show-files 前记录：布局一旦切换，极矮侧栏的 #files
      // 不再承担滚动，浏览器会立刻把 scrollTop 夹到布局重置后的值。
      if (wasVisible && !visible && selectedPath !== undefined) {
        fileScroll = {
          path: selectedPath,
          revision: selectedRevision,
          key: state.activeKey,
          top: fileScroller().scrollTop
        };
      }
      if (inFiles && !wasInFiles) listScroll = el.commits.scrollTop;
      document.body.classList.toggle("show-files", inFiles);
      if (!inFiles && wasInFiles) el.commits.scrollTop = listScroll;
      el.files.hidden = !visible;
      if (
        !wasVisible &&
        visible &&
        fileScroll &&
        fileScroll.path === selectedPath &&
        fileScroll.revision === selectedRevision &&
        fileScroll.key === state.activeKey
      ) {
        fileScroller().scrollTop = fileScroll.top;
      }
      el.divider.hidden = !visible || compact;
      el.switchPane.setAttribute("aria-expanded", String(visible));
      const count = (state.paths[selectedRevision] || []).length;
      el.switchPane.textContent = inFiles ? "← " + S.revisions : S.files + " " + count;
      el.switchPane.title = inFiles ? S.revisions : visible ? S.hideFiles : S.showFiles;
      el.switchPane.disabled = !hasSelection;
    }

    function enterFiles(show) {
      if (!compact) collapsed = !show;
      if (compact && show) showSearch(false);
      showFiles(show);
      (show ? el.filesBody : el.commitsTable).focus({ preventScroll: true });
      if (show) revealPathMatch();
    }

    function setHelp(open) {
      el.filterHint.hidden = !open;
      el.filterHelp.setAttribute("aria-expanded", String(open));
    }

    function showSearch(show) {
      if (show) closeMenu();
      setHelp(false);
      if (show && compact) showFiles(false);
      document.body.classList.toggle("searching", show);
      for (const button of [el.find, el.compareFind]) {
        button.setAttribute("aria-expanded", String(show));
      }
      if (show) el.filter.focus();
    }

    // 极矮侧栏改由外层滚动。跨过断点时，旧容器的像素位置没有意义。
    const shortFiles = window.matchMedia?.("(max-height: 185px)");
    shortFiles?.addEventListener("change", () => {
      if (el.files.hidden) return;
      if (detailsPosition) {
        el.details.scrollIntoView?.({ block: "start" });
      } else {
        el.filesBody.querySelector(".selected")?.scrollIntoView?.({ block: "nearest" });
      }
    });

    narrow?.addEventListener("change", () => {
      if (sidebar || compact === narrow.matches) return;
      const focusedFiles = el.files.contains(document.activeElement);
      compact = narrow.matches;
      document.body.classList.toggle("compact-layout", compact);
      // 跨过布局断点时只替换 BASE 所在行，保留其余节点和当前选择。
      const base = state.baseRevision;
      if (virtualActive) {
        drawWindow(virtual.rows, base);
      } else {
        const index = markerIndex(drawnEntries, base);
        const entry = drawnEntries[index];
        if (entry && Number(entry.revision) === base) {
          const row = document.getElementById("rev-" + entry.revision);
          if (compact) el.commitsBody.querySelector(".base-marker")?.remove();
          else row.before(baseMarkerRow(base));
          row.replaceWith(rowFor(entry, compact));
          applyCommitSelection();
        }
      }
      showSearch(document.activeElement === el.filter);
      showFiles(focusedFiles);
      renderCompareBar();
    });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => {
        if (virtualActive && el.commits.clientHeight) drawWindow(virtual.rows, state.baseRevision);
      }).observe(el.commits);
    }
    el.switchPane.addEventListener("click", () => enterFiles(el.files.hidden));
    el.find.addEventListener("click", () => showSearch(!document.body.classList.contains("searching")));
    el.compareFind.addEventListener("click", () => showSearch(true));
    el.filterHelp.addEventListener("click", () => setHelp(el.filterHint.hidden));
    el.emptyAction.addEventListener("click", () => {
      if (!state.sources.length) return post("addSource");
      el.filter.value = "";
      el.filter.dispatchEvent(new Event("input"));
      el.commitsTable.focus({ preventScroll: true });
    });

    function fileScroller() {
      return compact && shortFiles?.matches ? el.files : el.filesBody;
    }

    function fileViewport(scroller) {
      const view = scroller.getBoundingClientRect();
      const padding = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
      return { top: view.top + padding, bottom: view.bottom };
    }

    // 只锚定原本可见的选中行。用户已经滚到别处时保留手动滚动位置。
    function filePosition() {
      const scroller = fileScroller();
      const position = { scroller, scroll: scroller.scrollTop };
      const row = selectedPath && el.filesBody.querySelector(".selected");
      if (!row || row.dataset.path !== selectedPath || el.files.hidden) return position;
      const rect = row.getBoundingClientRect();
      const view = fileViewport(scroller);
      if (rect.bottom > view.top && rect.top < view.bottom) position.offset = rect.top - view.top;
      return position;
    }

    function restoreFilePosition(position) {
      const scroller = fileScroller();
      if (position.scroller !== scroller) {
        el.filesBody.querySelector(".selected")?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      scroller.scrollTop = position.scroll;
      if (position.offset === undefined) return;
      const rect = el.filesBody.querySelector(".selected")?.getBoundingClientRect();
      if (!rect) return;
      const view = fileViewport(scroller);
      const offset = Math.max(0, Math.min(position.offset, view.bottom - view.top - rect.height));
      scroller.scrollTop += rect.top - view.top - offset;
    }

    let detailsPosition;
    function setDetails(open) {
      if (open && fileScroller() === el.files) detailsPosition = filePosition();
      el.details.hidden = !open;
      el.messageButton.setAttribute("aria-expanded", String(open));
      if (!detailsPosition) return;
      if (open) {
        el.details.scrollTop = 0;
        el.details.scrollIntoView?.({ block: "start" });
      } else {
        restoreFilePosition(detailsPosition);
        detailsPosition = undefined;
      }
    }
    el.messageButton.addEventListener("click", () => setDetails(el.details.hidden));

    function setFileShare(percent) {
      const share = Math.min(70, Math.max(20, Math.round(percent)));
      el.files.style.flexBasis = share + "%";
      el.divider.setAttribute("aria-valuenow", String(share));
    }
    el.divider.addEventListener("keydown", event => {
      const current = Number(el.divider.getAttribute("aria-valuenow"));
      const sizes = { ArrowUp: current + 5, ArrowDown: current - 5, Home: 20, End: 70 };
      if (!Object.hasOwn(sizes, event.key)) return;
      event.preventDefault();
      setFileShare(sizes[event.key]);
    });
    el.divider.addEventListener("pointerdown", event => {
      if (event.button === 0) el.divider.setPointerCapture(event.pointerId);
    });
    el.divider.addEventListener("pointermove", event => {
      if (!el.divider.hasPointerCapture(event.pointerId)) return;
      const area = el.divider.parentElement.getBoundingClientRect();
      if (area.height) setFileShare(100 * (area.bottom - event.clientY) / area.height);
    });
    el.divider.addEventListener("dblclick", () => setFileShare(40));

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

    function renderTotal(attempted, counted, length, total) {
      const partial = counted > 0 && counted < length;
      const format = label => label.replace("{0}", counted).replace("{1}", length);
      let description;
      if (counted < length) {
        const coverage = document.createElement("span");
        coverage.id = "coverage";
        coverage.className = "status";
        coverage.textContent = !attempted ? S.statsPending : partial ? format(S.statsCoverage) : S.statsUnavailable;
        el.filesTotal.appendChild(coverage);
        description = coverage.textContent;
      }
      if (counted) {
        const node = statsNode(total);
        node.classList.add("files-total");
        el.filesTotal.appendChild(node);
        description = (partial ? format(S.statsScope) + " " : "") + statsDescription(total);
      }
      el.filesTotal.title = description;
      el.filesTotal.setAttribute("aria-label", description);
    }

    el.jumpMatch.addEventListener("click", function () {
      const matches = Array.from(el.filesBody.querySelectorAll(".path-match"));
      if (!matches.length) return;
      const current = matches.findIndex(row => row.dataset.path === selectedPath);
      const next = matches[(current + 1) % matches.length];
      selectPath(next.dataset.path);
      el.filesBody.focus({ preventScroll: true });
      next.scrollIntoView?.({ block: "nearest" });
    });

    function renderFiles() {
      notifySelection();
      showFiles(document.body.classList.contains("show-files"));
      const same = el.filesBody.dataset.revision === selectedRevision && el.filesBody.dataset.key === state.activeKey;
      const position = same ? filePosition() : undefined;
      el.filesBody.dataset.revision = selectedRevision || "";
      el.filesBody.dataset.key = state.activeKey || "";
      el.filesBody.textContent = "";
      el.filesBody.removeAttribute("aria-activedescendant");
      if (!same) {
        detailsPosition = undefined;
        setDetails(false);
        el.details.scrollTop = 0;
        el.files.scrollTop = el.filesBody.scrollTop = 0;
      }
      el.fullPath.textContent = selectedPath || "";
      el.fileCount.textContent = "";
      el.jumpMatch.hidden = true;
      el.jumpMatch.textContent = "";
      el.jumpMatch.removeAttribute("aria-label");
      el.filesTotal.textContent = "";
      el.filesTotal.removeAttribute("title");
      el.filesTotal.removeAttribute("aria-label");

      if (selectedRevision === undefined) {
        el.filesHeader.textContent = S.files;
        return;
      }

      const selected = findEntry(selectedRevision);
      el.filesHeader.textContent = S.changedFiles.replace("{0}", selectedRevision);
      el.messageButton.dataset.revision = "r" + selectedRevision;
      el.messageButton.setAttribute("aria-label", S.fullMessage + ": " + el.filesHeader.textContent);
      el.metadata.textContent = ["r" + selectedRevision, selected.author, formatDate(selected.date)].filter(Boolean).join(" · ");
      const message = selected.message || S.blankMessage;
      if (el.messageText.textContent !== message) el.messageText.textContent = message;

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
      const total = { added: 0, deleted: 0, modified: 0 };
      const terms = query.paths.filter(Boolean);
      let counted = 0;
      let matches = 0;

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

        const matched = terms.length && highlightPath(entry.path, name, dir, terms);
        if (matched) {
          row.classList.add("path-match");
          matches++;
        }

        // 差异按仓库根计算，只汇总当前修订清单中有统计的路径。
        const key = statPathKey(entry.path);
        const fileStats = revisionStats && Object.hasOwn(revisionStats, key) ? revisionStats[key] : undefined;
        const stats = statsNode(fileStats);
        if (!attempted) {
          stats.className = "stats stats-pending";
          stats.textContent = "…";
        } else if (fileStats) {
          counted++;
          total.added += fileStats.added;
          total.deleted += fileStats.deleted;
          total.modified += fileStats.modified;
          stats.title = statsDescription(fileStats);
        } else {
          stats.title = S.statsUnavailable;
        }
        row.setAttribute(
          "aria-label",
          (matched ? S.pathMatch + ", " : "") + action.title + ": " + entry.path +
            (attempted ? ", " + stats.title : "")
        );

        row.append(action, name, dir, stats);
        el.filesBody.appendChild(row);
      });
      if (matches) {
        el.jumpMatch.textContent = S.pathMatches.replace("{0}", matches);
        el.jumpMatch.setAttribute("aria-label", el.jumpMatch.textContent + ", " + S.jumpMatch);
        el.jumpMatch.hidden = false;
      }
      renderTotal(attempted, counted, paths.length, total);
      if (position) restoreFilePosition(position);
      revealPathMatch();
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
      // 平时分页跟随列表末尾。失败或加载全部时，重试和取消必须一直可见。
      const pinned = failed || isWalkRunning();
      const parent = pinned ? document.body : el.commits;
      if (el.footer.parentElement !== parent) parent.appendChild(el.footer);
      el.footer.classList.toggle("finished", state.isComplete && !failed && !state.loading);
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
        el.loadMoreHint.textContent = state.loading ? S.loading : state.entries.length ? S.allLoaded : "";
        return;
      }
      el.loadMore.hidden = isWalkRunning();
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
    let submenuAnchor;
    // `dismissed` 仅在 webview 整体失焦时使用：此时焦点已经离开本页，
    // 收起菜单/浮层后不应把焦点抢回 webview，内部隐藏项（更多菜单、排序按钮）
    // 也不必归还焦点。
    function closeMenu(restoreFocus, dismissed) {
      const focusedInside = el.menu.contains(document.activeElement);
      if (restoreFocus !== false && focusedInside && menuAnchor) menuAnchor.focus({preventScroll:true});
      menuAnchor = undefined;
      submenuAnchor = undefined;
      el.more.setAttribute("aria-expanded", "false");
      el.menu.className = "menu";
      el.menu.removeAttribute("aria-label");
      el.menu.textContent = "";
      if (dismissed && focusedInside && document.activeElement && document.activeElement.blur) document.activeElement.blur();
    }

    window.addEventListener("resize", () => {
      if (el.menu.classList.contains("open")) closeMenu();
      closeAsk(false);
      revealPathMatch();
    });

    // 焦点丢给编辑器、其他视图或别的窗口时，webview 收不到 document click；
    // 菜单与提问浮层必须自己收起，并且不能把焦点抢回 webview。
    window.addEventListener("blur", () => {
      closeMenu(false, true);
      closeAsk(false, true);
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      closeMenu(false, true);
      closeAsk(false, true);
    });

    /**
     * Place a submenu fly-out next to its trigger.
     *
     * The menu itself scrolls (`overflow: hidden auto`), which clips any
     * absolutely positioned descendant to the menu's box — a fly-out with
     * `left: 100%` is simply cut off and clicking the chevron looks like it
     * does nothing. The fly-out is therefore `position: fixed` and anchored
     * from the trigger's viewport rectangle: on the right when it fits, on
     * the left when only that side has room, and shifted up or clamped to the
     * viewport edge when it would otherwise run off-screen.
     */
    function placeSubmenu(trigger, sub) {
      if (!trigger || !sub || sub.hidden) return;
      const gap = 2;
      const edge = 4;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const tr = trigger.getBoundingClientRect
        ? trigger.getBoundingClientRect()
        : { left: 0, right: 0, top: 0, width: 0, height: 0 };
      // Measure at the origin so a previous placement never squeezes the
      // width through the viewport clamp.
      sub.style.left = "0px";
      sub.style.top = "0px";
      const sr = sub.getBoundingClientRect ? sub.getBoundingClientRect() : { width: 0, height: 0 };
      const width = sr.width || 0;
      const height = sr.height || 0;
      const spaceRight = vw - tr.right - gap - edge;
      const spaceLeft = tr.left - gap - edge;
      const flip = width > 0
        ? width > spaceRight && (width <= spaceLeft || spaceLeft > spaceRight)
        : false;
      let left = flip ? tr.left - gap - width : tr.right + gap;
      if (width > 0) left = Math.max(edge, Math.min(left, vw - width - edge));
      let top = tr.top - edge;
      if (height > 0 && top + height > vh - edge) top = vh - edge - height;
      top = Math.max(edge, top);
      sub.style.left = Math.round(left) + "px";
      sub.style.top = Math.round(top) + "px";
      sub.classList.toggle("flip", flip);
    }

    function positionOpenSubmenu() {
      const open = el.menu.querySelector('.menu-sub[data-open="true"]');
      if (!open) return;
      placeSubmenu(open.querySelector(".sub-trigger"), open.querySelector(".menu-submenu"));
    }

    el.menu.addEventListener("scroll", positionOpenSubmenu, { passive: true });

    function appendMenuItems(container, items) {
      items.forEach(function (spec) {
        if (spec === "-") {
          const sep = document.createElement("div");
          sep.className = "separator";
          sep.setAttribute("role", "separator");
          container.appendChild(sep);
          return;
        }
        if (spec.heading !== undefined) {
          const heading = document.createElement("div");
          heading.className = "menu-group";
          heading.setAttribute("role", "presentation");
          if (spec.icon) heading.appendChild(menuIcon(spec.icon));
          const text = document.createElement("span");
          text.textContent = spec.heading;
          heading.appendChild(text);
          container.appendChild(heading);
          return;
        }
        if (spec.items) {
          // Submenu: a menuitem that opens a fly-out on hover, focus or click.
          const wrap = document.createElement("div");
          wrap.className = "menu-sub";
          const trigger = document.createElement("button");
          trigger.type = "button";
          trigger.setAttribute("role", "menuitem");
          trigger.setAttribute("aria-haspopup", "menu");
          trigger.setAttribute("aria-expanded", "false");
          trigger.className = "item sub-trigger";
          if (spec.icon) trigger.appendChild(menuIcon(spec.icon));
          const text = document.createElement("span");
          text.textContent = spec.label;
          trigger.appendChild(text);
          const chevron = document.createElement("span");
          chevron.className = "sub-chevron";
          chevron.setAttribute("aria-hidden", "true");
          chevron.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';
          trigger.appendChild(chevron);
          const sub = document.createElement("div");
          sub.className = "menu-submenu";
          sub.setAttribute("role", "menu");
          sub.hidden = true;
          wrap.dataset.open = "false";
          // The fly-out's items are only materialised when it opens: hidden
          // buttons would otherwise join the menu's keyboard/pointer queries
          // and the tab order before the group is ever expanded.
          let populated = false;
          const close = function () {
            sub.hidden = true;
            wrap.dataset.open = "false";
            trigger.setAttribute("aria-expanded", "false");
            if (submenuAnchor === trigger) submenuAnchor = undefined;
          };
          const open = function () {
            // Only one fly-out at a time: hover moving to another group
            // closes the previous one.
            for (const other of Array.from(el.menu.querySelectorAll('.menu-sub[data-open="true"]'))) {
              if (other !== wrap) other.dataset.open = "auto-close";
            }
            for (const other of Array.from(el.menu.querySelectorAll('.menu-sub[data-open="auto-close"]'))) {
              other.dataset.open = "false";
              const otherSub = other.querySelector(".menu-submenu");
              const otherTrigger = other.querySelector(".sub-trigger");
              if (otherSub) otherSub.hidden = true;
              if (otherTrigger) otherTrigger.setAttribute("aria-expanded", "false");
            }
            if (!populated) {
              populated = true;
              appendMenuItems(sub, spec.items);
            }
            sub.hidden = false;
            placeSubmenu(trigger, sub);
            wrap.dataset.open = "true";
            trigger.setAttribute("aria-expanded", "true");
            submenuAnchor = trigger;
          };
          trigger.addEventListener("click", function (event) {
            event.stopPropagation();
            open();
          });
          const hoverOpen = function () {
            open();
          };
          const hoverLeave = function (event) {
            if (event && event.pointerType === "touch") return;
            const active = document.activeElement;
            if (active && (wrap.contains(active) || sub.contains(active))) return;
            close();
          };
          wrap.addEventListener("pointerenter", hoverOpen);
          sub.addEventListener("pointerenter", hoverOpen);
          wrap.addEventListener("pointerleave", hoverLeave);
          sub.addEventListener("pointerleave", hoverLeave);
          trigger.addEventListener("keydown", function (event) {
            if (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              open();
              const first = sub.querySelector("button");
              if (first) first.focus({ preventScroll: true });
            }
          });
          sub.addEventListener("keydown", function (event) {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              event.stopPropagation();
              close();
              trigger.focus({ preventScroll: true });
            }
          });
          // The fly-out comes first in DOM order so the trigger stays the
          // group's last child (`button:last-child` is the last menu item).
          wrap.appendChild(sub);
          wrap.appendChild(trigger);
          container.appendChild(wrap);
          return;
        }
        const item = document.createElement("button");
        item.type = "button";
        item.setAttribute("role","menuitem");
        item.className = "item";
        if (spec.icon) item.appendChild(menuIcon(spec.icon));
        const text = document.createElement("span");
        text.textContent = spec.label;
        item.appendChild(text);
        item.addEventListener("click", function () {
          closeMenu();
          spec.run();
        });
        container.appendChild(item);
      });
    }

    function openMenu(x, y, items, target) {
      menuAnchor = document.activeElement;
      submenuAnchor = undefined;
      el.menu.textContent = "";
      let label = S.more;
      if (target) {
        const heading = document.createElement("div");
        heading.className = "menu-object";
        heading.setAttribute("role", "presentation");
        const revision = document.createElement("strong");
        revision.textContent = "r" + target.revision;
        heading.appendChild(revision);
        label = S.revisionActions.replace("{0}", target.revision);
        if (target.path) {
          const file = document.createElement("span");
          file.textContent = target.path.split("/").slice(-2).join("/");
          heading.appendChild(file);
          heading.title = target.path;
          label += ": " + target.path;
        }
        el.menu.appendChild(heading);
      }
      el.menu.setAttribute("aria-label", label);
      appendMenuItems(el.menu, items);

      el.menu.classList.add("open");
      el.menu.scrollTop = 0;
      // 先选能完整容纳菜单的一侧；两侧都不足时贴近视口边缘。
      function position(point, size, limit) {
        const last = limit - size - 4;
        const start = point > last && point >= size + 4 ? point - size : point;
        return Math.max(4, Math.min(start, last)) + "px";
      }
      const rect = el.menu.getBoundingClientRect();
      el.menu.style.left = position(x, rect.width, window.innerWidth);
      el.menu.style.top = position(y, rect.height, window.innerHeight);
      const first = el.menu.querySelector("button");
      if (first) first.focus({ preventScroll: true });
    }

    el.more.addEventListener("click", () => {
      if (el.menu.classList.contains("open")) return closeMenu();
      const rect = el.more.getBoundingClientRect();
      const items = [];
      if (!sidebar) {
        items.push({ label: S.addSource, run: () => el.addSource.click() });
        if (!el.refresh.disabled) items.push({ label: S.refresh, run: () => el.refresh.click() });
      }
      if (!el.removeSource.disabled) items.push({ label: S.removeSource, run: () => el.removeSource.click() });
      if (items.length) items.push("-");
      for (const th of el.commitsTable.querySelectorAll("th[data-sort]")) {
        const active = sort.column === th.dataset.sort;
        const direction = active ? " · " + (sort.ascending ? S.ascending : S.descending) : "";
        items.push({ label: S[th.dataset.sort] + direction, run: () => th.click() });
      }
      el.more.setAttribute("aria-expanded", "true");
      openMenu(rect.right, rect.bottom, items);
    });

    // 独立菜单键释放时，原生事件会落到刚获得焦点的菜单项上。
    el.menu.addEventListener("contextmenu", event => event.preventDefault());
    // 只在指针移动时同步焦点，键盘导航不会被停留在原处的鼠标抢回。
    el.menu.addEventListener("pointermove", event => {
      const item = event.target.closest("button.item");
      if (item && item !== document.activeElement && event.pointerType !== "touch") {
        item.focus({ preventScroll: true });
      }
    });
    // Never let a press on a non-item (separator, group heading, blank menu
    // padding) blur the focused item to the body: the menu's key handler
    // would stop answering.
    el.menu.addEventListener("mousedown", function (event) {
      if (!event.target.closest("button")) event.preventDefault();
    });
    function closeSubmenu(wrap, returnFocus) {
      if (!wrap) return;
      const sub = wrap.querySelector(".menu-submenu");
      const trigger = wrap.querySelector(".sub-trigger");
      wrap.dataset.open = "false";
      if (sub) sub.hidden = true;
      if (trigger) trigger.setAttribute("aria-expanded", "false");
      if (returnFocus && trigger) trigger.focus({ preventScroll: true });
      if (submenuAnchor === trigger) submenuAnchor = undefined;
    }
    function openSubmenuInMenu() {
      return el.menu.querySelector('.menu-sub[data-open="true"]');
    }
    /** Buttons reachable by keyboard inside the currently active menu level. */
    function focusableItems() {
      const current = document.activeElement;
      const sub = current && current.closest ? current.closest(".menu-submenu:not([hidden])") : null;
      const scope = sub || el.menu;
      return Array.from(scope.querySelectorAll("button")).filter(function (button) {
        const owner = button.closest(".menu-submenu");
        return !owner || !owner.hidden;
      });
    }
    el.menu.addEventListener("keydown", function(event) {
      if (event.key === "Tab") {closeMenu(); return;}
      if (!["ArrowUp","ArrowDown","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const items = focusableItems();
      if (!items.length) return;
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
      if (revision !== selectedRevision) selectedPath = undefined;
      selectedRevision = revision;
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
      document.body.classList.toggle("comparing", active);
      el.compare.hidden = active;
      el.compareBar.hidden = !active;
      if (!active) {
        return;
      }
      const visible = visibleEntries().some(function (row) {
        return row.revision === compareFrom;
      });
      const [before, after] = (compact ? S.compareShort : S.compareFromLabel).split("{0}");
      const revision = document.createElement("strong");
      revision.textContent = compareFrom;
      el.compareBarLabel.replaceChildren(before, revision, after || "");
      if (!visible) {
        const hint = document.createElement("span");
        hint.textContent = " · " + (compact ? S.hidden : S.compareAnchorFiltered);
        el.compareBarLabel.appendChild(hint);
      }
      el.compareBarLabel.title = el.compareBarLabel.textContent;
    }

    el.compare.addEventListener("click", () => {
      if (selectedRevision === undefined) return;
      showSearch(false);
      showFiles(false);
      toggleCompareFrom(selectedRevision);
      el.commitsTable.focus({ preventScroll: true });
    });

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

    // 只横向滚动被裁剪的字段，保留完整路径、行高和清单的纵向位置。
    function revealPathMatch() {
      if (el.files.hidden || !selectedPath || el.jumpMatch.hidden) return;
      const row = el.filesBody.querySelector(".selected.path-match");
      if (!row) return;
      for (const field of row.querySelectorAll(".name, .dir")) {
        const mark = field.querySelector(".found");
        if (!mark || field.scrollWidth <= field.clientWidth) continue;
        const view = field.getBoundingClientRect();
        const hit = mark.getBoundingClientRect();
        if (hit.left < view.left || hit.right > view.right) {
          field.scrollLeft += hit.left - view.left - Math.max(0, (view.width - hit.width) / 2);
        }
      }
    }

    function selectPath(path) {
      selectedPath = path;
      el.fullPath.textContent = path;
      applyFileSelection();
      revealPathMatch();
    }

    function applyCommitSelection() {
      const rows = el.commitsBody.querySelectorAll("tr[data-revision]");
      let activeId;
      rows.forEach(tr => {
        const selected = tr.dataset.revision === selectedRevision;
        const anchor = tr.dataset.revision === compareFrom;
        tr.classList.toggle("selected", selected);
        tr.setAttribute("aria-selected", String(selected));
        if (selected) activeId = tr.id;
        if (anchor === tr.classList.contains("compare-from")) return;
        tr.classList.toggle("compare-from", anchor);
        const cell = tr.querySelector(".cell-revision");
        if (anchor) {
          tr.setAttribute("aria-describedby", "compareBarLabel");
          const marker = document.createElement("span");
          marker.className = "compare-marker";
          marker.setAttribute("aria-hidden", "true");
          marker.textContent = " ⇄";
          cell.appendChild(marker);
          cell.title = S.compareAnchor;
        } else {
          tr.removeAttribute("aria-describedby");
          cell.querySelector(".compare-marker")?.remove();
          cell.removeAttribute("title");
        }
      });
      if (activeId) el.commitsTable.setAttribute("aria-activedescendant", activeId);
      else el.commitsTable.removeAttribute("aria-activedescendant");
    }

    function applyFileSelection() {
      const rows = el.filesBody.querySelectorAll(".file-row");
      Array.prototype.forEach.call(rows, function (row) {
        const selected = row.dataset.path === selectedPath;
        if (!selected && row.classList.contains("selected")) {
          for (const field of row.querySelectorAll(".name, .dir")) field.scrollLeft = 0;
        }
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

    let pendingSource;
    el.source.addEventListener("change", function () {
      pendingSource = el.source.value;
      closeMenu();
      closeAsk(false);
      selectedRevision = selectedPath = compareFrom = requestedSelection = undefined;
      loadingAll = false;
      // 保留筛选条件和来源列表，不让输入、排序或虚拟滚动重新挂载旧数据。
      state = {
        sources: state.sources, activeKey: pendingSource, entries: [], paths: {}, stats: {},
        loading: true, isComplete: true,
        aiEnabled: state.aiEnabled, aiModelName: state.aiModelName
      };
      render();
      post("selectSource", { key: pendingSource });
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
      query = parseQuery(filterText);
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

    // 鼠标和键盘共用入口；比较时只能选择另一端，不能同时打开单文件差异。
    function activateRevision(revision) {
      const entry = findEntry(revision);
      if (!entry) return;
      if (revision !== selectedRevision) selectRevision(revision);
      if (compareFrom !== undefined) {
        if (compareFrom !== revision) runCompare(compareFrom, revision);
        return;
      }
      const paths = state.paths[revision] || [];
      if (paths.length === 1) runAction("openDiff", commandFor(entry, paths[0]));
      else enterFiles(true);
    }

    let comparedOnClick = false;
    el.commitsBody.addEventListener("click", function (event) {
      const tr = event.target.closest("tr");
      if (!tr || !tr.dataset.revision) {
        return;
      }
      el.commitsTable.focus({preventScroll:true});
      if (event.detail < 2) comparedOnClick = false;
      if (event.detail > 1) return;
      if (event.ctrlKey || event.metaKey) {
        toggleCompareFrom(tr.dataset.revision);
      } else if (compareFrom !== undefined) {
        comparedOnClick = true;
        activateRevision(tr.dataset.revision);
      } else {
        selectRevision(tr.dataset.revision);
      }
    });

    el.commitsBody.addEventListener("dblclick", function (event) {
      const tr = event.target.closest("tr[data-revision]");
      if (!tr || comparedOnClick || event.ctrlKey || event.metaKey) return;
      activateRevision(tr.dataset.revision);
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
      const clickPoint = { x: event.clientX, y: event.clientY };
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
            label: compareFrom === entry.revision ? S.compareClear : S.compare,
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

      if (aiEnabled()) {
        const rangeItem =
          compareFrom !== undefined && compareFrom !== entry.revision
            ? {
                label: S.analyzeRange.replace("{0}", compareFrom).replace("{1}", entry.revision),
                icon: "range",
                run: function () {
                  runAction("analyzeRange", Object.assign(commandFor(entry), { from: compareFrom }));
                }
              }
            : null;
        const fixedItems = [
          {
            label: S.analyzeRevision,
            icon: "sparkle",
            run: function () {
              runAction("analyzeRevision", commandFor(entry));
            }
          },
          {
            label: S.reviewRevision,
            icon: "review",
            run: function () {
              runAction("reviewRevision", commandFor(entry));
            }
          },
          {
            label: S.purposeRevision,
            icon: "purpose",
            run: function () {
              runAction("purposeRevision", commandFor(entry));
            }
          },
          {
            label: S.testsRevision,
            icon: "tests",
            run: function () {
              runAction("testsRevision", commandFor(entry));
            }
          }
        ];
        if (rangeItem) fixedItems.unshift(rangeItem);
        menu.push(
          "-",
          { heading: S.aiGroup, icon: "sparkle" },
          {
            label: S.askAi,
            icon: "chat",
            run: function () {
              openAsk("askRevision", entry.revision, undefined, commandFor(entry), clickPoint.x, clickPoint.y);
            }
          },
          {
            label: S.aiGroup,
            icon: "sparkle",
            items: fixedItems
          }
        );
      }

      if (entry.revision !== selectedRevision) selectRevision(entry.revision);
      openMenu(event.clientX, event.clientY, menu, commandFor(entry));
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
      const clickPoint = { x: event.clientX, y: event.clientY };

      openMenu(clickPoint.x, clickPoint.y, [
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
        },
        ...(aiEnabled() ? [
          "-",
          { heading: S.aiGroup, icon: "sparkle" },
          {
            label: S.analyzeFile,
            icon: "file",
            run: function () {
              runAction("analyzeFile", commandFor(entry, pathEntry));
            }
          },
          {
            label: S.askAi,
            icon: "chat",
            run: function () {
              openAsk("askFile", entry.revision, pathEntry, commandFor(entry, pathEntry), clickPoint.x, clickPoint.y);
            }
          }
        ] : [])
      ], commandFor(entry, pathEntry));
    });

    // ---------------------------------------------------------------------
    // Lightweight "Ask AI" popover: context chips, suggestion chips and the
    // question field. Enter sends, Shift+Enter inserts a newline, Esc cancels.
    // ---------------------------------------------------------------------
    let askAnchor;
    let askTarget = null;

    function aiEnabled() {
      // Tolerate states from older hosts (and the initial default) where the
      // flag was not posted yet.
      return state.aiEnabled !== false;
    }

    function closeAsk(restoreFocus, dismissed) {
      if (el.askPopover.hidden) return;
      const focusedInside = el.askPopover.contains(document.activeElement);
      el.askPopover.hidden = true;
      el.askPopover.classList.remove("open");
      el.askInput.value = "";
      el.askSend.disabled = true;
      askTarget = null;
      if (restoreFocus && askAnchor && askAnchor.focus) {
        askAnchor.focus({ preventScroll: true });
      } else if (dismissed && focusedInside && document.activeElement && document.activeElement.blur) {
        document.activeElement.blur();
      }
      askAnchor = undefined;
    }

    function positionAsk(x, y) {
      const rect = el.askPopover.getBoundingClientRect();
      const width = rect.width || 340;
      const height = rect.height || 260;
      const left = Math.max(6, Math.min(x, window.innerWidth - width - 6));
      const top = y + height + 8 > window.innerHeight && y - height - 6 >= 6
        ? y - height - 6
        : Math.max(6, Math.min(y, window.innerHeight - height - 6));
      el.askPopover.style.left = left + "px";
      el.askPopover.style.top = top + "px";
    }

    function askChips(target) {
      const chips = ["r" + target.revision];
      if (target.path) {
        const name = target.path.split("/").filter(Boolean).pop();
        if (name) chips.push(name);
        // `action` is the row command (askFile); `actionCode` is the SVN
        // letter (A/D/M/R) shown as a readable chip.
        if (target.actionCode) chips.push(S.actions[target.actionCode] || target.actionCode);
      } else if (target.entry && target.entry.author) {
        chips.push(target.entry.author);
      }
      return chips;
    }

    function openAsk(action, revision, pathEntry, args, x, y) {
      closeMenu();
      askAnchor = document.activeElement;
      askTarget = { action: action, revision: revision, path: pathEntry ? pathEntry.path : undefined, actionCode: pathEntry ? pathEntry.action : undefined, entry: findEntry(revision), args: args };
      el.askTitle.textContent = S.askTitle;
      el.askContext.textContent = "";
      askChips(askTarget).forEach(function (chip) {
        const tag = document.createElement("span");
        tag.className = "ask-chip";
        tag.setAttribute("role", "listitem");
        tag.textContent = chip;
        el.askContext.appendChild(tag);
      });
      el.askSuggest.textContent = "";
      [S.askSuggestReview, S.askSuggestRisks, S.askSuggestTests, S.askSuggestSimplify].forEach(function (text) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "ask-suggest-chip";
        chip.textContent = text;
        chip.addEventListener("click", function () {
          el.askInput.value = text;
          el.askSend.disabled = false;
          el.askInput.focus();
        });
        el.askSuggest.appendChild(chip);
      });
      el.askInput.value = "";
      el.askInput.placeholder = S.askPlaceholder;
      el.askInput.setAttribute("aria-label", S.askTitle);
      el.askHint.textContent = "";
      el.askSend.disabled = true;
      el.askPopover.hidden = false;
      el.askPopover.classList.add("open");
      positionAsk(x, y);
      el.askInput.focus({ preventScroll: false });
    }

    function submitAsk() {
      if (!askTarget) return;
      const question = el.askInput.value.trim();
      if (!question) return;
      const target = askTarget;
      const args = Object.assign({}, target.args, { question: question });
      closeAsk(true);
      runAction(target.action, args);
    }

    el.askClose.addEventListener("click", function () { closeAsk(true); });
    el.askCancel.addEventListener("click", function () { closeAsk(true); });
    el.askSend.addEventListener("click", submitAsk);
    el.askInput.addEventListener("input", function () {
      el.askSend.disabled = !el.askInput.value.trim();
    });
    el.askInput.addEventListener("keydown", function (event) {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submitAsk();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAsk(true);
      }
    });

    document.addEventListener("click", function (event) {
      // composedPath() is captured at dispatch time: the "Ask AI…" item
      // clears the menu before the click bubbles here, which detaches the
      // target — contains() would then report it as outside and close the
      // popover the same click just opened.
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      const inside = node => path.includes(node) || el.menu.contains(event.target);
      if (!el.filterHelp.contains(event.target) && !el.filterHint.contains(event.target)) setHelp(false);
      if (!inside(el.menu) && !el.more.contains(event.target)) {
        closeMenu();
      }
      if (
        !el.askPopover.hidden &&
        !el.askPopover.contains(event.target) &&
        !inside(el.menu)
      ) {
        closeAsk(false);
      }
    });

    el.commitsTable.querySelector("thead").addEventListener("keydown", event => {
      if (event.key !== "Escape" && !event.ctrlKey && !event.metaKey) event.stopPropagation();
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.target.click();
      }
    });

    function openRowMenu(row) {
      const rect = row.getBoundingClientRect();
      // VS Code 根据 defaultPrevented 判断是否还要弹出宿主菜单。
      row.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 12,
        clientY: rect.bottom
      }));
    }

    function navigate(event, files) {
      if (event.isComposing || event.target.closest("button")) return;
      const menuKey = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
      if (event.key === "Enter" && !files && selectedRevision !== undefined) {
        event.preventDefault();
        if (!event.repeat) activateRevision(selectedRevision);
        return;
      }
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
        else if (!menuKey) return;
        event.preventDefault();
        // 菜单由行的 contextmenu 统一处理，避免重建当前修订的文件清单。
        if (!menuKey) selectRevision(dataRows[index].revision);

        const rowH = virtual.rowHeight;
        const { marker: mi } = baseLayout(dataRows, state.baseRevision);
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
        if (menuKey) openRowMenu(tr);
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
        return;
      } else if (menuKey && current >= 0) {
        event.preventDefault();
        openRowMenu(rows[current]);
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
      // 鼠标按下也会触发 focus，此时滚动会把正要点击的行移走。
      if (selectedPath || el.filesBody.querySelector(".file-row:active")) return;
      const match = el.filesBody.querySelector(".file-row.path-match");
      const row = match || el.filesBody.querySelector(".file-row");
      if (!row) return;
      selectPath(row.dataset.path);
      match?.scrollIntoView?.({ block: "nearest" });
    });

    window.addEventListener("message", function (event) {
      const message = event.data;
      switch (message.command) {
        case "state":
          // 切源途中可能收到旧源排队的统计结果。目标已移除时接受宿主的回退选择。
          if (pendingSource !== undefined && message.state.activeKey !== pendingSource &&
              message.state.sources.some(source => source.key === pendingSource)) return;
          pendingSource = undefined;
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
      if (event.isComposing) return;
      if (event.key === "Escape") {
        // Layered exit: menu / ask popover first (whichever is on top), then
        // the temporary panes, then compare mode — one press peels one layer,
        // never several at once.
        if (event.target === el.askInput) {
          // Handled by the textarea itself (keeps the caret / returns focus).
          return;
        }
        if (!el.askPopover.hidden) { closeAsk(true); }
        else if (el.menu.classList.contains("open")) closeMenu();
        else if (!el.filterHint.hidden) { setHelp(false); el.filterHelp.focus(); }
        else if (!el.details.hidden && !el.files.hidden) { setDetails(false); el.messageButton.focus(); }
        else if (document.body.classList.contains("show-files")) enterFiles(false);
        else if (document.body.classList.contains("searching") || document.activeElement === el.filter) {
          showSearch(false);
          if (!el.commitsTable.hidden) el.commitsTable.focus({ preventScroll: true });
          else el.emptyAction.focus({ preventScroll: true });
        } else if (compareFrom !== undefined) el.compareBarClear.click();
        else return;
        event.preventDefault();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !el.filter.disabled) {
        event.preventDefault();
        showSearch(true);
        el.filter.select();
      }
    });

    render();
    post("ready");
  })();
