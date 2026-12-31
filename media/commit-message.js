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
const aiButton = byId("aiGenerate");
const aiLabel = byId("aiGenerateLabel");
const aiStatus = byId("aiStatus");
const aiSpinner = byId("aiSpinner");
const aiStatusText = byId("aiStatusText");
const aiStop = byId("aiStop");
const aiRetry = byId("aiRetry");
const aiSettings = byId("aiSettings");
const aiNoticeEl = byId("aiNotice");
const aiTexts =
  typeof commitAiTexts === "object" && commitAiTexts ? commitAiTexts : {};
const aiInitial =
  typeof commitAiInitial === "object" && commitAiInitial
    ? commitAiInitial
    : {};
const hasPaths = !commit.disabled;
let finished = false;
let composing = false;
let picking = false;
let backup;
let previewOrigin;

// --- AI generation state ---------------------------------------------------
let aiEnabled = !!aiInitial.enabled;
let aiStateVersion = 0;
let aiRequestId = 0;
let aiModel = aiInitial.modelName || "";
let aiState = "idle"; // idle | generating | done | stopped | error
let aiError = "";
let aiConfigError = false;
let aiNotice = "";
let aiModelUsed = "";
let aiStreamIntoEditor = false;
let aiStreamWritten = "";
let aiStreamLatest = "";
let aiUserEdited = false;
let aiOffering = false;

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
text.addEventListener("input", () => {
  if (aiState === "generating" && text.value !== aiStreamWritten) {
    aiUserEdited = true;
  }
});
text.addEventListener("keydown", event => {
  if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
  if (composing || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) submitCommit();
});

function aiStatusTextFor() {
  switch (aiState) {
    case "generating":
      return aiModel
        ? (aiTexts.generatingWith || "{0}").replace("{0}", aiModel)
        : aiTexts.generating || "";
    case "done": {
      const model = aiModelUsed || aiModel;
      return (aiTexts.aiGenerated || "") + (model ? " · " + model : "");
    }
    case "stopped":
      return aiTexts.stopped || "";
    case "error":
      return aiError || aiTexts.requestFailed || "";
    default:
      return "";
  }
}

function renderAi() {
  if (!aiButton) return;
  aiButton.hidden = !aiEnabled;
  aiLabel.textContent =
    aiState === "idle"
      ? aiTexts.generate || ""
      : aiTexts.regenerate || aiTexts.generate || "";
  aiButton.disabled = !hasPaths || aiState === "generating";
  const status = aiStatusTextFor();
  const showStatus = aiEnabled && (aiState !== "idle" || aiNotice !== "") && status !== "";
  aiStatus.hidden = !showStatus;
  aiStatus.dataset.kind = aiState;
  aiStatusText.textContent = status;
  aiStatusText.hidden = status === "";
  aiSpinner.hidden = aiState !== "generating";
  aiStop.hidden = aiState !== "generating";
  aiRetry.hidden =
    aiConfigError || !(aiState === "error" || aiState === "stopped");
  aiSettings.hidden = !(aiState === "error" && aiConfigError);
  aiNoticeEl.hidden = !aiNotice;
  aiNoticeEl.textContent = aiNotice;
}

function updateControls() {
  const busy = picking || !choice.hidden || aiState === "generating";
  byId("draftActions").hidden = choice.hidden;
  pick.disabled = restore.disabled = busy || !hasPaths;
  commit.disabled = busy || !hasPaths;
  restore.hidden = !backup;
  renderAi();
}
updateControls();

function clearAiStatus() {
  aiState = "idle";
  aiError = "";
  aiConfigError = false;
  aiNotice = "";
  aiModelUsed = "";
}

function keepDraft() {
  choice.hidden = true;
  messageLabel.textContent = messageLabel.dataset.normal;
  candidate.textContent = "";
  if (aiOffering) {
    aiOffering = false;
    // The AI offer is gone without being taken: back to the plain editor
    // state, keeping the user's draft untouched.
    clearAiStatus();
  }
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
    const replaceButton = byId("replaceDraft");
    if (replaceButton) {
      replaceButton.textContent =
        source === "ai"
          ? aiTexts.replaceAi || replaceButton.textContent
          : replaceButton.dataset.history || replaceButton.textContent;
    }
    candidate.textContent = message;
    choice.hidden = false;
    candidate.scrollTop = 0;
    updateControls();
    byId("keepDraft").focus();
  }
}

function offerAiComparison(message) {
  // The draft stays in the editor; the generated message is shown beside it
  // with Replace / Keep, same comparison pane as the message history picker.
  messageLabel.textContent = messageLabel.dataset.draft;
  candidateLabel.textContent = candidateLabel.dataset.ai;
  question.textContent = question.dataset.ai;
  const replaceButton = byId("replaceDraft");
  if (replaceButton) {
    replaceButton.textContent =
      aiTexts.replaceAi || replaceButton.textContent;
  }
  candidate.textContent = message;
  choice.hidden = false;
  candidate.scrollTop = 0;
  updateControls();
  byId("replaceDraft").focus();
}

