// Inlined by commitMessageHtml with the panel nonce and initialMessage.
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
const form = document.querySelector("form");
const list = document.querySelector(".list");
const pathQuery = byId("pathQuery");
const text = byId("message");
const commit = byId("commit");
const pick = byId("pickCommitMessage");
const restore = byId("restoreDraft");
const choice = byId("historyChoice");
const candidate = byId("candidate");
const messageLabel = byId("messageLabel");
const candidateLabel = byId("candidateLabel");
const question = byId("question");
const hasPaths = !commit.disabled;
let finished = false;
let composing = false;
let picking = false;
let backup;
let previewOrigin;

text.value = initialMessage;
text.focus();

function finish(command) {
  if (finished) return;
  finished = true;
  text.readOnly = true;
  if (pathQuery) pathQuery.disabled = true;
  for (const button of form.querySelectorAll("button")) button.disabled = true;
  vscode.postMessage(command);
}

// 只有明确激活提交按钮或在草稿里按提交快捷键才提交。辅助技术激活按钮时焦点可能仍在查找框。
function submitCommit() {
  if (!composing && !commit.disabled) finish({ command: "commit", message: text.value });
}
form.addEventListener("submit", event => event.preventDefault());
commit.addEventListener("click", submitCommit);
byId("cancel").addEventListener("click", () => finish({ command: "cancel" }));
text.addEventListener("compositionstart", () => (composing = true));
text.addEventListener("compositionend", () => (composing = false));
text.addEventListener("keydown", event => {
  if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
  if (composing || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) submitCommit();
});

function updateControls() {
  const busy = picking || !choice.hidden;
  byId("draftActions").hidden = choice.hidden;
  pick.disabled = restore.disabled = busy || !hasPaths;
  commit.disabled = busy || !hasPaths;
  restore.hidden = !backup;
}
updateControls();

function keepDraft() {
  choice.hidden = true;
  messageLabel.textContent = messageLabel.dataset.normal;
  candidate.textContent = "";
  updateControls();
  text.focus();
}

function offerMessage(message, source = "history") {
  // Compare with the live editor, not the value when the picker opened.
  if (typeof message !== "string" || message === text.value) {
    keepDraft();
  } else if (!text.value) {
    text.value = message;
    keepDraft();
  } else {
    messageLabel.textContent = messageLabel.dataset.draft;
    candidateLabel.textContent = candidateLabel.dataset[source];
    question.textContent = question.dataset[source];
    candidate.textContent = message;
    choice.hidden = false;
    candidate.scrollTop = 0;
    updateControls();
    byId("keepDraft").focus();
  }
}

pick.addEventListener("click", () => {
  picking = true;
  updateControls();
  vscode.postMessage({ command: "pickCommitMessage" });
});
byId("keepDraft").addEventListener("click", keepDraft);
byId("replaceDraft").addEventListener("click", () => {
  backup = { draft: text.value, replacement: candidate.textContent };
  text.value = backup.replacement;
  keepDraft();
});
restore.addEventListener("click", () => {
  // If the replacement has since been edited, protect those edits too.
  if (text.value !== backup.replacement) {
    offerMessage(backup.draft, "restore");
    return;
  }
  text.value = backup.draft;
  backup = undefined;
  keepDraft();
});

if (pathQuery) setupPathFinder();

