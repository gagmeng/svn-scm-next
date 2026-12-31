"use strict";

(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const T = (key, ...args) => {
    let text = (analysisTexts && analysisTexts[key]) || key;
    args.forEach((value, index) => {
      text = text.split(`{${index}}`).join(String(value));
    });
    return text;
  };

  function post(command, payload) {
    vscode.postMessage({ command, ...(payload || {}) });
  }

  function icon(name) {
    const span = document.createElement("span");
    span.className = "icon";
    span.setAttribute("aria-hidden", "true");
    span.innerHTML = (analysisIcons && analysisIcons[name]) || "";
    return span;
  }

  /** Label a button: icon (trusted inline SVG) + text node. */
  function setButton(button, iconName, label, title) {
    button.textContent = "";
    if (iconName) button.appendChild(icon(iconName));
    const text = document.createElement("span");
    text.textContent = label;
    button.appendChild(text);
    if (title) button.title = title;
    button.setAttribute("aria-label", title || label);
  }

  const el = {
    app: $("app"),
    pageTitle: $("pageTitle"),
    modelChip: $("modelChip"),
    settingsButton: $("settingsButton"),
    contextRow: $("contextRow"),
    contextChips: $("contextChips"),
    contextLabel: $("contextLabel"),
    metaRow: $("metaRow"),
    notice: $("notice"),
    loadingNotice: $("loadingNotice"),
    transcript: $("transcript"),
    contextPanel: $("contextPanel"),
    contextToggle: $("contextToggle"),
    contextDiff: $("contextDiff"),
    errorBanner: $("errorBanner"),
    errorIcon: $("errorIcon"),
    errorText: $("errorText"),
    errorRetry: $("errorRetry"),
    errorSettings: $("errorSettings"),
    followUpLabelEl: $("followUpLabelEl"),
    composerIcon: $("composerIcon"),
    followUp: $("followUp"),
    composerHint: $("composerHint"),
    stopButton: $("stopButton"),
    copyButton: $("copyButton"),
    exportButton: $("exportButton"),
    sendButton: $("sendButton")
  };

  /** Latest session state from the host; null while none is loaded. */
  let state = null;
  let loading = false;
  let loadError;
  let contextOpen = false;
  /** Index of the turn node currently mounted, per child position. */
  let turnNodes = [];
  let hintTimer = 0;

  // -------------------------------------------------------------------------
  // Markdown: escape first, then decorate. Nothing from the model is ever
  // inserted as HTML; links are limited to http(s) and mailto.
  // -------------------------------------------------------------------------

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHref(raw) {
    const url = raw.replace(/&amp;/g, "&").trim();
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
      return raw;
    }
    return null;
  }

  function inline(raw) {
    const codes = [];
    let text = escapeHtml(raw).replace(/`([^`]+)`/g, (_, code) => {
      const token = `\u0000${codes.length}\u0000`;
      codes.push(`<code>${code}</code>`);
      return token;
    });
    // [label](url) — only http(s)/mailto survive; anything else keeps the label.
    text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, url) => {
      const href = safeHref(url);
      if (!href) return label;
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
    text = text.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
    text = text.replace(/\u0000(\d+)\u0000/g, (_, index) => codes[Number(index)]);
    return text;
  }

  function splitRow(line) {
    return line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map(cell => cell.trim());
  }

  function renderMarkdown(source) {
    const lines = String(source == null ? "" : source)
      .replace(/\r\n?/g, "\n")
      .split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
      if (fence) {
        const marker = fence[1];
        const lang = fence[2];
        const body = [];
        i++;
        while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) {
          body.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        out.push(
          `<pre class="code"><code${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}>${escapeHtml(body.join("\n"))}</code></pre>`
        );
        continue;
      }
      if (/^\s*$/.test(line)) {
        i++;
        continue;
      }
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        const level = Math.min(6, heading[1].length + 2);
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        i++;
        continue;
      }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        out.push("<hr>");
        i++;
        continue;
      }
      const quote = /^\s*>\s?(.*)$/.exec(line);
      if (quote) {
        const body = [];
        while (i < lines.length && /^\s*>\s?(.*)$/.test(lines[i])) {
          body.push(/^\s*>\s?(.*)$/.exec(lines[i])[1]);
          i++;
        }
        out.push(`<blockquote>${renderMarkdown(body.join("\n"))}</blockquote>`);
        continue;
      }
      // Table: header row, separator row of dashes, then body rows.
      if (
        line.includes("|") &&
        i + 1 < lines.length &&
        /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])
      ) {
        const header = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i])) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        const head = header.map(cell => `<th>${inline(cell)}</th>`).join("");
        const body = rows
          .map(row => `<tr>${row.map(cell => `<td>${inline(cell)}</td>`).join("")}</tr>`)
          .join("");
        out.push(
          `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
        );
        continue;
      }
      const listMatch = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (listMatch) {
        const ordered = /\d/.test(listMatch[2]);
        const items = [];
        while (i < lines.length) {
          const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (!m || /\d/.test(m[2]) !== ordered) break;
          const item = [m[3]];
          i++;
          while (
            i < lines.length &&
            /^\s{2,}\S/.test(lines[i]) &&
            !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])
          ) {
            item.push(lines[i].trim());
            i++;
          }
          items.push(`<li>${inline(item.join("\n"))}</li>`);
        }
        out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
        continue;
      }
      // Paragraph: consecutive plain lines joined by line breaks.
      const para = [line];
      i++;
      while (
        i < lines.length &&
        !/^\s*$/.test(lines[i]) &&
        !/^\s*(```|~~~)/.test(lines[i]) &&
        !/^#{1,6}\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^(\s*)([-*+]|\d+[.)])\s+/.test(lines[i]) &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
        !(
          lines[i].includes("|") &&
          i + 1 < lines.length &&
          /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])
        )
      ) {
        para.push(lines[i]);
        i++;
      }
      out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    }
    return out.join("");
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function nearBottom() {
    const doc = document.documentElement;
    return doc.scrollHeight - window.scrollY - window.innerHeight < 90;
  }

  function scrollToBottom() {
    window.scrollTo({ top: document.documentElement.scrollHeight });
  }

  function renderHeader() {
    const hasState = !!state;
    el.contextRow.hidden = !hasState;
    el.metaRow.hidden = !hasState;
    el.contextPanel.hidden = !hasState || !state.diff;
    el.loadingNotice.hidden = !loading;
    el.app.classList.toggle("loading", loading);

    if (state) {
      el.contextChips.textContent = "";
      (state.chips || []).forEach(chip => {
        const tag = document.createElement("span");
        tag.className = "context-chip";
        tag.setAttribute("role", "listitem");
        tag.textContent = chip;
        el.contextChips.appendChild(tag);
      });
      el.contextLabel.textContent = state.label || "";
      el.contextLabel.title = state.label || "";
    } else {
      el.contextChips.textContent = "";
      el.contextLabel.textContent = "";
    }

    // Model chip and settings entry.
    const modelName = state && state.modelName ? state.modelName : "";
    if (modelName) {
      el.modelChip.textContent = `${T("model")}: ${modelName}`;
      el.modelChip.title = modelName;
      el.modelChip.hidden = false;
    } else {
      el.modelChip.textContent = "";
      el.modelChip.hidden = true;
    }
    el.settingsButton.hidden = !state || (!!modelName && !state.configError);
    el.settingsButton.title = T("openSettings");
    el.settingsButton.setAttribute("aria-label", T("openSettings"));

    // Meta: author / date / message / question.
    el.metaRow.textContent = "";
    if (state) {
      const meta = state.meta || {};
      function kv(label, value) {
        if (!value) return;
        const pair = document.createElement("div");
        pair.className = "meta-pair";
        const key = document.createElement("span");
        key.className = "meta-key";
        key.textContent = label;
        const val = document.createElement("span");
        val.className = "meta-value";
        val.textContent = value;
        val.title = value;
        pair.appendChild(key);
        pair.appendChild(val);
        el.metaRow.appendChild(pair);
      }
      if (state.kind === "range" && meta.from !== undefined && meta.to !== undefined) {
        kv(T("ctxRange"), "r" + meta.from + "..r" + meta.to);
      } else {
        kv(T("ctxRevision"), "r" + meta.revision);
      }
      if (meta.path) kv(T("ctxFile"), meta.path);
      if (meta.author) kv(T("author"), meta.author);
      if (meta.date) kv(T("date"), meta.date);
      if (meta.message) kv(T("message"), String(meta.message).split(/\r?\n/)[0]);
      if (state.kind === "ask" && meta.question) kv(T("ctxQuestion"), meta.question);
    }

    // Notices: truncation, skipped binaries, cancellation.
    const notices = [];
    if (state) {
      if (state.truncated) notices.push(T("truncated"));
      if (state.skippedBinary && state.skippedBinary.length) {
        notices.push(T("binarySkipped", state.skippedBinary.join(", ")));
      }
      if (state.notice) notices.push(state.notice);
    }
    el.notice.textContent = notices.join(" ");
    el.notice.hidden = notices.length === 0;

    // Prepared diff disclosure.
    if (state && state.diff) {
      el.contextDiff.textContent = state.diff;
      el.contextToggle.textContent = contextOpen ? T("hideDiff") : T("showDiff");
      el.contextToggle.setAttribute("aria-expanded", String(contextOpen));
      el.contextDiff.hidden = !contextOpen;
    } else {
      el.contextDiff.textContent = "";
      el.contextDiff.hidden = true;
    }
  }

  function roleLabel(role) {
    return role === "user" ? T("you") : T("assistant");
  }

  function buildTurnNode(turn) {
    const article = document.createElement("article");
    article.className = `turn ${turn.role} status-${turn.status || "done"}`;
    article.dataset.role = turn.role;
    article.dataset.status = turn.status || "done";

    const head = document.createElement("div");
    head.className = "turn-head";
    const who = document.createElement("span");
    who.className = "turn-who";
    who.appendChild(icon(turn.role === "user" ? "user" : "sparkle"));
    const whoText = document.createElement("span");
    whoText.textContent = roleLabel(turn.role);
    who.appendChild(whoText);
    head.appendChild(who);
    if (turn.role === "assistant" && turn.model) {
      const model = document.createElement("span");
      model.className = "turn-model";
      model.textContent = turn.model;
      model.title = turn.model;
      head.appendChild(model);
    }
    if (turn.role === "assistant" && turn.status === "streaming") {
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      head.appendChild(spinner);
      const working = document.createElement("span");
      working.className = "turn-status";
      working.textContent = T("working");
      head.appendChild(working);
    } else if (turn.role === "assistant" && turn.status === "stopped") {
      const stopped = document.createElement("span");
      stopped.className = "turn-status";
      stopped.textContent = T("stopped");
      head.appendChild(stopped);
    }
    article.appendChild(head);

    const body = document.createElement("div");
    body.className = "turn-body";
    if (turn.role === "assistant") {
      body.innerHTML = renderMarkdown(turn.text || "");
      if (!String(turn.text || "").trim() && turn.status === "streaming") {
        body.classList.add("pending");
      }
    } else {
      const text = document.createElement("div");
      text.className = "turn-text";
      text.textContent = turn.text || "";
      body.appendChild(text);
    }
    article.appendChild(body);

    if (turn.role === "assistant" && turn.status === "error") {
      const alert = document.createElement("div");
      alert.className = "turn-error";
      alert.setAttribute("role", "alert");
      alert.appendChild(icon("alert"));
      const copy = document.createElement("div");
      copy.className = "turn-error-copy";
      const title = document.createElement("strong");
      title.textContent = T("requestFailed");
      copy.appendChild(title);
      if (turn.configError) {
        const hint = document.createElement("p");
        hint.textContent = T("modelSettingsHint");
        copy.appendChild(hint);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "secondary small";
        setButton(open, "settings", T("openSettings"));
        open.addEventListener("click", () => post("openSettings"));
        copy.appendChild(open);
      } else if (turn.error) {
        const detail = document.createElement("p");
        detail.textContent = turn.error;
        copy.appendChild(detail);
      }
      alert.appendChild(copy);
      article.appendChild(alert);
    }
    return article;
  }

  function renderTurns() {
    el.transcript.textContent = "";
    turnNodes = [];
    if (!state) return;
    const turns = state.turns || [];
    turns.forEach(turn => {
      const node = buildTurnNode(turn);
      el.transcript.appendChild(node);
      turnNodes.push(node);
    });
    if (turns.length === 0 && !state.busy) {
      const empty = document.createElement("p");
      empty.className = "empty-note";
      empty.textContent = state.error || "";
      if (state.error) el.transcript.appendChild(empty);
    }
  }

  function updateTurnNode(index) {
    if (!state) return;
    const turn = state.turns && state.turns[index];
    const existing = turnNodes[index];
    if (!turn) return;
    const status = turn.status || "done";
    const stick = nearBottom();
    if (!existing || existing.dataset.role !== turn.role || existing.dataset.status !== status) {
      const node = buildTurnNode(turn);
      if (existing && existing.parentNode === el.transcript) {
        el.transcript.replaceChild(node, existing);
      } else {
        el.transcript.appendChild(node);
      }
      turnNodes[index] = node;
    } else if (turn.role === "assistant") {
      const body = existing.querySelector(".turn-body");
      if (body) {
        body.innerHTML = renderMarkdown(turn.text || "");
        body.classList.toggle("pending", !String(turn.text || "").trim() && status === "streaming");
      }
    }
    if (stick) scrollToBottom();
  }

  function renderBanner() {
    const configError = !!(state && state.configError);
    const turns = (state && state.turns) || [];
    const last = turns[turns.length - 1];
    let message = state && state.error ? state.error : loadError;
    if (!message && state && !state.busy && last && last.role === "assistant") {
      if (last.status === "error") {
        message = configError
          ? T("modelSettingsHint")
          : last.error || T("requestFailed");
      } else if (last.status === "stopped") {
        message = (state && state.notice) || T("stopped");
      }
    }
    const show = !!message;
    el.errorBanner.hidden = !show;
    if (!show) {
      el.errorRetry.hidden = true;
      el.errorSettings.hidden = true;
      return;
    }
    el.errorText.textContent = message;
    const canRetry =
      !!state &&
      !state.busy &&
      !loading &&
      !configError &&
      !!last &&
      last.role === "assistant" &&
      (last.status === "error" || last.status === "stopped") &&
      turns.length >= 2;
    el.errorRetry.hidden = !canRetry;
    el.errorSettings.hidden = !configError;
  }

  function renderComposer() {
    const busy = !!(state && state.busy) || loading;
    el.followUpLabelEl.textContent = T("followUpLabel");
    el.followUp.placeholder = T("followUpPlaceholder");
    el.followUp.disabled = busy || !state;
    el.followUp.setAttribute("aria-label", T("followUpLabel"));
    setButton(el.sendButton, "send", T("send"));
    el.sendButton.disabled = busy || !state || !el.followUp.value.trim();
    setButton(el.stopButton, "stop", T("stop"));
    el.stopButton.hidden = !(state && state.busy);
    setButton(el.copyButton, "copy", T("copy"));
    setButton(el.exportButton, "export", T("exportDoc"));
    const turns = (state && state.turns) || [];
    const hasAnswer = turns.some(turn => turn.role === "assistant" && String(turn.text || "").trim());
    el.copyButton.disabled = !hasAnswer;
    el.exportButton.disabled = !hasAnswer && turns.length === 0;
    if (!hintTimer) {
      el.composerHint.textContent = state && state.busy ? T("working") : "";
    }
    el.app.dataset.busy = state && state.busy ? "true" : "false";
  }

  function render() {
    renderHeader();
    renderTurns();
    renderBanner();
    renderComposer();
    if (loading) scrollToBottom();
  }

  function flashHint(text) {
    if (hintTimer) clearTimeout(hintTimer);
    el.composerHint.textContent = text;
    hintTimer = setTimeout(() => {
      hintTimer = 0;
      el.composerHint.textContent = state && state.busy ? T("working") : "";
    }, 1800);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  el.settingsButton.appendChild(icon("settings"));
  el.settingsButton.addEventListener("click", () => post("openSettings"));
  el.composerIcon.innerHTML = (analysisIcons && analysisIcons.chat) || "";
  el.errorIcon.innerHTML = (analysisIcons && analysisIcons.alert) || "";

  el.contextToggle.addEventListener("click", () => {
    contextOpen = !contextOpen;
    renderHeader();
  });

  el.errorSettings.addEventListener("click", () => post("openSettings"));
  el.errorRetry.addEventListener("click", () => post("retry"));

  el.stopButton.addEventListener("click", () => post("stop"));

  el.copyButton.addEventListener("click", () => post("copy"));

  el.exportButton.addEventListener("click", () => post("export"));

  function submit() {
    const question = el.followUp.value.trim();
    if (!question || !state || state.busy) return;
    el.followUp.value = "";
    el.sendButton.disabled = true;
    post("ask", { question });
  }

  el.sendButton.addEventListener("click", submit);
  el.followUp.addEventListener("input", () => {
    el.sendButton.disabled = !state || state.busy || !el.followUp.value.trim();
  });
  el.followUp.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (state && state.busy) post("stop");
      else el.followUp.blur();
    }
  });

  window.addEventListener("message", event => {
    const message = event.data;
    if (!message || typeof message.command !== "string") return;
    switch (message.command) {
      case "session": {
        const previousKey = state ? `${state.label}|${state.kind}` : "";
        state = message.state || null;
        loading = !!message.loading;
        loadError = message.error;
        if (!state) {
          contextOpen = false;
        } else if (previousKey !== `${state.label}|${state.kind}`) {
          contextOpen = false;
        }
        render();
        break;
      }
      case "turn": {
        if (!state || !Array.isArray(state.turns)) break;
        if (typeof message.index !== "number" || !message.turn) break;
        state.turns[message.index] = message.turn;
        updateTurnNode(message.index);
        renderComposer();
        renderBanner();
        break;
      }
      case "copyResult": {
        flashHint(message.ok ? T("copied") : T("copyFailed"));
        break;
      }
      case "exportResult": {
        if (message.cancelled) break;
        flashHint(message.ok ? T("exported") : T("exportFailed"));
        break;
      }
      default:
        break;
    }
  });

  render();
  post("ready");
})();
