"use strict";

(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const T = (key, ...args) => {
    let text = (panelTexts && panelTexts[key]) || key;
    args.forEach((value, index) => {
      text = text.split(`{${index}}`).join(String(value));
    });
    return text;
  };

  /** @type {Array<Object>} 宿主下发的脱敏模型列表（不含明文 API Key）。 */
  let models = [];
  let selectedModelId = null;
  let filterText = "";
  /** 当前编辑草稿；null 表示未打开编辑器。 */
  let draft = null;
  let dirty = false;
  let saving = false;
  let discover = { loading: false, panelOpen: false, bodyOpen: true, models: [], filter: "", requestId: null, selected: new Set() };
  /** 批量添加进行中（防止关闭对话框/放弃更改或重复点击）。 */
  let batchSaving = false;
  let iconPopoverOpen = false;
  let lastBanner = null;
  let bannerTimer = 0;
  let lastFocusBeforeDialog = null;
  let lastFocusBeforeConfirm = null;
  let confirmAction = null;
  let lastFocusBeforeTransfer = null;
  /** "export" | "import" | null：当前导入/导出对话框类型。 */
  let transferMode = null;
  let transferBusy = false;
  let transferRequestId = "";
  let transferReplace = false;
  let pendingImport = null;
  let transferCounter = 0;
  /** modelId -> { status: "testing" | "success" | "error", result?, error? } */
  const testStates = new Map();
  /** modelId -> 进行中的 testId */
  const activeTests = new Map();

  function post(command, payload) {
    vscode.postMessage({ command, ...(payload || {}) });
  }

  function brandLabelOf(id) {
    return (panelBrandLabels && panelBrandLabels[id]) || id;
  }

  function iconLabel(id) {
    if (!id) return T("iconAuto");
    if (id.startsWith("brand:")) return brandLabelOf(id.slice(6));
    if (id.startsWith("symbol:")) return (panelSymbolLabels && panelSymbolLabels[id.slice(7)]) || id.slice(7);
    return T("iconAuto");
  }

  function sizedSvg(svg, size) {
    return String(svg || "")
      .replace(/width="\d+"/, `width="${size}"`)
      .replace(/height="\d+"/, `height="${size}"`);
  }

  function detectBrand(baseUrl) {
    let host = "";
    const raw = String(baseUrl || "").trim();
    if (!raw) return "";
    try {
      host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname.toLowerCase();
    } catch {
      host = raw.toLowerCase();
    }
    for (const brand of panelBrandDomains || []) {
      if (brand.domains.some(domain => host === domain || host.endsWith(`.${domain}`))) {
        return brand.id;
      }
    }
    return "";
  }

  function renderIconSvg(icon, baseUrl, size = 20) {
    const value = (icon || "").trim();
    const exact = value && panelIconOptions.find(option => option.id === value);
    if (exact) return sizedSvg(exact.svg, size);
    if (!value) {
      const detected = detectBrand(baseUrl);
      if (detected) {
        const brand = panelIconOptions.find(option => option.id === `brand:${detected}`);
        if (brand) return sizedSvg(brand.svg, size);
      }
      const auto = panelIconOptions.find(option => option.group === "auto");
      if (auto) return sizedSvg(auto.svg, size);
    }
    const cube = panelIconOptions.find(option => option.id === "symbol:cube");
    return cube ? sizedSvg(cube.svg, size) : "";
  }

  function emptyDraft() {
    return {
      id: null,
      displayName: "",
      type: "openai",
      baseUrl: "",
      useFullUrl: false,
      openaiEndpoint: "/v1/responses",
      apiKey: "",
      modelId: "",
      icon: "",
      tooltip: "",
      reasoningEffort: null,
      anthropicThinkingEffort: null,
      maxOutputTokens: null,
      contextWindowTokens: null,
      customHeadersEnabled: false,
      customHeaders: {},
      extraParamsEnabled: false,
      extraParams: {},
      fallbackModelId: null,
      hasApiKey: false,
      apiKeyMask: "",
      clearApiKey: false,
      _originalBaseUrl: "",
      _invalidateStoredKey: false,
      _customHeadersText: "{}",
      _extraParamsText: "{}",
      _showKey: false
    };
  }

  function draftFromModel(model) {
    return {
      ...emptyDraft(),
      ...model,
      apiKey: "",
      clearApiKey: false,
      _originalBaseUrl: normalizeUrl(model.baseUrl),
      _customHeadersText: JSON.stringify(model.customHeaders || {}, null, 2),
      _extraParamsText: JSON.stringify(model.extraParams || {}, null, 2),
      _showKey: false
    };
  }

  // ---------------------------------------------------------------------------
  // 地址预览（与宿主 resolveRequestUrl 规则一致）
  // ---------------------------------------------------------------------------

  function normalizeUrl(url) {
    return String(url || "").trim().replace(/\/+$/, "").toLowerCase();
  }

  function describeEndpoint(model) {
    const baseUrl = String(model.baseUrl || "").trim();
    if (!baseUrl) return "";
    try {
      const url = new URL(baseUrl);
      if (model.useFullUrl) return url.toString();
      const basePath = url.pathname.replace(/\/+$/, "");
      const endpoint =
        model.type === "anthropic"
          ? "/v1/messages"
          : model.openaiEndpoint === "/v1/chat/completions"
            ? "/v1/chat/completions"
            : "/v1/responses";
      const last = basePath.split("/").pop() || "";
      const versioned = last.length > 1 && last.startsWith("v") && /^\d+$/.test(last.slice(1));
      const suffix = versioned && endpoint.startsWith("/v1") ? endpoint.slice(3) : endpoint;
      url.pathname = `${basePath}${suffix}`;
      url.hash = "";
      return url.toString();
    } catch {
      return baseUrl;
    }
  }

  // ---------------------------------------------------------------------------
  // 草稿校验
  // ---------------------------------------------------------------------------

  function parseJsonObject(text, requireStrings) {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return { ok: true, value: {} };
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }
    if (requireStrings) {
      for (const [key, value] of Object.entries(parsed)) {
        if (!key.trim() || typeof value !== "string") return { ok: false };
      }
    }
    return { ok: true, value: parsed };
  }

  function validateDraft() {
    const errors = {};
    const baseUrl = (draft.baseUrl || "").trim();
    const modelId = (draft.modelId || "").trim();
    if (!baseUrl) {
      errors.baseUrl = T("fieldRequired");
    } else {
      let url;
      try {
        url = new URL(baseUrl);
      } catch {
        url = null;
      }
      if (!url) {
        errors.baseUrl = T("invalidUrlError");
      } else if (url.protocol !== "http:" && url.protocol !== "https:") {
        errors.baseUrl = T("invalidProtocol");
      } else if (!url.hostname) {
        errors.baseUrl = T("invalidUrlError");
      } else if (url.hash) {
        errors.baseUrl = T("invalidFragment");
      }
    }
    if (!modelId) errors.modelId = T("fieldRequired");

    const parseCount = (raw, field, label) => {
      const trimmed = String(raw ?? "").trim();
      if (!trimmed) return null;
      if (!/^\d+$/.test(trimmed)) {
        errors[field] = T("positiveInteger", label);
        return null;
      }
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num <= 0) {
        errors[field] = T("positiveInteger", label);
        return null;
      }
      return num;
    };
    const contextWindowTokens = parseCount(draft.contextWindowTokens, "contextWindowTokens", T("contextTokenLabel"));
    const maxOutputTokens = parseCount(draft.maxOutputTokens, "maxOutputTokens", T("maxOutputTokenLabel"));

    let customHeaders = {};
    if (draft.customHeadersEnabled) {
      const parsed = parseJsonObject(draft._customHeadersText, true);
      if (!parsed.ok) {
        errors.customHeaders = T("customHeadersInvalid");
      } else {
        customHeaders = parsed.value;
      }
    }
    let extraParams = {};
    if (draft.extraParamsEnabled) {
      const parsed = parseJsonObject(draft._extraParamsText, false);
      if (!parsed.ok) {
        errors.extraParams = T("extraParamsInvalid");
      } else {
        extraParams = parsed.value;
      }
    }

    const ok = Object.keys(errors).length === 0;
    return {
      ok,
      errors,
      payload: {
        displayName: (draft.displayName || "").trim() || modelId,
        type: draft.type,
        baseUrl,
        useFullUrl: !!draft.useFullUrl,
        openaiEndpoint: draft.openaiEndpoint === "/v1/chat/completions" ? "/v1/chat/completions" : "/v1/responses",
        apiKey: (draft.apiKey || "").trim(),
        clearApiKey: !!draft.clearApiKey,
        modelId,
        icon: (draft.icon || "").trim(),
        tooltip: (draft.tooltip || "").trim(),
        reasoningEffort: draft.type === "openai" ? draft.reasoningEffort || null : null,
        anthropicThinkingEffort: draft.type === "anthropic" ? draft.anthropicThinkingEffort || null : null,
        maxOutputTokens,
        contextWindowTokens,
        customHeadersEnabled: !!draft.customHeadersEnabled,
        customHeaders,
        extraParamsEnabled: !!draft.extraParamsEnabled,
        extraParams,
        fallbackModelId: draft.fallbackModelId || null
      }
    };
  }

  function clearErrors() {
    document.querySelectorAll(".field-error").forEach(el => {
      el.textContent = "";
      el.hidden = true;
    });
    document.querySelectorAll(".field.has-error").forEach(el => el.classList.remove("has-error"));
    document.querySelectorAll('[aria-invalid="true"]').forEach(el => el.removeAttribute("aria-invalid"));
  }

  function showErrors(errors) {
    clearErrors();
    const inputMap = {
      baseUrl: "fieldBaseUrl",
      apiKey: "fieldApiKey",
      modelId: "fieldModelId",
      displayName: "fieldDisplayName",
      contextWindowTokens: "fieldContext",
      maxOutputTokens: "fieldMaxOutput",
      customHeaders: "fieldCustomHeaders",
      extraParams: "fieldExtraParams"
    };
    let first = null;
    for (const [field, message] of Object.entries(errors)) {
      const errorEl = document.querySelector(`[data-error-for="${field}"]`);
      if (errorEl) {
        errorEl.textContent = message;
        errorEl.hidden = false;
        const wrapper = errorEl.closest(".field");
        if (wrapper) wrapper.classList.add("has-error");
      }
      const input = inputMap[field] ? $(inputMap[field]) : null;
      if (input) {
        input.setAttribute("aria-invalid", "true");
        if (!first) first = input;
      }
    }
    if (errors.customHeaders || errors.extraParams) {
      const details = $("advancedSection");
      if (details) details.open = true;
    }
    if (first) first.focus();
  }

  // ---------------------------------------------------------------------------
  // 图标与文案初始化
  // ---------------------------------------------------------------------------

  function setText(id, key) {
    const el = $(id);
    if (el) el.textContent = T(key);
  }

  function applyStaticBits() {
    $("appSubtitle").textContent = T("appSubtitle");
    $("builtinHint").textContent = T("pageFooterHint");
    $("modelFilter").placeholder = T("filterPlaceholder");
    $("modelList").setAttribute("aria-label", T("ariaModelsList"));
    $("addModel").innerHTML = `${panelUiIcons.plus}<span></span>`;
    $("addModel").querySelector("span").textContent = T("addModel");
    $("addModel").title = T("addModelHint");
    $("importModels").innerHTML = `${panelUiIcons.upload}<span></span>`;
    $("importModels").querySelector("span").textContent = T("importModels");
    $("importModels").title = T("importModelsHint");
    $("exportModels").innerHTML = `${panelUiIcons.download}<span></span>`;
    $("exportModels").querySelector("span").textContent = T("exportModels");
    $("exportModels").title = T("exportModelsHint");
    $("transferClose").innerHTML = panelUiIcons.close;
    $("transferClose").setAttribute("aria-label", T("close"));
    $("transferClose").title = T("close");
    $("clearDefault").title = T("clearDefaultHint");
    $("clearDefault").textContent = T("clearDefault");
    $("editorClose").setAttribute("aria-label", T("close"));
    $("editorClose").title = T("close");
    $("editorClose").innerHTML = panelUiIcons.close;
    $("editorSave").textContent = T("save");
    $("editorSave").title = T("saveHint");
    $("editorSaveAndTest").textContent = T("saveAndTest");
    $("editorCancel").textContent = T("cancel");
    $("iconSearch").placeholder = T("iconSearch");
    $("discoveredFilter").placeholder = T("filterModels");
    $("fieldCustomHeaders").placeholder = T("customHeadersPlaceholder");
    $("fieldExtraParams").placeholder = T("extraParamsPlaceholder");
    $("toggleKey").title = T("showKey");
    $("toggleKey").setAttribute("aria-label", T("showKey"));
    $("toggleKey").innerHTML = panelUiIcons.eye;
    $("clearApiKey").textContent = T("apiKeyClear");
    $("discoverModels").textContent = T("fetchModels");
    $("discoverModels").title = T("fetchModels");
    $("discoveredClear").textContent = T("clearSelection");
    $("addSelectedModels").title = T("addSelectedHint");

    setText("presetsLabel", "presetsLabel");
    setText("presetsHint", "presetsHint");
    setText("modelTypeLabel", "modelType");
    setText("typeOpenAI", "typeOpenAI");
    setText("typeAnthropic", "typeAnthropic");
    setText("protocolLabel", "requestProtocol");
    setText("protocolResponses", "protocolResponses");
    setText("protocolChat", "protocolChat");
    setText("protocolHint", "protocolHint");
    setText("useFullUrlLabel", "useFullUrl");
    setText("apiKeyLabel", "apiKey");
    setText("apiKeyHint", "apiKeyHint");
    setText("modelNameLabel", "modelName");
    setText("modelNameHint", "modelNameHint");
    setText("displayNameLabel", "displayName");
    setText("displayNameHint", "displayNameHint");
    setText("iconLabel", "iconLabel");
    setText("iconHint", "iconHint");
    setText("failoverLabel", "failover");
    setText("failoverHint", "failoverHint");
    setText("contextTokensLabel", "contextTokens");
    setText("maxOutputTokensLabel", "maxOutputTokens");
    setText("notesLabel", "notes");
    setText("notesHint", "notesHint");
    setText("toggleCustomHeadersLabel", "customHeaders");
    setText("customHeadersHint", "customHeadersHint");
    setText("toggleExtraParamsLabel", "extraParams");
    setText("extraParamsHint", "extraParamsHint");
    setText("advancedSummary", "advancedOptions");
  }

  // ---------------------------------------------------------------------------
  // 模型列表
  // ---------------------------------------------------------------------------

  function renderModelList() {
    const container = $("modelList");
    const empty = $("emptyState");
    const count = $("modelCount");
    const needle = filterText.trim().toLowerCase();
    const filtered = models.filter(model => {
      if (!needle) return true;
      const haystack = [
        model.displayName,
        model.modelId,
        model.tooltip || "",
        model.baseUrl,
        model.type,
        detectBrand(model.baseUrl) ? brandLabelOf(detectBrand(model.baseUrl)) : ""
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
    count.textContent = models.length ? T("modelsCount", filtered.length, models.length) : "";
    $("clearDefault").hidden = !selectedModelId;
    $("exportModels").disabled = models.length === 0;
    const staleNotice = $("staleNotice");
    if (staleNotice) {
      const stale = Boolean(selectedModelId) && !models.some(model => model.id === selectedModelId);
      staleNotice.hidden = !stale;
      staleNotice.textContent = stale ? T("staleSelection") : "";
    }
    container.innerHTML = "";
    if (models.length === 0) {
      empty.hidden = false;
      empty.innerHTML = `<div class="empty-art">${sizedSvg(panelUiIcons.cpu, 44)}</div><h2></h2><p></p><button type="button" class="primary" id="emptyAdd"></button>`;
      empty.querySelector("h2").textContent = T("emptyTitle");
      empty.querySelector("p").textContent = T("emptyBody");
      const button = empty.querySelector("#emptyAdd");
      button.innerHTML = `${panelUiIcons.plus}<span></span>`;
      button.querySelector("span").textContent = T("addFirstModel");
      button.addEventListener("click", openNewDraft);
      return;
    }
    empty.hidden = true;
    if (filtered.length === 0) {
      const none = document.createElement("p");
      none.className = "no-match status";
      none.textContent = T("noModelsMatch");
      container.appendChild(none);
      return;
    }
    filtered.forEach(model => container.appendChild(renderModelCard(model)));
  }

  function iconButton(action, svg, label, className, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `icon-button ${className || "quiet"}`;
    button.dataset.action = action;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = svg;
    button.addEventListener("click", handler);
    return button;
  }

  function renderModelCard(model) {
    const card = document.createElement("article");
    card.className = "model-card";
    card.setAttribute("role", "listitem");
    card.dataset.modelId = model.id;
    const isCurrent = model.id === selectedModelId;
    if (isCurrent) card.classList.add("current");

    // 头部：图标 + 名称/备注/当前徽章 + 模型标识 + 操作按钮
    const header = document.createElement("header");
    header.className = "card-header";

    const iconWrap = document.createElement("span");
    iconWrap.className = "model-icon";
    iconWrap.innerHTML = renderIconSvg(model.icon, model.baseUrl, 22);
    header.appendChild(iconWrap);

    const titleWrap = document.createElement("div");
    titleWrap.className = "card-title";
    const nameRow = document.createElement("div");
    nameRow.className = "name-row";
    const name = document.createElement("h3");
    name.className = "ellipsis";
    name.textContent = model.displayName;
    name.title = model.displayName;
    nameRow.appendChild(name);
    if (model.tooltip) {
      const note = document.createElement("span");
      note.className = "note-tag";
      note.textContent = model.tooltip;
      note.title = model.tooltip;
      nameRow.appendChild(note);
    }
    if (isCurrent) {
      const badge = document.createElement("span");
      badge.className = "badge current-badge";
      badge.innerHTML = `${panelUiIcons.star}<span></span>`;
      badge.querySelector("span").textContent = T("defaultBadge");
      nameRow.appendChild(badge);
    }
    const modelIdEl = document.createElement("div");
    modelIdEl.className = "model-id ellipsis";
    modelIdEl.textContent = model.modelId;
    modelIdEl.title = model.modelId;
    titleWrap.appendChild(nameRow);
    titleWrap.appendChild(modelIdEl);
    header.appendChild(titleWrap);

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const isTesting = activeTests.has(model.id);
    const testButton = iconButton(
      "test",
      isTesting ? panelUiIcons.close : panelUiIcons.play,
      isTesting ? T("cancelTest") : T("testModelLabel", model.displayName),
      `test-button${isTesting ? " testing" : ""}`,
      () => {
        if (isTesting) {
          post("cancelTest", { id: model.id, testId: activeTests.get(model.id) });
        } else {
          startTest(model);
        }
      }
    );
    actions.appendChild(testButton);
    actions.appendChild(iconButton("edit", panelUiIcons.edit, T("editModelLabel", model.displayName), "", () => openEditDraft(model)));
    actions.appendChild(iconButton("duplicate", panelUiIcons.copy, T("duplicateModelLabel", model.displayName), "", () => post("duplicateModel", { id: model.id })));
    actions.appendChild(iconButton("delete", panelUiIcons.trash, T("deleteModelLabel", model.displayName), "danger", () => askDelete(model)));
    header.appendChild(actions);

    // 协议与地址
    const meta = document.createElement("div");
    meta.className = "card-meta";
    const chips = document.createElement("div");
    chips.className = "chip-row";
    const typeChip = document.createElement("span");
    typeChip.className = `chip type-chip ${model.type}`;
    typeChip.textContent = model.type === "anthropic" ? T("typeBadgeAnthropic") : T("typeBadgeOpenAI");
    chips.appendChild(typeChip);
    const protoChip = document.createElement("span");
    protoChip.className = "chip";
    protoChip.textContent =
      model.type === "anthropic"
        ? T("protocolBadgeMessages")
        : model.openaiEndpoint === "/v1/chat/completions"
          ? T("protocolBadgeChat")
          : T("protocolBadgeResponses");
    chips.appendChild(protoChip);
    if (model.useFullUrl) {
      const fullChip = document.createElement("span");
      fullChip.className = "chip";
      fullChip.textContent = T("fullUrlBadge");
      chips.appendChild(fullChip);
    }
    if (model.customHeadersEnabled && Object.keys(model.customHeaders || {}).length > 0) {
      const headerChip = document.createElement("span");
      headerChip.className = "chip";
      headerChip.textContent = T("customHeadersBadge");
      chips.appendChild(headerChip);
    }
    if (model.extraParamsEnabled && Object.keys(model.extraParams || {}).length > 0) {
      const paramsChip = document.createElement("span");
      paramsChip.className = "chip";
      paramsChip.textContent = T("extraParamsBadge");
      chips.appendChild(paramsChip);
    }
    meta.appendChild(chips);
    const endpoint = describeEndpoint(model);
    const endpointRow = document.createElement("div");
    endpointRow.className = "endpoint-row";
    endpointRow.title = `${T("requestsLabel")}: ${endpoint}`;
    endpointRow.innerHTML = `<span class="endpoint-icon">${panelUiIcons.link}</span><code class="endpoint-value ellipsis"></code>`;
    endpointRow.querySelector(".endpoint-value").textContent = endpoint;
    meta.appendChild(endpointRow);

    // 标签行
    const tags = document.createElement("div");
    tags.className = "card-tags";
    if (model.contextWindowTokens) {
      tags.appendChild(makeTag(`${model.contextWindowTokens.toLocaleString("en-US")} ${T("contextTokens")}`, T("contextTokens")));
    }
    if (model.maxOutputTokens) {
      tags.appendChild(makeTag(`${model.maxOutputTokens.toLocaleString("en-US")} ${T("maxOutputTokens")}`, T("maxOutputTokens")));
    }
    const effort = model.type === "anthropic" ? model.anthropicThinkingEffort : model.reasoningEffort;
    if (effort) {
      const effortLabel = {
        low: T("effortLow"),
        medium: T("effortMedium"),
        high: T("effortHigh"),
        xhigh: T("effortXHigh"),
        max: T("effortMax")
      }[effort];
      tags.appendChild(makeTag(`${T("effortBadge")} ${effortLabel}`, T("reasoningEffort")));
    }
    if (!model.hasApiKey) {
      const warn = document.createElement("span");
      warn.className = "tag warning";
      warn.innerHTML = `${sizedSvg(panelUiIcons.alert, 12)}<span></span>`;
      warn.querySelector("span").textContent = T("noKeyWarning");
      tags.appendChild(warn);
    }
    if (model.fallbackModelId) {
      const target = models.find(item => item.id === model.fallbackModelId);
      if (target) {
        const fallbackChip = document.createElement("span");
        fallbackChip.className = "tag fallback";
        fallbackChip.title = T("fallbackTo", target.displayName);
        fallbackChip.textContent = T("fallbackTag", target.displayName);
        tags.appendChild(fallbackChip);
      }
    }

    // 测试状态
    const testState = activeTests.has(model.id) ? { status: "testing" } : testStates.get(model.id);
    const testRow = testState ? renderTestRow(model, testState) : null;

    card.appendChild(header);
    card.appendChild(meta);
    if (tags.childElementCount) card.appendChild(tags);
    if (testRow) card.appendChild(testRow);

    const footer = document.createElement("footer");
    footer.className = "card-footer";
    if (isCurrent) {
      const current = document.createElement("span");
      current.className = "current-label";
      current.innerHTML = `${sizedSvg(panelUiIcons.check, 13)}<span></span>`;
      current.querySelector("span").textContent = T("currentModelLabel", model.displayName);
      footer.appendChild(current);
    } else {
      const useButton = document.createElement("button");
      useButton.type = "button";
      useButton.className = "secondary small";
      useButton.dataset.action = "set-default";
      useButton.textContent = T("setDefault");
      useButton.title = T("setDefaultLabel", model.displayName);
      useButton.addEventListener("click", () => post("setDefault", { id: model.id }));
      footer.appendChild(useButton);
    }
    card.appendChild(footer);
    return card;
  }

  function makeTag(text, title) {
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = text;
    tag.title = title;
    return tag;
  }

  function renderTestRow(model, state) {
    const row = document.createElement("div");
    row.className = `test-row ${state.status}`;
    row.setAttribute("role", "status");
    if (state.status === "testing") {
      row.innerHTML = `<span class="spinner" aria-hidden="true"></span><span class="test-summary"></span>`;
      row.querySelector(".test-summary").textContent = T("testRunning");
      return row;
    }
    if (state.status === "success" && state.result) {
      row.innerHTML = `<span class="test-icon ok">${panelUiIcons.check}</span><span class="test-summary"></span><span class="test-detail"></span>`;
      row.querySelector(".test-summary").textContent = T("speedSummary", formatSpeed(state.result));
      const detail = formatTestDetail(state.result);
      row.querySelector(".test-detail").textContent = detail;
      row.title = detail;
      return row;
    }
    row.innerHTML = `<span class="test-icon fail">${panelUiIcons.alert}</span><span class="test-summary"></span>`;
    row.querySelector(".test-summary").textContent = state.error || T("testFailedTitle");
    row.title = state.error || T("testFailedTitle");
    void model;
    return row;
  }

  function formatSpeed(result) {
    return Number(result.tokensPerSecond || 0).toFixed(1);
  }

  function formatTestDetail(result) {
    const estimated = result.tokensEstimated ? T("estimatedSuffix") : "";
    const output = String(result.output || "").replace(/\s+/g, " ").trim();
    const clipped = output.length > 140 ? `${output.slice(0, 140)}…` : output;
    return T(
      "testDetail",
      formatSpeed(result),
      result.firstValidResponseMs === null || result.firstValidResponseMs === undefined ? "--" : result.firstValidResponseMs,
      result.durationMs,
      result.outputTokens,
      estimated,
      clipped || T("noOutput")
    );
  }

  // ---------------------------------------------------------------------------
  // 提示（banner 与 toast）
  // ---------------------------------------------------------------------------

  function renderBanner() {
    const area = $("editorBanner");
    if (!lastBanner) {
      area.hidden = true;
      area.innerHTML = "";
      return;
    }
    area.hidden = false;
    area.className = `dialog-banner ${lastBanner.kind}`;
    area.innerHTML = "";
    const iconWrap = document.createElement("span");
    iconWrap.className = "banner-icon";
    if (lastBanner.kind === "success") iconWrap.innerHTML = panelUiIcons.check;
    else if (lastBanner.kind === "error") iconWrap.innerHTML = panelUiIcons.alert;
    else if (lastBanner.kind === "loading") iconWrap.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
    else iconWrap.innerHTML = panelUiIcons.cpu;
    area.appendChild(iconWrap);
    const copy = document.createElement("div");
    copy.className = "banner-copy";
    const title = document.createElement("strong");
    title.textContent = lastBanner.text;
    copy.appendChild(title);
    if (lastBanner.detail) {
      const detail = document.createElement("span");
      detail.className = "banner-detail";
      detail.textContent = lastBanner.detail;
      copy.appendChild(detail);
    }
    area.appendChild(copy);
    if (lastBanner.dismissible) {
      const close = iconButton("dismiss-banner", panelUiIcons.close, T("close"), "banner-close", () => clearBanner());
      area.appendChild(close);
    }
  }

  function showBanner(banner, dismissMs = 0) {
    clearBanner();
    lastBanner = { ...banner };
    renderBanner();
    if (dismissMs > 0) {
      bannerTimer = window.setTimeout(() => {
        if (lastBanner && lastBanner.text === banner.text) clearBanner();
      }, dismissMs);
    }
  }

  function clearBanner() {
    if (bannerTimer) {
      window.clearTimeout(bannerTimer);
      bannerTimer = 0;
    }
    lastBanner = null;
    renderBanner();
  }

  function showToast(text, kind = "info", detail = "") {
    const area = $("noticeArea");
    area.innerHTML = "";
    const notice = document.createElement("div");
    notice.className = `notice ${kind}`;
    notice.setAttribute("role", kind === "error" ? "alert" : "status");
    const iconWrap = document.createElement("span");
    iconWrap.className = "notice-icon";
    iconWrap.innerHTML = kind === "success" ? panelUiIcons.check : kind === "error" ? panelUiIcons.alert : panelUiIcons.cpu;
    notice.appendChild(iconWrap);
    const copy = document.createElement("div");
    copy.className = "notice-copy";
    const label = document.createElement("span");
    label.textContent = text;
    copy.appendChild(label);
    if (detail) {
      const sub = document.createElement("span");
      sub.className = "notice-detail";
      sub.textContent = detail;
      copy.appendChild(sub);
    }
    notice.appendChild(copy);
    const close = iconButton("dismiss-notice", panelUiIcons.close, T("close"), "notice-close", () => {
      if (notice.parentElement === area) area.innerHTML = "";
    });
    notice.appendChild(close);
    area.appendChild(notice);
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => {
      if (notice.parentElement === area) area.innerHTML = "";
    }, kind === "error" ? 8000 : 4000);
  }

  // ---------------------------------------------------------------------------
  // 预设
  // ---------------------------------------------------------------------------

  function renderPresetChips() {
    const container = $("presetChips");
    container.innerHTML = "";
    const type = draft ? draft.type : "openai";
    const baseUrl = draft ? normalizeUrl(draft.baseUrl) : "";
    panelPresets.forEach(preset => {
      const endpoint = preset.endpoints[type];
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "preset-chip";
      chip.dataset.preset = preset.key;
      chip.title = preset.keyHint;
      const active = Boolean(baseUrl) && normalizeUrl(endpoint.baseUrl) === baseUrl;
      if (active) chip.classList.add("active");
      chip.setAttribute("aria-pressed", String(active));
      chip.innerHTML = `<span class="preset-logo">${preset.iconSvg}</span><span class="preset-name"></span>`;
      chip.querySelector(".preset-name").textContent = preset.name;
      chip.addEventListener("click", () => applyPreset(preset));
      container.appendChild(chip);
    });
  }

  function applyPreset(preset) {
    if (!draft) return;
    const type = draft.type;
    const endpoint = preset.endpoints[type];
    const currentBase = normalizeUrl(draft.baseUrl);
    const sameProvider = [preset.endpoints.anthropic, preset.endpoints.openai].some(candidate => normalizeUrl(candidate.baseUrl) === currentBase);
    const first = preset.models[0];
    draft.baseUrl = endpoint.baseUrl;
    draft.useFullUrl = endpoint.useFullUrl;
    if (type === "openai") draft.openaiEndpoint = endpoint.openaiEndpoint;
    draft.customHeadersEnabled = endpoint.customHeaders !== null;
    draft.customHeaders = endpoint.customHeaders ? { ...endpoint.customHeaders } : {};
    draft._customHeadersText = JSON.stringify(draft.customHeaders, null, 2);
    if (!sameProvider) {
      // 切换服务商时不再沿用旧服务商密钥：编辑已有模型时标记保存后清除旧密钥，
      // 保留“保留密钥”按钮供用户显式撤销；新建模型只需清空输入。
      draft.apiKey = "";
      if (draft.hasApiKey) {
        const storedPreset = panelPresets.find(candidate =>
          [candidate.endpoints.anthropic, candidate.endpoints.openai].some(candidateEndpoint => normalizeUrl(candidateEndpoint.baseUrl) === draft._originalBaseUrl)
        );
        const sameStoredProvider = Boolean(storedPreset) && storedPreset === preset;
        draft.clearApiKey = !sameStoredProvider;
        draft._invalidateStoredKey = !sameStoredProvider;
      } else {
        draft.clearApiKey = false;
        draft._invalidateStoredKey = false;
      }
    }
    if (first) {
      draft.modelId = first.modelId;
      draft.displayName = first.displayName;
      draft.contextWindowTokens = first.contextWindowTokens;
      draft.maxOutputTokens = first.maxOutputTokens;
    }
    if (!draft.tooltip.trim()) draft.tooltip = preset.name;
    draft.icon = `brand:${preset.brandId}`;
    dirty = true;
    clearErrors();
    syncEditorFields();
    showBanner({ kind: "info", text: preset.name, detail: preset.keyHint, dismissible: true }, 3200);
  }

  // ---------------------------------------------------------------------------
  // 获取模型面板
  // ---------------------------------------------------------------------------

  /** 勾选集合只保留当前发现结果中仍存在的模型 ID。 */
  function pruneDiscoverSelection() {
    const known = new Set(discover.models);
    for (const id of Array.from(discover.selected)) {
      if (!known.has(id)) discover.selected.delete(id);
    }
  }

  function cssEscape(value) {
    return window.CSS && typeof window.CSS.escape === "function"
      ? window.CSS.escape(value)
      : String(value).replace(/["\\]/g, "\\$&");
  }

  function updateDiscoveredActions() {
    const actions = $("discoveredActions");
    const count = discover.selected.size;
    actions.hidden = !discover.panelOpen || discover.models.length === 0;
    $("discoveredSelection").textContent = T("selectedCount", count);
    const clear = $("discoveredClear");
    clear.hidden = count === 0;
    clear.disabled = batchSaving;
    const add = $("addSelectedModels");
    add.textContent = T("addSelected", count);
    add.disabled = count === 0 || saving || batchSaving || !draft;
  }

  /** 单击列表项：填入模型名称（原有单模型流程）。 */
  function pickDiscoveredModel(id) {
    if (!draft || saving || batchSaving) return;
    draft.modelId = id;
    if (!draft.displayName.trim()) draft.displayName = id;
    dirty = true;
    discover.bodyOpen = false;
    renderDiscoveredPanel();
    $("fieldModelId").value = draft.modelId;
    $("fieldDisplayName").value = draft.displayName;
    $("fieldModelId").focus();
  }

  function syncDiscoveredOption(option, id) {
    const picked = Boolean(draft) && draft.modelId === id;
    const checked = discover.selected.has(id);
    option.classList.toggle("selected", picked);
    option.classList.toggle("checked", checked);
    const toggle = option.querySelector(".option-toggle");
    if (toggle) {
      toggle.setAttribute("aria-checked", String(checked));
      const check = toggle.querySelector(".option-check");
      if (check) check.innerHTML = checked ? panelUiIcons.check : "";
    }
  }

  /** 切换列表项勾选状态，供一次添加多个模型；只更新当前行，不重建列表。 */
  function toggleDiscoveredSelection(id, option) {
    if (!draft || saving || batchSaving) return;
    if (discover.selected.has(id)) discover.selected.delete(id);
    else discover.selected.add(id);
    dirty = true;
    if (option && option.isConnected) syncDiscoveredOption(option, id);
    updateDiscoveredActions();
  }

  function renderDiscoveredPanel() {
    const panel = $("discoveredPanel");
    if (!discover.panelOpen) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    $("discoveredSummary").textContent = T("discoveredCount", discover.models.length);
    const body = $("discoveredBody");
    body.hidden = !discover.bodyOpen;
    const toggle = $("discoveredToggle");
    toggle.setAttribute("aria-expanded", String(discover.bodyOpen));
    toggle.title = discover.bodyOpen ? T("hideList") : T("showList");
    toggle.setAttribute("aria-label", toggle.title);
    toggle.innerHTML = panelUiIcons.chevronDown;
    toggle.classList.toggle("collapsed", !discover.bodyOpen);

    pruneDiscoverSelection();
    updateDiscoveredActions();
    const list = $("discoveredList");
    const previousScroll = list.scrollTop;
    list.innerHTML = "";
    const query = (discover.filter || "").trim().toLowerCase();
    const filtered = discover.models.filter(id => !query || id.toLowerCase().includes(query));
    const empty = $("discoveredEmpty");
    if (filtered.length === 0) {
      empty.hidden = false;
      empty.textContent = T("noModelsMatch");
      return;
    }
    empty.hidden = true;
    filtered.forEach(id => {
      const option = document.createElement("div");
      option.className = "discovered-option";
      option.setAttribute("role", "listitem");
      option.dataset.modelId = id;

      // 复选框单独切换勾选，保持列表展开以便一次添加多个模型。
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "option-toggle";
      toggle.setAttribute("role", "checkbox");
      toggle.setAttribute("aria-label", T("selectModelLabel", id));
      const check = document.createElement("span");
      check.className = "option-check";
      toggle.appendChild(check);
      toggle.addEventListener("click", () => toggleDiscoveredSelection(id, option));

      // 单击模型名称或行内其它位置仍按原有流程填入“模型名称”。
      const label = document.createElement("button");
      label.type = "button";
      label.className = "option-label ellipsis";
      label.textContent = id;
      label.title = T("useModelLabel", id);
      option.addEventListener("click", event => {
        if (event.target.closest && event.target.closest(".option-toggle")) return;
        pickDiscoveredModel(id);
      });

      option.appendChild(toggle);
      option.appendChild(label);
      syncDiscoveredOption(option, id);
      list.appendChild(option);
    });
    list.scrollTop = previousScroll;
  }

  // ---------------------------------------------------------------------------
  // 编辑器
  // ---------------------------------------------------------------------------

  function renderEffortOptions() {
    const select = $("fieldEffort");
    const isAnthropic = draft.type === "anthropic";
    const current = isAnthropic ? draft.anthropicThinkingEffort : draft.reasoningEffort;
    select.innerHTML = "";
    const options = [
      ["", T("effortUnset")],
      ["low", T("effortLow")],
      ["medium", T("effortMedium")],
      ["high", T("effortHigh")],
      ["xhigh", T("effortXHigh")],
      ["max", T("effortMax")]
    ];
    options.forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    });
    select.value = current || "";
    $("effortLabel").textContent = isAnthropic ? T("thinkingEffort") : T("reasoningEffort");
    $("effortHint").textContent = isAnthropic ? T("effortHintAnthropic") : T("effortHintOpenAI");
  }

  function renderFallbackOptions() {
    const select = $("fieldFallback");
    select.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = T("failoverNone");
    select.appendChild(none);
    models
      .filter(model => !draft.id || model.id !== draft.id)
      .forEach(model => {
        const option = document.createElement("option");
        option.value = model.id;
        option.textContent = `${model.displayName} (${model.modelId})`;
        select.appendChild(option);
      });
    if (draft.fallbackModelId && !models.some(model => model.id === draft.fallbackModelId && model.id !== draft.id)) {
      draft.fallbackModelId = null;
    }
    select.value = draft.fallbackModelId || "";
  }

  function renderIconPickerList() {
    const container = $("iconPickerList");
    const query = (($("iconSearch") && $("iconSearch").value) || "").trim().toLowerCase();
    container.innerHTML = "";
    const groups = [
      ["auto", T("iconAuto")],
      ["brand", T("iconBrands")],
      ["symbol", T("iconSymbols")]
    ];
    let rendered = 0;
    groups.forEach(([group, label]) => {
      const items = panelIconOptions.filter(option => option.group === group && (!query || option.label.toLowerCase().includes(query) || option.id.toLowerCase().includes(query)));
      if (items.length === 0) return;
      const heading = document.createElement("div");
      heading.className = "icon-group-label";
      heading.textContent = label;
      container.appendChild(heading);
      const grid = document.createElement("div");
      grid.className = `icon-group-grid ${group}`;
      items.forEach(option => {
        const selected = Boolean(draft) && (draft.icon || "") === option.id;
        const button = document.createElement("button");
        button.type = "button";
        button.className = `icon-option${selected ? " selected" : ""}`;
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(selected));
        button.dataset.iconId = option.id;
        button.title = option.label;
        button.setAttribute("aria-label", option.label);
        button.innerHTML = option.svg;
        button.addEventListener("click", () => {
          if (!draft) return;
          draft.icon = option.id;
          dirty = true;
          closeIconPopover();
          syncEditorFields();
          $("iconPickerButton").focus();
        });
        grid.appendChild(button);
        rendered++;
      });
      container.appendChild(grid);
    });
    if (rendered === 0) {
      const none = document.createElement("p");
      none.className = "status icon-empty";
      none.textContent = T("noModelsMatch");
      container.appendChild(none);
    }
    if (iconPopoverOpen) positionIconPopover();
  }

  function discoverReady() {
    if (!draft) return false;
    const hasKey = Boolean((draft.apiKey || "").trim()) || (draft.hasApiKey && !draft.clearApiKey);
    return Boolean((draft.baseUrl || "").trim()) && hasKey;
  }

  function updateDiscoverButton() {
    const button = $("discoverModels");
    button.disabled = discover.loading || !discoverReady();
    button.textContent = discover.loading ? T("fetchingModels") : T("fetchModels");
    button.classList.toggle("loading", discover.loading);
    const hasUrl = Boolean((draft && draft.baseUrl || "").trim());
    const hasKey = Boolean(draft && ((draft.apiKey || "").trim() || (draft.hasApiKey && !draft.clearApiKey)));
    button.title = !hasUrl ? T("baseUrlMissing") : !hasKey ? T("apiKeyMissingModels") : T("fetchModels");
  }

  function updateResolvedPreview() {
    const resolvedEl = $("resolvedUrl");
    const raw = (draft.baseUrl || "").trim();
    if (!raw) {
      resolvedEl.hidden = true;
      resolvedEl.innerHTML = "";
      return;
    }
    let resolved;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        resolvedEl.hidden = true;
        resolvedEl.innerHTML = "";
        return;
      }
      resolved = describeEndpoint(draft);
    } catch {
      resolvedEl.hidden = true;
      resolvedEl.innerHTML = "";
      return;
    }
    resolvedEl.hidden = false;
    resolvedEl.innerHTML = `<span class="resolved-label"></span><code class="resolved-value"></code>`;
    resolvedEl.querySelector(".resolved-label").textContent = T("resolvedUrl");
    resolvedEl.querySelector(".resolved-value").textContent = resolved;
  }

  function updateApiKeyUi() {
    const hasStored = Boolean(draft.id && draft.hasApiKey && !draft.clearApiKey);
    $("fieldApiKey").type = draft._showKey ? "text" : "password";
    $("fieldApiKey").placeholder = hasStored ? draft.apiKeyMask || T("apiKeyPlaceholder") : T("apiKeyPlaceholder");
    const hint = $("apiKeyHint");
    hint.textContent = draft.clearApiKey ? T("apiKeyWillClear") : hasStored ? T("apiKeyStoredMask") : T("apiKeyHint");
    const clearButton = $("clearApiKey");
    if (clearButton) {
      clearButton.hidden = !(draft.id && draft.hasApiKey);
      clearButton.textContent = draft.clearApiKey ? T("apiKeyUndoClear") : T("apiKeyClear");
      clearButton.setAttribute("aria-pressed", String(Boolean(draft.clearApiKey)));
    }
    const toggle = $("toggleKey");
    toggle.innerHTML = draft._showKey ? panelUiIcons.eyeOff : panelUiIcons.eye;
    toggle.setAttribute("aria-pressed", String(Boolean(draft._showKey)));
    toggle.title = draft._showKey ? T("hideKey") : T("showKey");
    toggle.setAttribute("aria-label", toggle.title);
  }

  function syncEditorFields() {
    if (!draft) return;
    const isOpenAI = draft.type === "openai";
    const isChat = draft.openaiEndpoint === "/v1/chat/completions";
    $("editorTitle").textContent = draft.id ? T("editDialogTitle") : T("addDialogTitle");
    const kickerParts = [
      isOpenAI ? T("typeBadgeOpenAI") : T("typeBadgeAnthropic"),
      isOpenAI ? (isChat ? T("protocolBadgeChat") : T("protocolBadgeResponses")) : T("protocolBadgeMessages")
    ];
    if (draft.useFullUrl) kickerParts.push(T("fullUrlBadge"));
    $("editorSubmitLabel").textContent = kickerParts.join(" · ");
    $("editorIcon").innerHTML = renderIconSvg(draft.icon, draft.baseUrl, 24);
    renderPresetChips();

    // 协议
    $("typeOpenAI").setAttribute("aria-checked", String(isOpenAI));
    $("typeAnthropic").setAttribute("aria-checked", String(!isOpenAI));
    $("typeOpenAI").classList.toggle("active", isOpenAI);
    $("typeAnthropic").classList.toggle("active", !isOpenAI);
    $("typeHint").textContent = isOpenAI ? T("typeOpenAIHint") : T("typeAnthropicHint");
    $("protocolField").hidden = !isOpenAI;
    $("protocolResponses").setAttribute("aria-checked", String(!isChat));
    $("protocolChat").setAttribute("aria-checked", String(isChat));
    $("protocolResponses").classList.toggle("active", !isChat);
    $("protocolChat").classList.toggle("active", isChat);

    // 地址
    const fullUrl = Boolean(draft.useFullUrl);
    $("baseUrlLabel").textContent = fullUrl ? T("fullRequestUrl") : T("serverAddress");
    $("fieldBaseUrl").placeholder = fullUrl
      ? draft.type === "anthropic"
        ? "https://api.anthropic.com/v1/messages"
        : isChat
          ? "https://api.openai.com/v1/chat/completions"
          : "https://api.openai.com/v1/responses"
      : draft.type === "anthropic"
        ? "https://api.anthropic.com"
        : "https://api.openai.com";
    $("fieldBaseUrl").value = draft.baseUrl;
    $("fieldUseFullUrl").checked = fullUrl;
    $("baseUrlHint").textContent = fullUrl ? T("fullUrlHint") : T("urlHint");
    updateResolvedPreview();

    // API Key
    $("fieldApiKey").value = draft.apiKey;
    updateApiKeyUi();
    updateDiscoverButton();

    // 模型名称与显示名称
    $("fieldModelId").value = draft.modelId;
    $("fieldDisplayName").value = draft.displayName;

    // 图标
    $("iconCurrent").innerHTML = renderIconSvg(draft.icon, draft.baseUrl, 18);
    $("iconCurrentLabel").textContent = iconLabel(draft.icon);

    // 令牌与强度
    $("fieldContext").value = draft.contextWindowTokens ?? "";
    $("fieldMaxOutput").value = draft.maxOutputTokens ?? "";
    renderEffortOptions();
    $("fieldTooltip").value = draft.tooltip;
    $("tooltipWarning").hidden = Array.from(draft.tooltip || "").length <= 5;
    $("tooltipWarning").textContent = T("tooltipWarning");

    // 高级选项
    $("toggleCustomHeaders").checked = Boolean(draft.customHeadersEnabled);
    $("toggleExtraParams").checked = Boolean(draft.extraParamsEnabled);
    $("fieldCustomHeaders").value = draft._customHeadersText;
    $("fieldExtraParams").value = draft._extraParamsText;
    $("fieldCustomHeaders").disabled = !draft.customHeadersEnabled;
    $("fieldExtraParams").disabled = !draft.extraParamsEnabled;
    const advanced = $("advancedSection");
    const managed = (value, initial) => Boolean(value) && value !== initial;
    const advancedDirty =
      managed(draft._customHeadersText, JSON.stringify(draft.customHeaders || {}, null, 2)) ||
      managed(draft._extraParamsText, JSON.stringify(draft.extraParams || {}, null, 2));
    // 仅在已有自定义内容时自动展开；不覆盖用户手动展开的状态（否则拨动开关时会被收起）。
    if (advancedDirty) advanced.open = true;

    renderFallbackOptions();
    $("fieldEffort").disabled = false;

    $("editorSave").disabled = saving || batchSaving;
    $("editorSaveAndTest").disabled = saving || batchSaving;
    $("editorCancel").textContent = saving || batchSaving ? T("working") : T("cancel");
    $("editorCancel").disabled = saving || batchSaving;
    renderDiscoveredPanel();
    renderIconPickerList();
  }

  function focusableIn(root) {
    return Array.from(root.querySelectorAll('button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(el => {
      if (el.closest("[hidden]")) return false;
      const style = window.getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden";
    });
  }

  function lockFloor() {
    document.body.classList.add("modal-open");
  }

  function unlockFloorIfIdle() {
    if ($("editorOverlay").hidden && $("confirmOverlay").hidden && $("transferOverlay").hidden) {
      document.body.classList.remove("modal-open");
    }
  }

  function openEditorOverlay() {
    lastFocusBeforeDialog = document.activeElement;
    $("editorOverlay").hidden = false;
    lockFloor();
    window.setTimeout(() => {
      $("fieldBaseUrl").focus();
    }, 0);
  }

  function closeEditorOverlay() {
    $("editorOverlay").hidden = true;
    closeIconPopover();
    clearBanner();
    clearErrors();
    unlockFloorIfIdle();
    const previous = lastFocusBeforeDialog;
    lastFocusBeforeDialog = null;
    if (previous && typeof previous.focus === "function" && document.contains(previous)) {
      window.setTimeout(() => previous.focus(), 0);
    }
  }

  function resetDiscover() {
    discover = { loading: false, panelOpen: false, bodyOpen: true, models: [], filter: "", requestId: null, selected: new Set() };
    $("discoveredFilter").value = "";
  }

  function openNewDraft() {
    draft = emptyDraft();
    dirty = false;
    resetDiscover();
    clearBanner();
    clearErrors();
    syncEditorFields();
    const advanced = $("advancedSection");
    if (advanced) advanced.open = false;
    openEditorOverlay();
  }

  function openEditDraft(model) {
    draft = draftFromModel(model);
    dirty = false;
    resetDiscover();
    clearBanner();
    clearErrors();
    syncEditorFields();
    openEditorOverlay();
  }

  function requestCloseEditor() {
    if (saving || batchSaving) return;
    if (dirty) {
      openConfirm({
        title: T("discardTitle"),
        body: T("discardBody"),
        confirmLabel: T("discardConfirm"),
        cancelLabel: T("keepEditing"),
        icon: panelUiIcons.alert,
        danger: true,
        onConfirm: () => {
          closeConfirm();
          closeEditorOverlay();
          draft = null;
          dirty = false;
        }
      });
      return;
    }
    closeEditorOverlay();
    draft = null;
  }

  function openConfirm(config) {
    lastFocusBeforeConfirm = document.activeElement;
    confirmAction = config;
    $("confirmIcon").innerHTML = config.icon || panelUiIcons.alert;
    $("confirmTitle").textContent = config.title;
    $("confirmBody").textContent = config.body;
    $("confirmOk").textContent = config.confirmLabel;
    $("confirmOk").className = config.danger ? "danger" : "primary";
    $("confirmCancel").textContent = config.cancelLabel || T("cancel");
    $("confirmOverlay").hidden = false;
    lockFloor();
    window.setTimeout(() => $("confirmCancel").focus(), 0);
  }

  function closeConfirm() {
    $("confirmOverlay").hidden = true;
    confirmAction = null;
    unlockFloorIfIdle();
    const previous = lastFocusBeforeConfirm;
    lastFocusBeforeConfirm = null;
    if (previous && typeof previous.focus === "function" && document.contains(previous)) {
      window.setTimeout(() => previous.focus(), 0);
    }
  }

  function askDelete(model) {
    openConfirm({
      title: T("confirmDeleteTitle"),
      body: T("confirmDeleteBody", model.displayName),
      confirmLabel: T("confirmDeleteYes"),
      cancelLabel: T("cancel"),
      icon: panelUiIcons.trash,
      danger: true,
      onConfirm: () => {
        const id = model.id;
        closeConfirm();
        post("deleteModel", { id });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 保存、测试与获取模型
  // ---------------------------------------------------------------------------

  function submitEditor(andTest) {
    if (!draft || saving || batchSaving) return;
    const result = validateDraft();
    if (!result.ok) {
      showErrors(result.errors);
      return;
    }
    clearErrors();
    clearBanner();
    saving = true;
    $("editorSave").disabled = true;
    $("editorSaveAndTest").disabled = true;
    $("editorCancel").disabled = true;
    $("editorCancel").textContent = T("working");
    post("saveModel", {
      id: draft.id,
      model: result.payload,
      andTest: Boolean(andTest)
    });
  }

  function setBatchBusy(busy) {
    batchSaving = busy;
    $("editorSave").disabled = busy;
    $("editorSaveAndTest").disabled = busy;
    $("editorCancel").textContent = busy ? T("working") : T("cancel");
    $("editorCancel").disabled = busy;
    updateDiscoveredActions();
  }

  /** 用当前表单配置为每个勾选的模型创建一条记录。 */
  function submitBatchAdd() {
    if (!draft || saving || batchSaving) return;
    if (discover.selected.size === 0) {
      showBanner({ kind: "error", text: T("selectAtLeastOneModel"), dismissible: true });
      return;
    }
    const result = validateDraft();
    // 批量添加时每个模型的 modelId 来自勾选项，因此不要求表单里已填写模型名称；
    // 显示名称统一使用各自 modelId，忽略表单里为单个模型准备的显示名称。
    delete result.errors.modelId;
    if (Object.keys(result.errors).length > 0) {
      $("fieldModelId").removeAttribute("aria-invalid");
      const modelError = document.querySelector('[data-error-for="modelId"]');
      if (modelError) modelError.hidden = true;
      result.ok = false;
      showErrors(result.errors);
      return;
    }
    clearErrors();
    clearBanner();
    setBatchBusy(true);
    const ordered = discover.models.filter(id => discover.selected.has(id));
    post("saveModels", {
      modelIds: ordered,
      model: result.payload
    });
  }

  function startTest(model) {
    if (activeTests.has(model.id)) return;
    const testId = `${model.id}:${Date.now().toString(36)}`;
    activeTests.set(model.id, testId);
    testStates.delete(model.id);
    renderModelList();
    post("testModel", { id: model.id, testId });
  }

  function positionIconPopover() {
    if (!iconPopoverOpen) return;
    const popover = $("iconPickerPopover");
    const button = $("iconPickerButton");
    const rect = button.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const gap = 6;
    const width = Math.min(320, vw - margin * 2);
    popover.style.width = `${width}px`;
    const search = popover.querySelector(".icon-search");
    const list = $("iconPickerList");
    const chrome = 18 + (search ? search.offsetHeight + 8 : 38);
    const below = vh - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const placeBelow = below >= above;
    const space = Math.max(120, placeBelow ? below : above);
    list.style.maxHeight = `${Math.max(72, Math.min(340, space) - chrome)}px`;
    const left = Math.max(margin, Math.min(rect.left, vw - margin - width));
    popover.style.left = `${left}px`;
    const height = popover.offsetHeight;
    let top = placeBelow ? rect.bottom + gap : rect.top - gap - height;
    if (top < margin) top = margin;
    if (top + height > vh - margin) top = Math.max(margin, vh - margin - height);
    popover.style.top = `${top}px`;
  }

  function closeIconPopover() {
    if (!iconPopoverOpen) return;
    iconPopoverOpen = false;
    $("iconPickerPopover").hidden = true;
    $("iconPickerButton").setAttribute("aria-expanded", "false");
  }

  function bindEvents() {
    $("addModel").addEventListener("click", openNewDraft);
    $("clearDefault").addEventListener("click", () => post("clearDefault"));
    $("exportModels").addEventListener("click", requestExport);
    $("importModels").addEventListener("click", requestImportPick);
    $("transferOk").addEventListener("click", confirmTransfer);
    $("transferCancel").addEventListener("click", requestCloseTransfer);
    $("transferClose").addEventListener("click", requestCloseTransfer);
    $("transferOverlay").addEventListener("mousedown", event => {
      if (event.target === $("transferOverlay")) requestCloseTransfer();
    });
    $("transferBody").addEventListener("change", event => {
      if (event.target && event.target.id === "transferIncludeKeys") updateExportNote();
    });
    $("transferBody").addEventListener("click", event => {
      const button = event.target && event.target.closest ? event.target.closest("button[data-mode]") : null;
      if (!button || transferBusy || transferReplace === (button.dataset.mode === "replace")) return;
      transferReplace = button.dataset.mode === "replace";
      updateImportModeUi();
    });
    $("modelFilter").addEventListener("input", event => {
      filterText = event.target.value;
      renderModelList();
    });

    // 协议分段
    $("fieldType").addEventListener("click", event => {
      const button = event.target.closest("button[data-type]");
      if (!button || !draft || button.dataset.type === draft.type) return;
      const next = button.dataset.type;
      const other = next === "anthropic" ? "openai" : "anthropic";
      const preset = panelPresets.find(candidate => normalizeUrl(candidate.endpoints[other].baseUrl) === normalizeUrl(draft.baseUrl));
      draft.type = next;
      if (preset) {
        const endpoint = preset.endpoints[next];
        const headersEdited = draft._customHeadersText !== JSON.stringify(draft.customHeaders || {}, null, 2);
        draft.baseUrl = endpoint.baseUrl;
        draft.useFullUrl = endpoint.useFullUrl;
        draft.openaiEndpoint = next === "openai" ? endpoint.openaiEndpoint : draft.openaiEndpoint;
        if (!headersEdited) {
          draft.customHeadersEnabled = endpoint.customHeaders !== null;
          draft.customHeaders = endpoint.customHeaders ? { ...endpoint.customHeaders } : {};
          draft._customHeadersText = JSON.stringify(draft.customHeaders, null, 2);
        }
        draft.icon = `brand:${preset.brandId}`;
      }
      dirty = true;
      clearErrors();
      syncEditorFields();
    });
    $("fieldProtocol").addEventListener("click", event => {
      const button = event.target.closest("button[data-endpoint]");
      if (!button || !draft || button.dataset.endpoint === draft.openaiEndpoint) return;
      draft.openaiEndpoint = button.dataset.endpoint;
      dirty = true;
      syncEditorFields();
    });

    // 地址
    $("fieldBaseUrl").addEventListener("input", event => {
      draft.baseUrl = event.target.value;
      dirty = true;
      renderPresetChips();
      updateResolvedPreview();
      updateDiscoverButton();
    });
    $("fieldUseFullUrl").addEventListener("change", event => {
      draft.useFullUrl = event.target.checked;
      dirty = true;
      syncEditorFields();
    });
    $("fieldApiKey").addEventListener("input", event => {
      draft.apiKey = event.target.value;
      if (draft.apiKey) draft.clearApiKey = false;
      else if (draft._invalidateStoredKey && draft.hasApiKey) draft.clearApiKey = true;
      dirty = true;
      updateDiscoverButton();
      updateApiKeyUi();
    });
    $("toggleKey").addEventListener("click", () => {
      draft._showKey = !draft._showKey;
      updateApiKeyUi();
    });
    $("clearApiKey").addEventListener("click", () => {
      if (!draft) return;
      if (draft.clearApiKey) {
        draft.clearApiKey = false;
        draft._invalidateStoredKey = false;
        updateApiKeyUi();
        updateDiscoverButton();
        $("fieldApiKey").focus();
        return;
      }
      draft.clearApiKey = true;
      draft.apiKey = "";
      dirty = true;
      $("fieldApiKey").value = "";
      updateApiKeyUi();
      updateDiscoverButton();
      $("fieldApiKey").focus();
    });
    $("fieldModelId").addEventListener("input", event => {
      draft.modelId = event.target.value;
      dirty = true;
    });
    $("fieldDisplayName").addEventListener("input", event => {
      draft.displayName = event.target.value;
      dirty = true;
    });
    $("fieldContext").addEventListener("input", event => {
      draft.contextWindowTokens = event.target.value;
      dirty = true;
    });
    $("fieldMaxOutput").addEventListener("input", event => {
      draft.maxOutputTokens = event.target.value;
      dirty = true;
    });
    $("fieldTooltip").addEventListener("input", event => {
      draft.tooltip = event.target.value;
      dirty = true;
      $("tooltipWarning").hidden = Array.from(draft.tooltip || "").length <= 5;
    });
    $("fieldFallback").addEventListener("change", event => {
      draft.fallbackModelId = event.target.value || null;
      dirty = true;
    });
    $("fieldEffort").addEventListener("change", event => {
      const value = event.target.value || null;
      if (draft.type === "anthropic") draft.anthropicThinkingEffort = value;
      else draft.reasoningEffort = value;
      dirty = true;
    });
    $("toggleCustomHeaders").addEventListener("change", event => {
      draft.customHeadersEnabled = event.target.checked;
      dirty = true;
      syncEditorFields();
    });
    $("toggleExtraParams").addEventListener("change", event => {
      draft.extraParamsEnabled = event.target.checked;
      dirty = true;
      syncEditorFields();
    });
    $("fieldCustomHeaders").addEventListener("input", event => {
      draft._customHeadersText = event.target.value;
      if (draft.customHeadersEnabled) {
        const parsed = parseJsonObject(draft._customHeadersText, true);
        if (parsed.ok) draft.customHeaders = parsed.value;
      }
      dirty = true;
    });
    $("fieldExtraParams").addEventListener("input", event => {
      draft._extraParamsText = event.target.value;
      dirty = true;
    });

    // 获取模型
    $("discoverModels").addEventListener("click", () => {
      if (!draft || discover.loading || batchSaving) return;
      const errors = {};
      if (!(draft.baseUrl || "").trim()) errors.baseUrl = T("baseUrlMissing");
      if (!(draft.apiKey || "").trim() && !(draft.hasApiKey && !draft.clearApiKey)) {
        errors.apiKey = T("apiKeyMissingModels");
      }
      let headersForDiscover = {};
      if (draft.customHeadersEnabled) {
        const parsed = parseJsonObject(draft._customHeadersText, true);
        if (!parsed.ok) {
          errors.customHeaders = T("customHeadersInvalid");
        } else {
          headersForDiscover = parsed.value;
          draft.customHeaders = headersForDiscover;
        }
      }
      if (Object.keys(errors).length > 0) {
        showErrors(errors);
        return;
      }
      clearErrors();
      discover.loading = true;
      discover.requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      discover.panelOpen = false;
      discover.models = [];
      discover.selected = new Set();
      updateDiscoverButton();
      post("discoverModels", {
        requestId: discover.requestId,
        draft: {
          id: draft.id,
          type: draft.type,
          baseUrl: draft.baseUrl.trim(),
          apiKey: (draft.apiKey || "").trim(),
          useStoredKey: Boolean(draft.id && !draft.apiKey.trim() && draft.hasApiKey && !draft.clearApiKey),
          openaiEndpoint: draft.openaiEndpoint,
          useFullUrl: Boolean(draft.useFullUrl),
          customHeadersEnabled: Boolean(draft.customHeadersEnabled),
          customHeaders: headersForDiscover
        }
      });
    });
    $("discoveredFilter").addEventListener("input", event => {
      discover.filter = event.target.value;
      renderDiscoveredPanel();
    });
    $("discoveredToggle").addEventListener("click", () => {
      discover.bodyOpen = !discover.bodyOpen;
      renderDiscoveredPanel();
    });
    $("addSelectedModels").addEventListener("click", submitBatchAdd);
    $("discoveredClear").addEventListener("click", () => {
      if (saving || batchSaving || discover.selected.size === 0) return;
      discover.selected.clear();
      dirty = true;
      renderDiscoveredPanel();
    });

    // 图标选择器
    $("iconPickerButton").addEventListener("click", () => {
      iconPopoverOpen = !iconPopoverOpen;
      $("iconPickerPopover").hidden = !iconPopoverOpen;
      $("iconPickerButton").setAttribute("aria-expanded", String(iconPopoverOpen));
      if (iconPopoverOpen) {
        $("iconSearch").value = "";
        renderIconPickerList();
        positionIconPopover();
        window.setTimeout(() => $("iconSearch").focus(), 0);
      }
    });
    $("iconSearch").addEventListener("input", renderIconPickerList);
    window.addEventListener("resize", positionIconPopover);
    const dialogBody = document.querySelector("#editorForm .dialog-body");
    if (dialogBody) {
      dialogBody.addEventListener("scroll", positionIconPopover, { passive: true });
    }
    document.addEventListener("mousedown", event => {
      if (!iconPopoverOpen) return;
      const picker = $("iconPickerButton").closest(".icon-picker");
      if (picker && !picker.contains(event.target)) closeIconPopover();
    });

    // 表单与弹窗
    $("editorForm").addEventListener("submit", event => {
      event.preventDefault();
      submitEditor(false);
    });
    $("editorSaveAndTest").addEventListener("click", () => submitEditor(true));
    $("editorCancel").addEventListener("click", requestCloseEditor);
    $("editorClose").addEventListener("click", requestCloseEditor);
    $("editorOverlay").addEventListener("mousedown", event => {
      if (event.target === $("editorOverlay")) requestCloseEditor();
    });
    $("confirmCancel").addEventListener("click", closeConfirm);
    $("confirmOk").addEventListener("click", () => {
      if (confirmAction && confirmAction.onConfirm) confirmAction.onConfirm();
    });
    $("confirmOverlay").addEventListener("mousedown", event => {
      if (event.target === $("confirmOverlay")) closeConfirm();
    });

    document.addEventListener("keydown", event => {
      const confirmOpen = !$("confirmOverlay").hidden;
      const editorOpen = !$("editorOverlay").hidden;
      const transferOpen = !$("transferOverlay").hidden;
      if (!confirmOpen && !editorOpen && !transferOpen) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (confirmOpen) closeConfirm();
        else if (transferOpen) requestCloseTransfer();
        else if (iconPopoverOpen) {
          closeIconPopover();
          $("iconPickerButton").focus();
        } else requestCloseEditor();
        return;
      }
      if (event.key === "Tab") {
        const root = confirmOpen ? $("confirmDialog") : transferOpen ? $("transferDialog") : $("editorDialog");
        const items = focusableIn(root);
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        } else if (!root.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === "Enter" &&
        transferOpen &&
        !confirmOpen &&
        !editorOpen &&
        !transferBusy
      ) {
        event.preventDefault();
        confirmTransfer();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && editorOpen && !confirmOpen) {
        event.preventDefault();
        submitEditor(false);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 导入 / 导出 AI 配置
  // ---------------------------------------------------------------------------

  function nextTransferRequestId(prefix) {
    transferRequestId = `${prefix}_${++transferCounter}`;
    return transferRequestId;
  }

  function updateTransferBusy() {
    const ok = $("transferOk");
    const exporting = transferMode === "export";
    const confirmation = $("transferConfirmRemoval");
    ok.disabled = transferBusy || (!exporting && pendingImport &&
      (!pendingImport.valid || (confirmation && !confirmation.checked)));
    ok.textContent = transferBusy ? T("working") : exporting ? T("exportOk")
      : !pendingImport ? T("importChooseFile") : transferReplace ? T("importModeReplace") : T("importOk");
    ok.className = !exporting && transferReplace ? "danger" : "primary";
    $("transferCancel").textContent = exporting && pendingImport ? T("importBack") : T("cancel");
    for (const el of $("transferDialog").querySelectorAll("button:not(#transferOk),input")) el.disabled = transferBusy;
  }

  function showTransferError(text) {
    const error = $("transferError");
    if (!error) return;
    error.textContent = text || "";
    error.hidden = !text;
    if (text) error.scrollIntoView?.({ block: "nearest" });
  }

  function updateExportNote() {
    const include = $("transferIncludeKeys").checked;
    const note = $("transferNote");
    note.textContent = include ? T("exportKeysWarning") : T("exportKeysOmitted");
    note.classList.toggle("warn", include);
  }

  // 文件内容只通过 textContent 输出。预览不需要 API Key 和完整请求参数。
  function appendTransfer(parent, tag, className, text, id) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (id) node.id = id;
    parent.appendChild(node);
    return node;
  }

  function transferButton(parent, text, id, action) {
    const button = appendTransfer(parent, "button", "secondary small", text, id);
    button.type = "button";
    button.addEventListener("click", action);
    return button;
  }

  function transferCheck(parent, id, text, checked = false) {
    const label = appendTransfer(parent, "label", "transfer-check");
    const input = appendTransfer(label, "input", "", "", id);
    input.type = "checkbox";
    input.checked = checked;
    const box = appendTransfer(label, "span", "checkbox-box");
    box.setAttribute("aria-hidden", "true");
    box.innerHTML = panelUiIcons.check;
    appendTransfer(label, "span", "transfer-check-text", text);
    return input;
  }

  function renderTransferRows(parent, rows) {
    const wrap = appendTransfer(parent, "div", "transfer-table-wrap");
    wrap.tabIndex = 0;
    const table = appendTransfer(wrap, "table", "transfer-table");
    const head = table.createTHead().insertRow();
    for (const key of ["importColumnModel", "importColumnAction", "importColumnKey"]) {
      appendTransfer(head, "th", "", T(key)).scope = "col";
    }
    const actions = { add: "importNew", update: "importUpdate", remove: "importRemove" };
    const keys = { provided: "importKeyProvided", kept: "importKeyKept", cleared: "importKeyCleared", missing: "importKeyMissing", removed: "importKeyRemoved" };
    const body = table.createTBody();
    let shown = 0;
    const more = transferButton(wrap, T("importMore"), "transferMore", appendPage);
    function appendPage() {
      const end = Math.min(shown + 50, rows.length);
      for (; shown < end; shown++) {
        const row = rows[shown];
        const tr = body.insertRow();
        tr.dataset.action = row.action;
        const cell = tr.insertCell();
        appendTransfer(cell, "strong", "", row.name);
        if (row.oldAddress) {
          appendTransfer(cell, "span", "transfer-changed", T("importChanged"));
          appendTransfer(cell, "del", "transfer-address", row.oldAddress);
        }
        appendTransfer(cell, "span", "transfer-address", row.address);
        appendTransfer(tr.insertCell(), "span", "transfer-action", T(actions[row.action]));
        const key = tr.insertCell();
        key.textContent = T(keys[row.key]);
        if (row.key === "cleared") key.className = "transfer-changed";
      }
      more.hidden = shown >= rows.length;
    }
    appendPage();
  }

  function updateTransferSelection() {
    const p = pendingImport.preview;
    const result = pendingImport.useFileSelection ? p.selected : transferReplace ? p.replace : p.merge;
    const summary = $("transferSelection");
    summary.replaceChildren();
    if (!result) return;
    appendTransfer(summary, "span", "", T("importGlobal"));
    appendTransfer(summary, "strong", "", p.current && p.current !== result.global ? `${p.current} → ${result.global}` : result.global);
    if (result.workspace) {
      appendTransfer(summary, "span", "", T("importWorkspace"));
      appendTransfer(summary, "strong", "", result.workspace);
    }
  }

  function updateImportModeUi() {
    for (const button of $("transferBody").querySelectorAll("button[data-mode]")) {
      const active = (button.dataset.mode === "replace") === transferReplace;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    const hint = $("transferModeHint");
    hint.textContent = transferReplace ? T("importModeReplaceHint") : T("importModeMergeHint");
    hint.classList.toggle("warn", transferReplace);
    const plan = pendingImport.preview;
    const area = $("transferPlan");
    area.replaceChildren();
    const removed = transferReplace ? plan.removed : [];
    const changes = [T("importAdded", plan.added), T("importUpdated", plan.updated), T("importRemoved", removed.length)];
    appendTransfer(area, "p", "transfer-counts", changes.join("  ·  ")).setAttribute("role", "status");
    // 先列出将移除的条目，长列表也能直接看到删除影响。
    renderTransferRows(area, [...removed, ...plan.rows]);
    if (plan.fileDefault) {
      const use = transferCheck(area, "transferUseDefault", T("importFileDefault", plan.fileDefault), pendingImport.useFileSelection);
      use.addEventListener("change", () => {
        pendingImport.useFileSelection = use.checked;
        updateTransferSelection();
      });
    }
    appendTransfer(area, "div", "transfer-selection", "", "transferSelection").setAttribute("aria-live", "polite");
    updateTransferSelection();
    if (transferReplace && plan.existing) {
      const warning = appendTransfer(area, "div", "transfer-removal");
      if (removed.length) {
        transferCheck(warning, "transferConfirmRemoval", T("importConfirmRemoval", removed.length))
          .addEventListener("change", updateTransferBusy);
      }
      transferButton(warning, T("importBackup"), "transferBackup", () => openTransferDialog("export"));
    }
    updateTransferBusy();
  }

  function renderTransferBody() {
    const body = $("transferBody");
    body.replaceChildren();
    body.scrollTop = 0;
    $("transferDialog").classList.toggle("preview", transferMode === "import" && !!pendingImport);
    if (transferMode === "export") {
      appendTransfer(body, "p", "transfer-summary", T("exportBody", pendingImport ? pendingImport.preview.existing : models.length));
      const toggle = appendTransfer(body, "label", "toggle-row transfer-toggle");
      appendTransfer(toggle, "input", "", "", "transferIncludeKeys").type = "checkbox";
      appendTransfer(toggle, "span", "switch").setAttribute("aria-hidden", "true");
      appendTransfer(toggle, "span", "", T("exportIncludeKeys"), "transferIncludeKeysLabel");
      appendTransfer(body, "p", "transfer-note", "", "transferNote");
      updateExportNote();
      appendTransfer(body, "p", "transfer-note", T("exportReview"));
    } else if (pendingImport) {
      const p = pendingImport;
      const file = appendTransfer(body, "div", "transfer-file");
      const info = appendTransfer(file, "div");
      appendTransfer(info, "strong", "", p.fileName);
      appendTransfer(info, "span", "transfer-summary", T("importSummary", p.valid, p.total));
      transferButton(file, T("importChooseFile"), "transferRepick", pickImportFile);
      if (p.preview.workspaceOverride) appendTransfer(body, "p", "transfer-note warn", T("importScopeWarning"));
      if (p.valid) {
        const group = appendTransfer(body, "div", "segmented transfer-mode");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", T("importModeLabel"));
        for (const mode of ["merge", "replace"]) {
          const button = appendTransfer(group, "button", "segment", T(mode === "merge" ? "importModeMerge" : "importModeReplace"));
          button.type = "button";
          button.dataset.mode = mode;
        }
        appendTransfer(body, "p", "transfer-note", "", "transferModeHint");
        appendTransfer(body, "section", "", "", "transferPlan");
        updateImportModeUi();
        appendTransfer(body, "p", "transfer-note", T(p.includesApiKeys ? "importKeysIncluded" : "importKeysMissing"));
      }
      if (p.invalid.length) {
        const details = appendTransfer(body, "details", "transfer-invalid");
        details.open = true;
        appendTransfer(details, "summary", "transfer-invalid-heading", T("importInvalidHeading", p.skipped));
        const list = appendTransfer(details, "ul", "transfer-invalid-list");
        for (const item of p.invalid) {
          appendTransfer(list, "li", "", item.label
            ? T("importInvalidItem", item.index, item.label, item.reason || "")
            : T("importInvalidItemNoLabel", item.index, item.reason || ""));
        }
        if (p.skipped > p.invalid.length) appendTransfer(details, "p", "transfer-note", T("importInvalidLimit", p.invalid.length));
      }
    } else {
      appendTransfer(body, "p", "transfer-summary", T("importNoFilePrompt"));
    }
    const error = appendTransfer(body, "p", "transfer-error", "", "transferError");
    error.setAttribute("role", "alert");
    error.hidden = true;
  }

  function openTransferDialog(mode) {
    if (!transferMode) lastFocusBeforeTransfer = document.activeElement;
    transferMode = mode;
    transferBusy = false;
    $("transferIcon").innerHTML = mode === "export" ? panelUiIcons.download : panelUiIcons.upload;
    $("transferTitle").textContent = T(mode === "export" ? "exportTitle" : "importTitle");
    renderTransferBody();
    $("transferOverlay").hidden = false;
    lockFloor();
    updateTransferBusy();
    const target = $("transferIncludeKeys") || $("transferRepick") || $("transferOk");
    target.focus();
  }

  function closeTransferDialog() {
    $("transferOverlay").hidden = true;
    transferMode = null;
    transferBusy = transferReplace = false;
    transferRequestId = "";
    pendingImport = null;
    $("transferBody").replaceChildren();
    unlockFloorIfIdle();
    lastFocusBeforeTransfer?.focus();
    lastFocusBeforeTransfer = null;
  }

  function requestCloseTransfer() {
    if (transferBusy) return;
    if (transferMode === "export" && pendingImport) return openTransferDialog("import");
    if (pendingImport) post("importCancel", { requestId: pendingImport.requestId });
    closeTransferDialog();
  }

  function requestExport() {
    if (transferMode) return;
    if (!models.length) return showToast(T("exportEmpty"), "info");
    openTransferDialog("export");
  }

  function pickImportFile() {
    if (transferBusy) return;
    if (pendingImport) {
      post("importCancel", {requestId:pendingImport.requestId});
      pendingImport = null;
      transferReplace = false;
      renderTransferBody();
    }
    transferBusy = true;
    updateTransferBusy();
    showTransferError("");
    post("importPick", { requestId: nextTransferRequestId("import") });
  }

  function requestImportPick() {
    if (transferMode) return;
    openTransferDialog("import");
    pickImportFile();
  }

  function confirmTransfer() {
    if (transferBusy || $("transferOk").disabled) return;
    if (transferMode === "import" && !pendingImport) return pickImportFile();
    transferBusy = true;
    updateTransferBusy();
    showTransferError("");
    if (transferMode === "export") {
      post("exportModels", {
        includeApiKeys: $("transferIncludeKeys").checked,
        backup: !!pendingImport,
        requestId: nextTransferRequestId("export")
      });
    } else if (pendingImport) {
      transferRequestId = pendingImport.requestId;
      post("importApply", { requestId: transferRequestId, replace: transferReplace, useFileSelection: pendingImport.useFileSelection });
    }
  }

  function importSummaryDetail(message) {
    const parts = [];
    const added = Number(message.added) || 0;
    const updated = Number(message.updated) || 0;
    const removed = Number(message.removed) || 0;
    const skipped = Number(message.skipped) || 0;
    if (added > 0) parts.push(T("importAdded", added));
    if (updated > 0) parts.push(T("importUpdated", updated));
    if (removed > 0) parts.push(T("importRemoved", removed));
    if (skipped > 0) parts.push(T("importSkipped", skipped));
    return parts.join(" · ");
  }

  // ---------------------------------------------------------------------------
  // 宿主消息
  // ---------------------------------------------------------------------------

  function applyState(message) {
    const previous = new Map(models.map(model => [model.id, model]));
    models = Array.isArray(message.models) ? message.models : [];
    selectedModelId = message.selectedModelId || null;
    const next = new Map(models.map(model => [model.id, model]));
    for (const id of new Set([...testStates.keys(), ...activeTests.keys()])) {
      const current = next.get(id);
      if (current && JSON.stringify(previous.get(id)) === JSON.stringify(current)) continue;
      const testId = activeTests.get(id);
      if (testId) post("cancelTest", { id, testId });
      testStates.delete(id);
      activeTests.delete(id);
    }
    if (draft && draft.id) {
      const stillThere = models.find(model => model.id === draft.id);
      if (!stillThere) {
        closeEditorOverlay();
        draft = null;
        dirty = false;
      } else {
        draft.hasApiKey = Boolean(stillThere.hasApiKey);
        draft.apiKeyMask = stillThere.apiKeyMask || "";
        renderFallbackOptions();
      }
    }
    renderModelList();
  }

  function handleHostMessage(message) {
    switch (message.command) {
      case "state": {
        applyState(message);
        break;
      }
      case "discoverResult": {
        if (!discover.requestId || message.requestId !== discover.requestId) break;
        discover.loading = false;
        if (message.ok) {
          discover.models = Array.isArray(message.models) ? message.models : [];
          discover.panelOpen = discover.models.length > 0;
          discover.bodyOpen = true;
          discover.filter = "";
          discover.selected = new Set();
          $("discoveredFilter").value = "";
          if (draft) updateDiscoverButton();
          renderDiscoveredPanel();
          if (discover.models.length === 0) {
            showBanner({ kind: "info", text: T("discoveredEmpty"), dismissible: true });
          } else if (draft) {
            showBanner({ kind: "success", text: T("discoveredCount", discover.models.length), detail: T("discoveredHint"), dismissible: true }, 3500);
          }
        } else {
          if (draft) updateDiscoverButton();
          renderDiscoveredPanel();
          showBanner({ kind: "error", text: T("discoverFailedTitle"), detail: message.error || T("testFailedTitle"), dismissible: true });
        }
        break;
      }
      case "testStarted": {
        if (!models.some(model => model.id === message.id)) break;
        if (message.testId) activeTests.set(message.id, message.testId);
        testStates.delete(message.id);
        renderModelList();
        break;
      }
      case "testResult": {
        if (message.testId !== activeTests.get(message.id)) break;
        activeTests.delete(message.id);
        if (!models.some(model => model.id === message.id)) {
          testStates.delete(message.id);
          renderModelList();
          break;
        }
        if (message.status === "success") {
          testStates.set(message.id, { status: "success", result: message.result });
          showToast(T("testDone"), "success", T("speedSummary", formatSpeed(message.result)));
        } else if (message.status === "cancelled") {
          testStates.delete(message.id);
          showToast(T("testCancelled"), "info");
        } else {
          testStates.set(message.id, { status: "error", error: message.error || T("testFailedTitle") });
          showToast(T("testFailedTitle"), "error", message.error || "");
        }
        renderModelList();
        break;
      }
      case "saveResult": {
        saving = false;
        if (message.ok) {
          const andTest = Boolean(message.andTest);
          const saved = message.model;
          draft = null;
          dirty = false;
          closeEditorOverlay();
          if (andTest && saved) {
            startTest(saved);
          }
          showToast(T("saved"), "success");
        } else {
          if (draft) {
            $("editorSave").disabled = false;
            $("editorSaveAndTest").disabled = false;
            $("editorCancel").disabled = false;
            $("editorCancel").textContent = T("cancel");
          }
          showBanner({ kind: "error", text: T("saveFailed"), detail: message.error || "", dismissible: true });
        }
        break;
      }
      case "saveModelsResult": {
        batchSaving = false;
        if (message.ok) {
          const added = Array.isArray(message.models) ? message.models.length : 0;
          draft = null;
          dirty = false;
          closeEditorOverlay();
          showToast(T("modelsAdded", added), "success");
        } else {
          if (draft) {
            setBatchBusy(false);
          }
          showBanner({ kind: "error", text: T("batchSaveFailed"), detail: message.error || "", dismissible: true });
        }
        break;
      }
      case "actionDone": {
        if (message.action === "deleted" && message.id) {
          testStates.delete(message.id);
          activeTests.delete(message.id);
        }
        const key = {
          deleted: "modelDeleted",
          duplicated: "modelDuplicated",
          defaultChanged: "defaultChanged",
          defaultCleared: "defaultCleared"
        }[message.action];
        if (key) showToast(T(key), "success");
        break;
      }
      case "exportResult": {
        if (transferMode !== "export" || !transferBusy || transferRequestId !== message.requestId) break;
        transferBusy = false;
        if (message.ok) {
          if (pendingImport) openTransferDialog("import");
          else closeTransferDialog();
          showToast(T("exportedModels", message.count || 0), "success", message.path || "");
        } else {
          updateTransferBusy();
          if (!message.cancelled) showTransferError(message.error || T("exportFailed"));
          $("transferOk").focus();
        }
        break;
      }
      case "importPreview": {
        if (transferMode !== "import" || !transferBusy || pendingImport || transferRequestId !== message.requestId) break;
        transferBusy = false;
        if (message.ok && message.preview) {
          pendingImport = { ...message, useFileSelection: false };
          transferReplace = false;
          openTransferDialog("import");
        } else {
          updateTransferBusy();
          if (!message.cancelled) showTransferError(message.error || T("importFailed"));
          $("transferOk").focus();
        }
        break;
      }
      case "importResult": {
        if (transferMode !== "import" || !transferBusy || !pendingImport || message.requestId !== pendingImport.requestId) break;
        transferBusy = false;
        if (message.ok) {
          closeTransferDialog();
          showToast(T("importedModels", message.total), "success", importSummaryDetail(message));
        } else {
          updateTransferBusy();
          showTransferError(message.error || T("importFailed"));
        }
        break;
      }
      case "error": {
        showToast(T("operationFailed"), "error", message.message || "");
        break;
      }
      default:
        break;
    }
  }

  window.addEventListener("message", event => {
    if (!event.data || typeof event.data.command !== "string") return;
    handleHostMessage(event.data);
  });

  applyStaticBits();
  renderModelList();
  bindEvents();
  post("ready");
})();