function setupPathFinder() {
  const open = byId("locatePaths");
  const box = byId("locator");
  const count = byId("locCount");
  const prev = byId("locPrev");
  const next = byId("locNext");
  const preview = byId("locPreview");
  const expanded = new Set();
  // 清单在面板存续期间不变，首次非空查询时才索引相对路径。
  function indexPath(row) {
    const name = row.querySelector(".name");
    const dir = row.querySelector(".dir");
    const relative = (dir ? dir.textContent + "/" : "") + name.textContent;
    const path = relative.replaceAll("\\", "/");
    return { row, name, dir, path, folded: path.toLowerCase() };
  }
  let paths;
  let previousTerm;
  let matches = [];
  let position = -1;
  let scroll = 0;
  let formScroll = 0;
  let composingQuery = false;

  function clearCurrent() {
    const row = matches[position]?.row;
    if (row) {
      row.classList.remove("current-hit");
      row.removeAttribute("aria-current");
    }
  }

  function move(step) {
    if (finished || !matches.length) return;
    clearCurrent();
    position = (position + step + matches.length) % matches.length;
    const { row } = matches[position];
    const group = row.closest("details");
    if (!group.open) {
      expanded.add(group);
      group.open = true;
    }
    row.classList.add("current-hit");
    row.setAttribute("aria-current", "true");
    count.textContent = `${position + 1} / ${matches.length}`;
    const label = count.dataset.match.replace("{0}", position + 1).replace("{1}", matches.length);
    count.setAttribute("aria-label", label + ": " + row.title);

    reveal(row);
  }

  function reveal(row) {
    const summary = row.closest("details").querySelector("summary");
    const view = list.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    // 长根路径和大字号可能让吸顶标题挤掉整行。
    list.classList.toggle("no-sticky-heading", summary.offsetHeight + row.offsetHeight > list.clientHeight);
    const pad = getComputedStyle(summary).position === "sticky" ? summary.getBoundingClientRect().height : 0;
    if (rect.top < view.top + pad || rect.bottom > view.bottom) {
      list.scrollTop += rect.top - view.top - pad - Math.max(0, (view.height - pad - rect.height) / 2);
    }
    // 低窗口下表单也会滚动，仅在清单内部定位仍不可见时移动外层。
    const target = row.getBoundingClientRect();
    const outer = form.getBoundingClientRect();
    if (target.bottom > outer.bottom) {
      form.scrollTop += Math.min(target.bottom - outer.bottom, target.top - outer.top);
    } else if (target.top < outer.top) {
      form.scrollTop += target.top - outer.top;
    }
  }

  window.addEventListener("resize", () => {
    if (!finished && matches[position] && box.contains(document.activeElement)) reveal(matches[position].row);
  });

  function search() {
    if (finished || box.hidden || composingQuery) return;
    const term = pathQuery.value.trim().replaceAll("\\", "/").toLowerCase();
    if (term === previousTerm) {
      preview.disabled = !matches.length;
      return;
    }
    clearCurrent();
    position = -1;
    // 追加字符时只需在上次结果中找，清空时只撤销已有的标记。
    const narrow = previousTerm && term.startsWith(previousTerm);
    previousTerm = term;
    for (const { name, dir, folded } of matches) {
      if (term && folded.includes(term)) continue;
      if (name.firstElementChild) name.textContent = name.textContent;
      if (dir?.firstElementChild) dir.textContent = dir.textContent;
    }
    if (term) {
      paths ??= Array.from(list.querySelectorAll("li"), indexPath);
      matches = (narrow ? matches : paths).filter(item => item.folded.includes(term));
      const terms = [term];
      for (const { path, name, dir, folded } of matches) {
        highlightPath(path, name, dir, terms, folded);
      }
    } else {
      matches = [];
    }
    prev.disabled = next.disabled = preview.disabled = !matches.length;
    count.textContent = term ? "0 / 0" : "";
    count.removeAttribute("aria-label");
    if (matches.length) move(1);
    else list.classList.remove("no-sticky-heading");
  }

  function close() {
    if (finished || box.hidden) return;
    composingQuery = false;
    pathQuery.value = "";
    search();
    box.hidden = true;
    open.setAttribute("aria-expanded", "false");
    for (const group of expanded) group.open = false;
    expanded.clear();
    list.scrollTop = scroll;
    form.scrollTop = formScroll;
    open.focus({ preventScroll: true });
  }

  open.addEventListener("click", () => {
    if (finished || !box.hidden) return;
    scroll = list.scrollTop;
    formScroll = form.scrollTop;
    open.setAttribute("aria-expanded", "true");
    box.hidden = false;
    pathQuery.focus({ preventScroll: true });
    search();
  });
  list.addEventListener("click", event => {
    // 只还原查找自动展开的组，保留用户手动切换的状态。
    const summary = event.target.closest("summary");
    if (summary) expanded.delete(summary.closest("details"));
  });
  prev.addEventListener("click", () => move(-1));
  next.addEventListener("click", () => move(1));
  preview.addEventListener("click", () => {
    if (box.hidden || composingQuery) return;
    previewFile(matches[position]?.row.querySelector("button.preview"), preview);
  });
  byId("locClose").addEventListener("click", close);
  pathQuery.addEventListener("input", search);
  pathQuery.addEventListener("compositionstart", () => {
    composingQuery = true;
    preview.disabled = true;
  });
  pathQuery.addEventListener("compositionend", () => {
    composingQuery = false;
    search();
  });
  box.addEventListener("keydown", event => {
    if (finished || box.hidden) return;
    if (composingQuery || event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.target === pathQuery && event.key === "Enter") {
      event.preventDefault();
      if (!event.ctrlKey && !event.metaKey && !event.altKey) move(event.shiftKey ? -1 : 1);
    }
  });
}

form.addEventListener("keydown", event => {
  if (finished || event.key !== "Escape" || composing || event.isComposing || event.keyCode === 229) return;
  const box = byId("locator");
  if (box && !box.hidden && (choice.hidden || box.contains(event.target) || list.contains(event.target))) {
    event.preventDefault();
    byId("locClose").click();
  } else if (!choice.hidden) {
    event.preventDefault();
    keepDraft();
  }
});

function previewFile(button, origin = button) {
  if (!button || finished || previewOrigin) return;
  previewOrigin = origin;
  origin.focus({ preventScroll: true });
  vscode.postMessage({ command: "previewFile", file: button.dataset.file });
}
list.addEventListener("click", event => previewFile(event.target.closest("button.preview")));
window.addEventListener("message", ({ data }) => {
  if (finished || !data) return;
  if (data.command === "setMessage" && picking) {
    picking = false;
    offerMessage(data.message);
  } else if (data.command === "restorePreviewFocus" && previewOrigin) {
    const group = previewOrigin.closest("details");
    if (group) group.open = true;
    if (!previewOrigin.closest("[hidden]")) previewOrigin.focus({ preventScroll: true });
    previewOrigin = undefined;
  }
});