function startAiGeneration() {
  if (!aiEnabled || aiState === "generating" || !hasPaths || finished) return;
  // Any comparison pane (history, restored draft, a previous AI offer) would
  // stay open over the new result.
  if (!choice.hidden) {
    choice.hidden = true;
    candidate.textContent = "";
    messageLabel.textContent = messageLabel.dataset.normal;
    aiOffering = false;
    updateControls();
  }
  aiError = "";
  aiConfigError = false;
  aiNotice = "";
  aiModelUsed = "";
  aiStreamLatest = "";
  aiStreamWritten = "";
  // Only an empty editor is streamed into. Any existing text is the user's
  // draft — even one they just received from AI or restored — and is offered
  // the comparison pane instead of being overwritten in place.
  aiStreamIntoEditor = text.value.trim() === "";
  aiUserEdited = false;
  aiState = "generating";
  updateControls();
  vscode.postMessage({ command: "generateAiCommitMessage", requestId: ++aiRequestId });
}

function finishAiIntoEditor(finalText) {
  // Only overwrite what is empty or what streaming itself wrote; the moment
  // the user types, the draft is theirs.
  if (
    !aiUserEdited &&
    (text.value === "" || text.value === aiStreamWritten)
  ) {
    text.value = finalText;
    aiStreamWritten = finalText;
  }
}

function handleAiDone(result) {
  if (!result || typeof result.status !== "string") return;
  if (aiState !== "generating") return;
  const status = result.status;
  const finalText = String(
    result.text || aiStreamLatest || aiStreamWritten || ""
  ).trim();
  if (result.modelName) {
    aiModel = result.modelName;
  }
  if (status === "done") {
    if (!finalText) {
      aiState = "error";
      aiError = aiTexts.noText || "";
      aiModelUsed = aiModel;
      updateControls();
      return;
    }
    const notes = [];
    if (result.truncated) notes.push(aiTexts.truncated || "");
    if (result.skippedBinary && result.skippedBinary.length) {
      notes.push(
        (aiTexts.binarySkipped || "{0}").replace(
          "{0}",
          result.skippedBinary.join(", ")
        )
      );
    }
    aiNotice = notes.filter(Boolean).join(" ");
    aiError = "";
    aiConfigError = false;
    aiModelUsed = result.modelName || aiModel;
    // If the editor is empty (or holds what streaming wrote, unless the user
    // typed over it) the result lands in it; otherwise the draft is the
    // user's and the result is offered beside it for an explicit choice.
    if (aiStreamIntoEditor) finishAiIntoEditor(finalText);
    aiState = "done";
    // 用户在生成中主动清空的草稿也要保留，由比较区决定是否替换。
    if (text.value === finalText) {
      updateControls();
      return;
    }
    aiOffering = true;
    offerAiComparison(finalText);
    updateControls();
    return;
  }
  if (status === "stopped") {
    // Keep any partial text that streaming already put in the editor as an
    // ordinary editable draft; a non-empty draft was never touched. The status
    // line itself already says "Stopped by user".
    aiState = "stopped";
    aiError = "";
    aiConfigError = false;
    aiNotice = "";
    updateControls();
    return;
  }
  aiState = "error";
  aiError = result.error || aiTexts.requestFailed || "";
  aiConfigError = !!result.configError;
  aiModelUsed = aiModel;
  updateControls();
}

function handleAiChunk(message) {
  if (aiState !== "generating" || typeof message.text !== "string") return;
  aiStreamLatest = message.text;
  if (!aiStreamIntoEditor || aiUserEdited) return;
  if (text.value === "" || text.value === aiStreamWritten) {
    text.value = message.text;
    aiStreamWritten = message.text;
  }
}

aiButton.addEventListener("click", startAiGeneration);
aiRetry.addEventListener("click", startAiGeneration);
aiStop.addEventListener("click", () => {
  if (aiState === "generating") {
    vscode.postMessage({ command: "stopAiCommitMessage", requestId: aiRequestId });
  }
});
aiSettings.addEventListener("click", () => {
  vscode.postMessage({ command: "openAiSettings" });
});

pick.addEventListener("click", () => {
  picking = true;
  updateControls();
  vscode.postMessage({ command: "pickCommitMessage" });
});
byId("keepDraft").addEventListener("click", keepDraft);
byId("replaceDraft").addEventListener("click", () => {
  backup = { draft: text.value, replacement: candidate.textContent };
  text.value = backup.replacement;
  // After an AI replacement the status line stays visible ("Generated by
  // AI …") and only the comparison pane closes.
  if (aiOffering) aiOffering = false;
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
  } else if (aiState === "generating") {
    event.preventDefault();
    vscode.postMessage({ command: "stopAiCommitMessage", requestId: aiRequestId });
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
  } else if (data.command === "aiState") {
    if (typeof data.version === "number") {
      if (data.version < aiStateVersion) return;
      aiStateVersion = data.version;
    }
    aiEnabled = !!data.enabled && hasPaths;
    if (typeof data.modelName === "string") aiModel = data.modelName;
    if (!aiEnabled && aiState === "generating") clearAiStatus();
    updateControls();
  } else if (data.requestId === aiRequestId) {
    // 关闭前已发到消息队列的分片或结果，不能落到重新启用后的新一轮。
    if (data.command === "aiChunk") handleAiChunk(data);
    else if (data.command === "aiDone") handleAiDone(data.result);
  }
});
