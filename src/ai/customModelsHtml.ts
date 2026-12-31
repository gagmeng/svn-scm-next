"use strict";

import { env, l10n } from "vscode";
import { escapeHtml as esc, toScriptJson, webviewScript } from "../webview";
import {
  brandById,
  iconOptions,
  MODEL_PRESETS,
  PROVIDER_BRANDS,
  renderModelIconHtml,
  SYMBOL_ICONS
} from "./customModelPresets";

const uiIcon = (body: string, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const UI_ICONS: Record<string, string> = {
  plus: uiIcon('<path d="M10 4v12M4 10h12"/>'),
  edit: uiIcon('<path d="M13.5 3.5l3 3L7 16H4v-3z"/><path d="M11.5 5.5l3 3"/>'),
  trash: uiIcon(
    '<path d="M4 6h12M8 6V4h4v2M6 6l.7 9.2a1 1 0 001 .8h4.6a1 1 0 001-.8L14 6"/><path d="M8.5 9v4M11.5 9v4"/>'
  ),
  copy: uiIcon(
    '<rect x="7" y="7" width="9" height="9" rx="1.5"/><path d="M13 7V5.5A1.5 1.5 0 0011.5 4h-6A1.5 1.5 0 004 5.5v6A1.5 1.5 0 005.5 13H7"/>'
  ),
  check: uiIcon('<path d="M4 10.5l4 4 8-9"/>'),
  close: uiIcon('<path d="M5 5l10 10M15 5L5 15"/>'),
  chevronDown: uiIcon('<path d="M5 7.5l5 5 5-5"/>'),
  eye: uiIcon(
    '<path d="M1.8 10S5 4.5 10 4.5 18.2 10 18.2 10 15 15.5 10 15.5 1.8 10 1.8 10z"/><circle cx="10" cy="10" r="2.5"/>'
  ),
  eyeOff: uiIcon(
    '<path d="M3 3l14 14M8.2 4.8A8.6 8.6 0 0110 4.5c5 0 8.2 5.5 8.2 5.5a15 15 0 01-2.3 3M12.5 13.4a6 6 0 01-2.5.6C5 14 1.8 10 1.8 10a15.7 15.7 0 013.6-3.6"/><path d="M8.4 8.4a2.3 2.3 0 003.2 3.2"/>'
  ),
  search: uiIcon('<circle cx="9" cy="9" r="5.5"/><path d="M13.5 13.5L17 17"/>'),
  play: uiIcon('<path d="M6 4l10 6-10 6z"/>'),
  star: uiIcon(
    '<path d="M10 2.5l2.3 5 5.4.7-4 3.8 1 5.4L10 14.8 5.3 17.4l1-5.4-4-3.8 5.4-.7z"/>'
  ),
  alert: uiIcon(
    '<path d="M10 3l7.5 13h-15z"/><path d="M10 8v3.5M10 13.8v.1"/>'
  ),
  cpu: uiIcon(
    '<rect x="5" y="5" width="10" height="10" rx="1.6"/><path d="M8 2.5V5M12 2.5V5M8 15v2.5M12 15v2.5M2.5 8H5M2.5 12H5M15 8h2.5M15 12h2.5"/>'
  ),
  link: uiIcon(
    '<path d="M8.5 11.5l3-3"/><path d="M7 13l-1.2 1.2a3 3 0 01-4.2-4.2L4.8 7.6a3 3 0 014.2 0"/><path d="M13 7l1.2-1.2a3 3 0 014.2 4.2l-3.2 3.2a3 3 0 01-4.2 0"/>'
  ),
  upload: uiIcon(
    '<path d="M10 12.5V3.5M6.5 7L10 3.5 13.5 7"/><path d="M4 12.5v2.2a1.3 1.3 0 001.3 1.3h9.4a1.3 1.3 0 001.3-1.3v-2.2"/>'
  ),
  download: uiIcon(
    '<path d="M10 3.5v9M6.5 9l3.5 3.5L13.5 9"/><path d="M4 12.5v2.2a1.3 1.3 0 001.3 1.3h9.4a1.3 1.3 0 001.3-1.3v-2.2"/>'
  )
};

/** 通用符号图标的多语言显示名。 */
function symbolLabel(id: string, fallback: string): string {
  switch (id) {
    case "sparkles":
      return l10n.t("Sparkles");
    case "bolt":
      return l10n.t("Bolt");
    case "cube":
      return l10n.t("Cube");
    case "globe":
      return l10n.t("Globe");
    case "server":
      return l10n.t("Server");
    case "cpu":
      return l10n.t("Chip");
    case "code":
      return l10n.t("Code");
    case "terminal":
      return l10n.t("Terminal");
    case "cloud":
      return l10n.t("Cloud");
    case "star":
      return l10n.t("Star");
    case "shield":
      return l10n.t("Shield");
    case "folder":
      return l10n.t("Folder");
    default:
      return fallback;
  }
}

/** 面板需要的全部本地化文案，由宿主通过 l10n.t 生成后注入。 */
export function buildPanelTexts(): Record<string, string> {
  return {
    appSubtitle: l10n.t(
      "Configure custom model services such as Zhipu GLM, Kimi (Moonshot), DeepSeek, Volcengine Ark and MiniMax, and use them for commit messages, changelogs and conflict explanations."
    ),
    pageFooterHint: l10n.t(
      "The current model is used by all AI features. Use “Select AI Model” to switch between custom models and built-in language models."
    ),
    addModel: l10n.t("Add Model"),
    addModelHint: l10n.t("Configure a new custom model"),
    importModels: l10n.t("Import"),
    importModelsHint: l10n.t("Import custom models from a JSON file"),
    exportModels: l10n.t("Export"),
    exportModelsHint: l10n.t("Export custom models to a JSON file"),
    exportTitle: l10n.t("Export AI Configuration"),
    exportBody: l10n.t(
      "Export {0} custom model(s) to a JSON file. The current model selection is included when it is part of the export."
    ),
    exportIncludeKeys: l10n.t("Include API keys (plain text)"),
    exportKeysWarning: l10n.t(
      "API keys are written to the file in plain text. Keep the file private and do not commit it to a repository."
    ),
    exportKeysOmitted: l10n.t(
      "API keys are not exported. Keys can only be reused for the same ID and service origin."
    ),
    exportOk: l10n.t("Export"),
    exportedModels: l10n.t("Exported {0} model(s)."),
    exportFailed: l10n.t("Could not export the AI configuration."),
    exportEmpty: l10n.t("No custom models to export."),
    importTitle: l10n.t("Import AI Configuration"),
    importSummary: l10n.t("{0} of {1} models are valid."),
    importKeysIncluded: l10n.t(
      "The file includes API keys; they will be stored in your user settings."
    ),
    importKeysMissing: l10n.t(
      "The file has no API keys. Saved keys are kept only for the same ID, protocol, host and port."
    ),
    exportReview: l10n.t(
      "Check custom fields before sharing. Recognized credentials in URLs, headers and extra parameters are omitted."
    ),
    importBackup: l10n.t("Back up user models…"),
    importBack: l10n.t("Back to preview"),
    importFileDefault: l10n.t("Use the default model from this file ({0})"),
    importGlobal: l10n.t("User default after import"),
    importWorkspace: l10n.t("Workspace default after import"),
    importScopeWarning: l10n.t(
      "This workspace overrides the model list. Import changes user settings only. The workspace list and its selection will stay unchanged."
    ),
    importConfirmRemoval: l10n.t(
      "I understand that {0} user model(s) and their saved keys will be removed."
    ),
    importColumnModel: l10n.t("Model and server"),
    importColumnAction: l10n.t("Change"),
    importColumnKey: l10n.t("API key"),
    importNew: l10n.t("Add"),
    importUpdate: l10n.t("Update"),
    importRemove: l10n.t("Remove"),
    importKeyProvided: l10n.t("From file"),
    importKeyKept: l10n.t("Keep saved key"),
    importKeyCleared: l10n.t("Clear old key"),
    importKeyMissing: l10n.t("No key"),
    importKeyRemoved: l10n.t("Remove with model"),
    importChanged: l10n.t("Address changed"),
    importMore: l10n.t("Show more models"),
    importInvalidLimit: l10n.t("Showing the first {0} skipped items."),
    importInvalidHeading: l10n.t("Skipped items ({0})"),
    importInvalidItem: l10n.t("Item {0} ({1}): {2}"),
    importInvalidItemNoLabel: l10n.t("Item {0}: {1}"),
    importModeLabel: l10n.t("Import Mode"),
    importModeMerge: l10n.t("Merge"),
    importModeMergeHint: l10n.t(
      "Update models with the same ID and add new ones. Other existing models stay."
    ),
    importModeReplace: l10n.t("Replace All"),
    importModeReplaceHint: l10n.t(
      "Keep only valid models from this file. All other user models will be removed."
    ),
    importOk: l10n.t("Import"),
    importChooseFile: l10n.t("Choose File…"),
    importNoFilePrompt: l10n.t(
      "Choose a JSON file exported from this panel. Nothing is changed until you confirm."
    ),
    importedModels: l10n.t("Imported {0} model(s)."),
    importAdded: l10n.t("{0} added"),
    importUpdated: l10n.t("{0} updated"),
    importRemoved: l10n.t("{0} removed"),
    importSkipped: l10n.t("{0} skipped"),
    importFailed: l10n.t("Could not import the AI configuration."),
    clearDefault: l10n.t("Use Auto Select"),
    clearDefaultHint: l10n.t(
      "Clear the custom model preference so VS Code picks a built-in language model."
    ),
    defaultBadge: l10n.t("Current"),
    cancel: l10n.t("Cancel"),
    close: l10n.t("Close"),
    working: l10n.t("Working…"),
    save: l10n.t("Save"),
    saveHint: l10n.t("Save changes (Ctrl+Enter)"),
    saveAndTest: l10n.t("Save and Test"),
    filterPlaceholder: l10n.t("Search models by name, model ID or address"),
    ariaModelsList: l10n.t("Custom models"),
    modelsCount: l10n.t("{0} of {1} models"),
    noModelsMatch: l10n.t("No models match your search."),
    emptyTitle: l10n.t("No custom models yet"),
    emptyBody: l10n.t(
      "Add a model service such as Zhipu GLM, Kimi (Moonshot), DeepSeek, Volcengine Ark or MiniMax, or connect any OpenAI-compatible or Anthropic-compatible endpoint."
    ),
    addFirstModel: l10n.t("Add your first model"),

    editDialogTitle: l10n.t("Edit Model"),
    addDialogTitle: l10n.t("Add Model"),
    presetsLabel: l10n.t("Service Presets"),
    presetsHint: l10n.t(
      "Pick a provider to fill the endpoint, models and protocol for the current model type."
    ),
    modelType: l10n.t("Model Type"),
    typeOpenAI: l10n.t("OpenAI"),
    typeAnthropic: l10n.t("Anthropic"),
    typeOpenAIHint: l10n.t(
      "OpenAI-compatible service; requests use the protocol selected below."
    ),
    typeAnthropicHint: l10n.t(
      "Anthropic Messages API; requests are sent to /v1/messages."
    ),
    requestProtocol: l10n.t("Request Protocol"),
    protocolResponses: l10n.t("Responses"),
    protocolChat: l10n.t("Chat Completions"),
    protocolHint: l10n.t(
      "Determines the request body and response format; it does not change the server address."
    ),
    serverAddress: l10n.t("Server Address"),
    fullRequestUrl: l10n.t("Full Request URL"),
    urlHint: l10n.t(
      "The standard endpoint for the selected protocol is appended automatically."
    ),
    fullUrlHint: l10n.t(
      "The address is used exactly as entered; no path is appended or changed."
    ),
    useFullUrl: l10n.t("Use full request URL"),
    resolvedUrl: l10n.t("Requests will be sent to:"),
    apiKey: l10n.t("API Key"),
    apiKeyPlaceholder: l10n.t("Enter API key"),
    apiKeyHint: l10n.t(
      "Used to authenticate with the model service. Stored in your VS Code settings and never written to logs."
    ),
    apiKeyStoredMask: l10n.t(
      "A key is stored in settings. Leave blank to keep it, or type to replace it."
    ),
    apiKeyWillClear: l10n.t("The stored key will be removed when you save."),
    apiKeyClear: l10n.t("Clear Key"),
    apiKeyUndoClear: l10n.t("Keep Key"),
    showKey: l10n.t("Show API key"),
    hideKey: l10n.t("Hide API key"),
    modelName: l10n.t("Model Name"),
    modelNameHint: l10n.t(
      "The model identifier sent to the service. Click Fetch Models to pick from the provider's list."
    ),
    fetchModels: l10n.t("Fetch Models"),
    fetchingModels: l10n.t("Fetching…"),
    discoveredCount: l10n.t("{0} models returned"),
    discoveredEmpty: l10n.t("The service returned no models."),
    discoveredHint: l10n.t(
      "Click a model to fill the model name, or check several and click Add Selected to create them at once."
    ),
    selectedCount: l10n.t("{0} selected"),
    clearSelection: l10n.t("Clear selection"),
    addSelected: l10n.t("Add Selected ({0})"),
    addSelectedHint: l10n.t(
      "Create a separate model for every selected model ID using the current form settings."
    ),
    selectModelLabel: l10n.t("Select {0}"),
    useModelLabel: l10n.t("Use {0} as the model name"),
    selectAtLeastOneModel: l10n.t("Select at least one model."),
    modelsAdded: l10n.t("{0} models added."),
    batchSaveFailed: l10n.t("Could not add the selected models."),
    filterModels: l10n.t("Filter models…"),
    hideList: l10n.t("Hide model list"),
    showList: l10n.t("Show model list"),
    displayName: l10n.t("Display Name"),
    displayNameHint: l10n.t(
      "Shown in the interface only; falls back to the model name when empty."
    ),
    iconLabel: l10n.t("Icon"),
    iconAuto: l10n.t("Auto detect from provider"),
    iconBrands: l10n.t("Provider brands"),
    iconSymbols: l10n.t("Generic symbols"),
    iconHint: l10n.t(
      "Vector icons only. Auto detect picks a brand icon from the server address."
    ),
    iconSearch: l10n.t("Search icons"),
    failover: l10n.t("On failure, try next"),
    failoverNone: l10n.t("Do not switch"),
    failoverHint: l10n.t(
      "If this model fails before returning any text, the next model is tried automatically (up to 4 hops)."
    ),
    contextTokens: l10n.t("Context Window Tokens"),
    maxOutputTokens: l10n.t("Max Output Tokens"),
    contextTokenLabel: l10n.t("Context window tokens"),
    maxOutputTokenLabel: l10n.t("Max output tokens"),
    reasoningEffort: l10n.t("Reasoning Effort"),
    thinkingEffort: l10n.t("Thinking Effort"),
    effortUnset: l10n.t("Not set"),
    effortLow: l10n.t("Low"),
    effortMedium: l10n.t("Medium"),
    effortHigh: l10n.t("High"),
    effortXHigh: l10n.t("Extra High"),
    effortMax: l10n.t("Max"),
    effortHintOpenAI: l10n.t(
      "Sent as reasoning_effort for OpenAI-compatible reasoning models."
    ),
    effortHintAnthropic: l10n.t(
      "Enables adaptive thinking with the selected effort for Anthropic models."
    ),
    effortBadge: l10n.t("Effort"),
    notes: l10n.t("Note"),
    notesHint: l10n.t("A short tag shown on the model card. Optional."),
    tooltipWarning: l10n.t(
      "Notes longer than 5 characters may wrap on the model card."
    ),
    customHeaders: l10n.t("Custom Headers"),
    customHeadersHint: l10n.t(
      "JSON object of extra request headers. Authentication headers such as Authorization and x-api-key are managed from the API Key field."
    ),
    customHeadersPlaceholder: l10n.t('{"anthropic-beta": "value"}'),
    customHeadersInvalid: l10n.t(
      "Custom headers must be a JSON object whose values are all strings."
    ),
    extraParams: l10n.t("Extra Request Parameters"),
    extraParamsHint: l10n.t(
      "JSON object merged into the request body for provider-specific options such as temperature."
    ),
    extraParamsPlaceholder: l10n.t('{"temperature": 0.2}'),
    extraParamsInvalid: l10n.t("Extra parameters must be a JSON object."),
    advancedOptions: l10n.t("Advanced options"),

    fieldRequired: l10n.t("This field is required."),
    invalidUrlError: l10n.t("Enter a valid http(s) address."),
    invalidProtocol: l10n.t("Only http and https addresses are supported."),
    invalidFragment: l10n.t("The address must not contain a # fragment."),
    positiveInteger: l10n.t("{0} must be a positive integer."),
    baseUrlMissing: l10n.t(
      "Enter the server address or full request URL before fetching models."
    ),
    apiKeyMissingModels: l10n.t("Enter the API key before fetching models."),

    currentModelLabel: l10n.t("{0} is the current model"),
    setDefault: l10n.t("Set as Current"),
    setDefaultLabel: l10n.t("Use {0} as current model"),
    requestsLabel: l10n.t("Request endpoint"),
    typeBadgeOpenAI: l10n.t("OpenAI"),
    typeBadgeAnthropic: l10n.t("Anthropic"),
    protocolBadgeChat: l10n.t("Chat Completions"),
    protocolBadgeResponses: l10n.t("Responses"),
    protocolBadgeMessages: l10n.t("Messages"),
    fullUrlBadge: l10n.t("Full URL"),
    customHeadersBadge: l10n.t("Custom headers"),
    extraParamsBadge: l10n.t("Extra parameters"),
    noKeyWarning: l10n.t("No API key"),
    fallbackTag: l10n.t("Fallback → {0}"),
    fallbackTo: l10n.t("Falls back to {0}"),
    testModelLabel: l10n.t("Test {0}"),
    cancelTest: l10n.t("Cancel Test"),
    editModelLabel: l10n.t("Edit {0}"),
    duplicateModelLabel: l10n.t("Duplicate {0}"),
    deleteModelLabel: l10n.t("Delete {0}"),
    testRunning: l10n.t("Testing connectivity…"),
    testDone: l10n.t("Connectivity test passed."),
    testFailedTitle: l10n.t("Connectivity test failed"),
    testCancelled: l10n.t("Connectivity test cancelled."),
    speedSummary: l10n.t("Speed: {0} tokens/s"),
    testDetail: l10n.t(
      "Speed {0} tokens/s · First token {1} ms · Total {2} ms · Output {3} tokens{4} · Response: {5}"
    ),
    estimatedSuffix: l10n.t(" (estimated)"),
    noOutput: l10n.t("No output returned"),
    discoverFailedTitle: l10n.t("Could not fetch models"),

    confirmDeleteTitle: l10n.t("Delete this model?"),
    confirmDeleteBody: l10n.t(
      "Delete “{0}”? Its stored API key and settings will be removed from your VS Code settings."
    ),
    confirmDeleteYes: l10n.t("Delete Model"),
    discardTitle: l10n.t("Discard unsaved changes?"),
    discardBody: l10n.t("Your edits to this model have not been saved yet."),
    discardConfirm: l10n.t("Discard Changes"),
    keepEditing: l10n.t("Keep Editing"),
    saved: l10n.t("Model saved."),
    saveFailed: l10n.t("Could not save the model."),
    operationFailed: l10n.t("Operation failed."),
    modelDeleted: l10n.t("Model deleted."),
    modelDuplicated: l10n.t("Model duplicated."),
    defaultChanged: l10n.t("Current model updated."),
    defaultCleared: l10n.t("Custom model preference cleared."),
    staleSelection: l10n.t(
      "The selected custom model no longer exists. Pick another model or use Auto Select."
    )
  };
}

export function renderAiSettingsHtml(options: {
  nonce: string;
  cspSource: string;
  styleUri: string;
}): string {
  const { nonce, cspSource, styleUri } = options;
  const title = esc(l10n.t("AI Models"));
  const autoIconSvg = renderModelIconHtml("", "https://example.com", 18);
  const iconList = iconOptions().map(option => {
    let label = option.label;
    if (option.group === "auto") {
      label = l10n.t("Auto detect from provider");
    } else if (option.group === "symbol") {
      label = symbolLabel(option.id.slice("symbol:".length), option.label);
    } else {
      const brand = brandById(option.id.slice("brand:".length));
      if (brand) label = brand.label;
    }
    return {
      id: option.id,
      label,
      group: option.group,
      svg:
        option.group === "auto"
          ? autoIconSvg
          : renderModelIconHtml(option.id, "", 18)
    };
  });
  const presetData = MODEL_PRESETS.map(preset => ({
    key: preset.key,
    name: preset.name,
    brandId: preset.brandId,
    keyHint: preset.keyHint,
    iconSvg: renderModelIconHtml(`brand:${preset.brandId}`, "", 16),
    endpoints: preset.endpoints,
    models: preset.models
  }));
  const brandLabels = Object.fromEntries(
    PROVIDER_BRANDS.map(brand => [brand.id, brand.label])
  );
  const brandDomains = PROVIDER_BRANDS.map(brand => ({
    id: brand.id,
    domains: [...brand.domains]
  }));
  const symbolLabels = Object.fromEntries(
    SYMBOL_ICONS.map(sym => [sym.id, symbolLabel(sym.id, sym.label)])
  );
  const strings = buildPanelTexts();
  return `<!DOCTYPE html>
<html lang="${esc(env.language || "en")}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; form-action 'none';">
  <title>${title}</title>
  <link rel="stylesheet" href="${esc(styleUri)}">
</head>
<body>
  <div id="app">
    <main class="page">
      <header class="page-header">
        <div class="title-block">
          <span class="brand-mark" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 20 20"><rect x="1.5" y="1.5" width="17" height="17" rx="5" fill="var(--vscode-button-background)"/><path d="M6 10.3l2.5 2.6L14 6.7" fill="none" stroke="var(--vscode-button-foreground)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
          <div class="title-copy">
            <h1>${title}</h1>
            <p class="subtitle" id="appSubtitle"></p>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" id="clearDefault" class="secondary small" hidden></button>
          <button type="button" id="importModels" class="secondary small"></button>
          <button type="button" id="exportModels" class="secondary small" disabled></button>
          <button type="button" id="addModel" class="primary"></button>
        </div>
      </header>
      <section class="toolbar">
        <div class="search-field">
          ${UI_ICONS.search}
          <input id="modelFilter" type="search" autocomplete="off" spellcheck="false">
        </div>
        <span id="modelCount" class="status count-label" role="status"></span>
      </section>
      <p id="staleNotice" class="stale-notice" role="status" hidden></p>
      <div id="noticeArea" class="notice-area" aria-live="polite"></div>
      <section id="modelList" class="model-list" role="list"></section>
      <section id="emptyState" class="empty-state" hidden></section>
      <footer class="page-footer"><span id="builtinHint" class="status"></span></footer>
    </main>

    <div id="editorOverlay" class="overlay" hidden>
      <div id="editorDialog" class="dialog editor-dialog" role="dialog" aria-modal="true" aria-labelledby="editorTitle" tabindex="-1">
        <header class="dialog-header">
          <div class="dialog-title-group">
            <span id="editorIcon" class="dialog-icon"></span>
            <div class="dialog-title-copy">
              <h2 id="editorTitle"></h2>
              <span id="editorSubmitLabel" class="dialog-kicker"></span>
            </div>
          </div>
          <button type="button" id="editorClose" class="quiet icon-button"></button>
        </header>
        <div id="editorBanner" class="dialog-banner" role="status" hidden></div>
        <form id="editorForm" novalidate>
          <div class="dialog-body">
            <section class="preset-section" aria-labelledby="presetsLabel">
              <div class="preset-heading">
                <span id="presetsLabel" class="section-label"></span>
                <span id="presetsHint" class="status"></span>
              </div>
              <div id="presetChips" class="preset-chips" role="group" aria-labelledby="presetsLabel"></div>
            </section>

            <div class="form-grid">
              <div class="field" data-field="type">
                <span class="field-label" id="modelTypeLabel"></span>
                <div class="segmented" role="radiogroup" aria-labelledby="modelTypeLabel" id="fieldType">
                  <button type="button" role="radio" data-type="openai" id="typeOpenAI" class="segment"></button>
                  <button type="button" role="radio" data-type="anthropic" id="typeAnthropic" class="segment"></button>
                </div>
                <p class="field-hint" id="typeHint"></p>
              </div>

              <div class="field" id="protocolField" data-field="protocol">
                <span class="field-label" id="protocolLabel"></span>
                <div class="segmented" role="radiogroup" aria-labelledby="protocolLabel" id="fieldProtocol">
                  <button type="button" role="radio" data-endpoint="/v1/responses" id="protocolResponses" class="segment"></button>
                  <button type="button" role="radio" data-endpoint="/v1/chat/completions" id="protocolChat" class="segment"></button>
                </div>
                <p class="field-hint" id="protocolHint"></p>
              </div>

              <div class="field full-width" data-field="baseUrl">
                <label for="fieldBaseUrl" class="field-label" id="baseUrlLabel"></label>
                <div class="url-row">
                  <div class="input-wrap">
                    <span class="input-icon">${UI_ICONS.link}</span>
                    <input id="fieldBaseUrl" type="url" autocomplete="off" spellcheck="false">
                  </div>
                  <label class="checkbox-inline">
                    <input id="fieldUseFullUrl" type="checkbox">
                    <span class="checkbox-box" aria-hidden="true">${UI_ICONS.check}</span>
                    <span id="useFullUrlLabel"></span>
                  </label>
                </div>
                <p class="field-hint" id="baseUrlHint"></p>
                <p class="resolved-url" id="resolvedUrl" aria-live="polite" hidden></p>
                <p class="field-error" data-error-for="baseUrl" role="alert" hidden></p>
              </div>

              <div class="field full-width" data-field="apiKey">
                <label for="fieldApiKey" class="field-label" id="apiKeyLabel"></label>
                <div class="secret-row">
                  <div class="secret-field">
                    <input id="fieldApiKey" type="password" autocomplete="off" spellcheck="false">
                    <button type="button" id="toggleKey" class="quiet icon-button"></button>
                  </div>
                  <button type="button" id="clearApiKey" class="secondary small" hidden></button>
                </div>
                <p class="field-hint" id="apiKeyHint"></p>
                <p class="field-error" data-error-for="apiKey" role="alert" hidden></p>
              </div>

              <div class="field full-width" data-field="modelId">
                <label for="fieldModelId" class="field-label" id="modelNameLabel"></label>
                <div class="discover-row">
                  <input id="fieldModelId" type="text" autocomplete="off" spellcheck="false">
                  <button type="button" id="discoverModels" class="secondary"></button>
                </div>
                <p class="field-hint" id="modelNameHint"></p>
                <div id="discoveredPanel" class="discovered-panel" hidden>
                  <div class="discovered-header">
                    <button type="button" id="discoveredToggle" class="quiet icon-button" aria-expanded="true"></button>
                    <span id="discoveredSummary" class="discovered-summary" role="status"></span>
                  </div>
                  <div id="discoveredBody" class="discovered-body">
                    <div class="discovered-tools">
                      ${UI_ICONS.search}
                      <input id="discoveredFilter" type="search" autocomplete="off" spellcheck="false">
                    </div>
                    <div id="discoveredList" class="discovered-list" role="list"></div>
                    <p id="discoveredEmpty" class="status" role="status" hidden></p>
                    <div id="discoveredActions" class="discovered-actions" hidden>
                      <span id="discoveredSelection" class="status discovered-selection" role="status"></span>
                      <span class="footer-spacer"></span>
                      <button type="button" id="discoveredClear" class="quiet small" hidden></button>
                      <button type="button" id="addSelectedModels" class="primary small"></button>
                    </div>
                  </div>
                </div>
                <p class="field-error" data-error-for="modelId" role="alert" hidden></p>
              </div>

              <div class="field" data-field="displayName">
                <label for="fieldDisplayName" class="field-label" id="displayNameLabel"></label>
                <input id="fieldDisplayName" type="text" autocomplete="off" spellcheck="false">
                <p class="field-hint" id="displayNameHint"></p>
                <p class="field-error" data-error-for="displayName" role="alert" hidden></p>
              </div>

              <div class="field" data-field="icon">
                <span class="field-label" id="iconLabel"></span>
                <div class="icon-picker">
                  <button type="button" id="iconPickerButton" class="icon-picker-button" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="iconLabel iconCurrentLabel">
                    <span id="iconCurrent" class="icon-current"></span>
                    <span id="iconCurrentLabel" class="icon-current-label ellipsis"></span>
                    ${UI_ICONS.chevronDown}
                  </button>
                  <div id="iconPickerPopover" class="icon-popover" hidden>
                    <div class="icon-search">${UI_ICONS.search}<input id="iconSearch" type="search" autocomplete="off" spellcheck="false"></div>
                    <div id="iconPickerList" class="icon-list" role="listbox" aria-labelledby="iconLabel"></div>
                  </div>
                </div>
                <p class="field-hint" id="iconHint"></p>
              </div>

              <div class="field full-width" data-field="fallback">
                <label for="fieldFallback" class="field-label" id="failoverLabel"></label>
                <select id="fieldFallback"></select>
                <p class="field-hint" id="failoverHint"></p>
              </div>

              <div class="field" data-field="contextWindowTokens">
                <label for="fieldContext" class="field-label" id="contextTokensLabel"></label>
                <input id="fieldContext" type="text" inputmode="numeric" autocomplete="off">
                <p class="field-error" data-error-for="contextWindowTokens" role="alert" hidden></p>
              </div>

              <div class="field" data-field="maxOutputTokens">
                <label for="fieldMaxOutput" class="field-label" id="maxOutputTokensLabel"></label>
                <input id="fieldMaxOutput" type="text" inputmode="numeric" autocomplete="off">
                <p class="field-error" data-error-for="maxOutputTokens" role="alert" hidden></p>
              </div>

              <div class="field" data-field="reasoningEffort">
                <label for="fieldEffort" class="field-label" id="effortLabel"></label>
                <select id="fieldEffort"></select>
                <p class="field-hint" id="effortHint"></p>
              </div>

              <div class="field" data-field="tooltip">
                <label for="fieldTooltip" class="field-label" id="notesLabel"></label>
                <input id="fieldTooltip" type="text" autocomplete="off" maxlength="24">
                <p class="field-hint" id="notesHint"></p>
                <p id="tooltipWarning" class="field-warning" role="status" hidden></p>
              </div>

              <details class="advanced full-width" id="advancedSection">
                <summary><span id="advancedSummary"></span></summary>
                <div class="advanced-body">
                  <div class="json-option">
                    <label class="toggle-row"><input type="checkbox" id="toggleCustomHeaders"><span class="switch" aria-hidden="true"></span><span id="toggleCustomHeadersLabel"></span></label>
                    <textarea id="fieldCustomHeaders" rows="4" spellcheck="false" autocomplete="off"></textarea>
                    <p class="field-hint" id="customHeadersHint"></p>
                    <p class="field-error" data-error-for="customHeaders" role="alert" hidden></p>
                  </div>
                  <div class="json-option">
                    <label class="toggle-row"><input type="checkbox" id="toggleExtraParams"><span class="switch" aria-hidden="true"></span><span id="toggleExtraParamsLabel"></span></label>
                    <textarea id="fieldExtraParams" rows="3" spellcheck="false" autocomplete="off"></textarea>
                    <p class="field-hint" id="extraParamsHint"></p>
                    <p class="field-error" data-error-for="extraParams" role="alert" hidden></p>
                  </div>
                </div>
              </details>
            </div>
          </div>
          <footer class="dialog-footer">
            <button type="button" id="editorCancel" class="secondary"></button>
            <span class="footer-spacer"></span>
            <button type="button" id="editorSaveAndTest" class="secondary"></button>
            <button type="submit" id="editorSave" class="primary"></button>
          </footer>
        </form>
      </div>
    </div>

    <div id="confirmOverlay" class="overlay" hidden>
      <div id="confirmDialog" class="dialog confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirmTitle" aria-describedby="confirmBody" tabindex="-1">
        <header class="dialog-header">
          <div class="dialog-title-group">
            <span id="confirmIcon" class="dialog-icon warn"></span>
            <h2 id="confirmTitle"></h2>
          </div>
        </header>
        <div class="dialog-body"><p id="confirmBody"></p></div>
        <footer class="dialog-footer">
          <span class="footer-spacer"></span>
          <button type="button" id="confirmCancel" class="secondary"></button>
          <button type="button" id="confirmOk" class="primary"></button>
        </footer>
      </div>
    </div>

    <div id="transferOverlay" class="overlay" hidden>
      <div id="transferDialog" class="dialog transfer-dialog" role="dialog" aria-modal="true" aria-labelledby="transferTitle" tabindex="-1">
        <header class="dialog-header">
          <div class="dialog-title-group">
            <span id="transferIcon" class="dialog-icon"></span>
            <h2 id="transferTitle"></h2>
          </div>
          <button type="button" id="transferClose" class="quiet icon-button"></button>
        </header>
        <div id="transferBody" class="dialog-body"></div>
        <footer class="dialog-footer">
          <span class="footer-spacer"></span>
          <button type="button" id="transferCancel" class="secondary"></button>
          <button type="button" id="transferOk" class="primary"></button>
        </footer>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const panelTexts = ${toScriptJson(strings)};
    const panelPresets = ${toScriptJson(presetData)};
    const panelIconOptions = ${toScriptJson(iconList)};
    const panelBrandLabels = ${toScriptJson(brandLabels)};
    const panelBrandDomains = ${toScriptJson(brandDomains)};
    const panelSymbolLabels = ${toScriptJson(symbolLabels)};
    const panelUiIcons = ${toScriptJson(UI_ICONS)};
    ${webviewScript("ai-settings")}
  </script>
</body>
</html>`;
}
