"use strict";

import * as crypto from "crypto";
import { Disposable, l10n, ViewColumn, WebviewPanel, window } from "vscode";
import { Command } from "./command";
import {
  CustomModel,
  CustomModelInput,
  isValidModelType,
  maskApiKey,
  parseCustomHeaders,
  redactSecrets,
  stripSensitiveHeaders,
  OpenAIEndpoint
} from "../ai/customModels";
import {
  CustomModelCancelledError,
  discoverModels as fetchProviderModels,
  ModelConnectivityResult,
  testModelConnection
} from "../ai/customModelClient";
import {
  customModelStore,
  ImportSettingsSnapshot
} from "../ai/customModelStore";
import { renderAiSettingsHtml } from "../ai/customModelsHtml";
import { stylesheet } from "../webview";
import { ParsedAiConfig } from "../ai/customModelTransfer";
import {
  applyAiConfigurationImport,
  exportAiConfiguration,
  pickAiConfigurationImport
} from "./aiConfigTransfer";

interface ActiveTest {
  testId: string;
  controller: AbortController;
}

interface PendingImport {
  requestId: string;
  parsed: ParsedAiConfig;
  snapshot: ImportSettingsSnapshot;
  applying?: boolean;
}

/**
 * 自定义模型的宿主侧脱敏视图：绝不向 Webview 发送明文 API Key，
 * 仅告知是否已保存 Key 与掩码摘要。
 */
export function sanitizeModelForWebview(
  model: CustomModel
): Record<string, unknown> {
  const { apiKey, customHeaders, ...rest } = model;
  return {
    ...rest,
    customHeaders: stripSensitiveHeaders(customHeaders || {}),
    hasApiKey: Boolean(apiKey && apiKey.trim()),
    apiKeyMask: maskApiKey(apiKey)
  };
}

function postToPanel(
  panel: WebviewPanel | undefined,
  message: Record<string, unknown>
): void {
  if (!panel) return;
  void Promise.resolve(panel.webview.postMessage(message)).catch(() => {
    // 面板可能已关闭，忽略投递失败。
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || l10n.t("Operation failed.");
  }
  return String(error ?? l10n.t("Operation failed."));
}

function redactAgainstKeys(
  text: string,
  keys: Array<string | undefined>
): string {
  const secrets = keys.filter(
    (key): key is string => typeof key === "string" && key.length >= 4
  );
  return secrets.length > 0 ? redactSecrets(text, secrets) : text;
}

export class ConfigureAIModels extends Command {
  private panel: WebviewPanel | undefined;
  private storeSubscription: Disposable | undefined;
  private readonly tests = new Map<string, ActiveTest>();
  private readonly discoveries = new Map<string, AbortController>();
  private pendingImport: PendingImport | undefined;
  private importPickSeq = 0;

  constructor() {
    super("svn.configureAIModels");
  }

  public async execute(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(ViewColumn.Active);
      this.sendState();
      return;
    }

    const current = window.createWebviewPanel(
      "svnAiModels",
      l10n.t("AI Models"),
      ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel = current;
    this.storeSubscription = customModelStore.onDidChange(() => {
      if (this.panel === current) {
        this.sendState();
      }
    });
    current.onDidDispose(() => {
      if (this.panel === current) {
        this.panel = undefined;
      }
      this.disposeListeners();
    });
    current.webview.onDidReceiveMessage(event => {
      if (
        this.panel !== current ||
        !event ||
        typeof event.command !== "string"
      ) {
        return;
      }
      void this.handleMessage(event).catch(error => {
        postToPanel(this.panel === current ? current : undefined, {
          command: "error",
          message: errorMessage(error)
        });
      });
    });
    current.webview.html = renderAiSettingsHtml({
      nonce: crypto.randomBytes(16).toString("hex"),
      cspSource: current.webview.cspSource,
      styleUri: stylesheet(current.webview, "ai-settings")
    });
  }

  public dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.disposeListeners();
    super.dispose();
  }

  private disposeListeners(): void {
    this.storeSubscription?.dispose();
    this.storeSubscription = undefined;
    for (const test of this.tests.values()) {
      test.controller.abort();
    }
    this.tests.clear();
    for (const controller of this.discoveries.values()) {
      controller.abort();
    }
    this.discoveries.clear();
    this.pendingImport = undefined;
    this.importPickSeq += 1;
  }

  private sendState(): void {
    postToPanel(this.panel, {
      command: "state",
      models: customModelStore.list().map(sanitizeModelForWebview),
      selectedModelId: customModelStore.selectedModelId() ?? null
    });
  }

  private async handleMessage(event: Record<string, unknown>): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    switch (event.command) {
      case "ready":
        this.sendState();
        return;
      case "saveModel":
        await this.handleSave(panel, event);
        return;
      case "saveModels":
        await this.handleSaveMany(panel, event);
        return;
      case "testModel":
        this.handleTest(panel, event);
        return;
      case "cancelTest":
        this.cancelTest(event);
        return;
      case "discoverModels":
        await this.handleDiscover(panel, event);
        return;
      case "deleteModel":
        await this.handleDelete(panel, event);
        return;
      case "duplicateModel":
        await this.handleDuplicate(panel, event);
        return;
      case "setDefault":
        await this.handleSetDefault(panel, event);
        return;
      case "clearDefault":
        await this.handleClearDefault(panel);
        return;
      case "exportModels":
        await this.handleExport(panel, event);
        return;
      case "importPick":
        await this.handleImportPick(panel, event);
        return;
      case "importApply":
        await this.handleImportApply(panel, event);
        return;
      case "importCancel":
        if (
          !event.requestId ||
          this.pendingImport?.requestId === event.requestId
        ) {
          this.importPickSeq++;
          this.pendingImport = undefined;
        }
        return;
      default:
        return;
    }
  }

  private async handleExport(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const requestId =
      typeof event.requestId === "string" ? event.requestId : "";
    const includeApiKeys = event.includeApiKeys === true;
    const result = await exportAiConfiguration(
      includeApiKeys,
      event.backup === true
    );
    if (panel === this.panel) postToPanel(panel, { ...result, requestId });
  }

  private async handleImportPick(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const requestId =
      typeof event.requestId === "string" ? event.requestId : "";
    const seq = ++this.importPickSeq;
    this.pendingImport = undefined;
    const { reply, parsed, snapshot } = await pickAiConfigurationImport();
    // 原生对话框打开期间面板可能已关闭或发起了新的选择：此时放弃旧结果。
    if (this.panel !== panel || this.importPickSeq !== seq) {
      return;
    }
    if (parsed && snapshot)
      this.pendingImport = { requestId, parsed, snapshot };
    postToPanel(panel, { ...reply, requestId });
  }

  private async handleImportApply(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const requestId =
      typeof event.requestId === "string" ? event.requestId : "";
    const replace = event.replace === true;
    const pending =
      this.pendingImport?.requestId === requestId
        ? this.pendingImport
        : undefined;
    if (pending?.applying) return;
    if (pending) pending.applying = true;
    const { reply, applied } = await applyAiConfigurationImport(
      pending?.parsed,
      replace,
      pending?.snapshot,
      event.useFileSelection === true
    );
    if (this.panel !== panel) return;
    if (pending) pending.applying = false;
    if (applied && pending) {
      if (this.pendingImport === pending) this.pendingImport = undefined;
      if (pending.snapshot.workspaceModels === undefined) {
        // 同 ID 的新地址或密钥不能沿用旧连接的测试结果。
        const changed = new Set(pending.parsed.models.map(entry => entry.id));
        for (const [id, test] of this.tests) {
          if (replace || changed.has(id)) {
            this.tests.delete(id);
            test.controller.abort();
          }
        }
      }
      this.sendState();
    }
    postToPanel(panel, { ...reply, requestId });
  }

  private async handleSave(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const andTest = event.andTest === true;
    const id =
      typeof event.id === "string" && event.id.trim()
        ? event.id.trim()
        : undefined;
    const existing = id ? customModelStore.get(id) : undefined;
    const raw =
      event.model && typeof event.model === "object"
        ? (event.model as Record<string, unknown>)
        : {};
    const incomingKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    const clearApiKey = raw.clearApiKey === true;
    const apiKey = clearApiKey ? "" : incomingKey || existing?.apiKey || "";
    const { clearApiKey: _ignored, ...rest } = raw;
    void _ignored;
    try {
      const saved = await customModelStore.save({ ...rest, apiKey }, id);
      postToPanel(panel, {
        command: "saveResult",
        ok: true,
        model: sanitizeModelForWebview(saved.model),
        andTest
      });
      this.sendState();
    } catch (error) {
      postToPanel(panel, {
        command: "saveResult",
        ok: false,
        error: redactAgainstKeys(errorMessage(error), [
          incomingKey,
          existing?.apiKey
        ])
      });
    }
  }

  private async handleSaveMany(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const raw =
      event.model && typeof event.model === "object"
        ? (event.model as Record<string, unknown>)
        : {};
    const incomingKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    const { clearApiKey: _ignored, ...rest } = raw;
    void _ignored;
    try {
      const result = await customModelStore.saveMany(rest, event.modelIds);
      postToPanel(panel, {
        command: "saveModelsResult",
        ok: true,
        models: result.models.map(sanitizeModelForWebview)
      });
      this.sendState();
    } catch (error) {
      postToPanel(panel, {
        command: "saveModelsResult",
        ok: false,
        error: redactAgainstKeys(errorMessage(error), [incomingKey])
      });
    }
  }

  private handleTest(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): void {
    const id = typeof event.id === "string" ? event.id : "";
    const testId =
      typeof event.testId === "string" && event.testId ? event.testId : id;
    const model = id ? customModelStore.get(id) : undefined;
    if (!model) {
      postToPanel(panel, {
        command: "testResult",
        id,
        testId,
        status: "error",
        error: l10n.t("Model not found.")
      });
      return;
    }
    // 同一模型重复发起测试时先取消旧请求，避免旧结果覆盖新结果。
    this.tests.get(id)?.controller.abort();
    const controller = new AbortController();
    const active: ActiveTest = { testId, controller };
    this.tests.set(id, active);
    postToPanel(panel, { command: "testStarted", id, testId });

    void testModelConnection(model, { signal: controller.signal })
      .then((result: ModelConnectivityResult) => {
        if (this.tests.get(id) !== active) return;
        this.tests.delete(id);
        postToPanel(this.panel === panel ? panel : undefined, {
          command: "testResult",
          id,
          testId,
          status: "success",
          result
        });
      })
      .catch((error: unknown) => {
        if (this.tests.get(id) !== active) return;
        this.tests.delete(id);
        if (
          controller.signal.aborted ||
          error instanceof CustomModelCancelledError
        ) {
          postToPanel(this.panel === panel ? panel : undefined, {
            command: "testResult",
            id,
            testId,
            status: "cancelled"
          });
          return;
        }
        postToPanel(this.panel === panel ? panel : undefined, {
          command: "testResult",
          id,
          testId,
          status: "error",
          error: redactAgainstKeys(errorMessage(error), [model.apiKey])
        });
      });
  }

  private cancelTest(event: Record<string, unknown>): void {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id) return;
    const active = this.tests.get(id);
    if (!active) return;
    if (
      typeof event.testId === "string" &&
      event.testId &&
      active.testId !== event.testId
    ) {
      return;
    }
    active.controller.abort();
  }

  private async handleDiscover(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const requestId =
      typeof event.requestId === "string" ? event.requestId : "";
    const draft =
      event.draft && typeof event.draft === "object"
        ? (event.draft as Record<string, unknown>)
        : {};
    const id = typeof draft.id === "string" ? draft.id : "";
    const stored = id ? customModelStore.get(id) : undefined;
    const typedKey =
      typeof draft.apiKey === "string" ? draft.apiKey.trim() : "";
    const useStoredKey = draft.useStoredKey === true;
    const apiKey = typedKey || (useStoredKey && stored ? stored.apiKey : "");
    const baseUrl =
      typeof draft.baseUrl === "string" ? draft.baseUrl.trim() : "";
    const type = isValidModelType(draft.type) ? draft.type : "openai";
    const openaiEndpoint: OpenAIEndpoint =
      draft.openaiEndpoint === "/v1/chat/completions"
        ? "/v1/chat/completions"
        : "/v1/responses";
    let customHeaders: Record<string, string> = {};
    if (draft.customHeadersEnabled === true) {
      try {
        customHeaders = stripSensitiveHeaders(
          parseCustomHeaders(draft.customHeaders)
        );
      } catch {
        customHeaders = {};
      }
    }
    const model: CustomModelInput = {
      displayName: "discovery",
      type,
      baseUrl,
      useFullUrl: draft.useFullUrl === true,
      openaiEndpoint,
      apiKey,
      modelId: "discovery",
      icon: "",
      tooltip: "",
      reasoningEffort: null,
      anthropicThinkingEffort: null,
      maxOutputTokens: null,
      contextWindowTokens: null,
      customHeadersEnabled: draft.customHeadersEnabled === true,
      customHeaders,
      extraParamsEnabled: false,
      extraParams: {},
      fallbackModelId: null
    };
    // 一次只保留一个进行中的发现请求：新请求会取消旧请求。
    for (const [key, existing] of this.discoveries) {
      if (key !== requestId) {
        existing.abort();
        this.discoveries.delete(key);
      }
    }
    const controller = new AbortController();
    this.discoveries.set(requestId, controller);
    try {
      const models = await fetchProviderModels(model, {
        signal: controller.signal
      });
      if (this.discoveries.get(requestId) === controller) {
        this.discoveries.delete(requestId);
      }
      postToPanel(this.panel === panel ? panel : undefined, {
        command: "discoverResult",
        requestId,
        ok: true,
        models
      });
    } catch (error) {
      if (this.discoveries.get(requestId) === controller) {
        this.discoveries.delete(requestId);
      }
      if (
        controller.signal.aborted ||
        error instanceof CustomModelCancelledError
      ) {
        postToPanel(this.panel === panel ? panel : undefined, {
          command: "discoverResult",
          requestId,
          ok: false,
          error: errorMessage(error)
        });
        return;
      }
      postToPanel(this.panel === panel ? panel : undefined, {
        command: "discoverResult",
        requestId,
        ok: false,
        error: redactAgainstKeys(errorMessage(error), [apiKey, stored?.apiKey])
      });
    }
  }

  private async handleDelete(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id || !customModelStore.get(id)) {
      postToPanel(panel, {
        command: "error",
        message: l10n.t("Model not found.")
      });
      return;
    }
    try {
      const active = this.tests.get(id);
      if (active) {
        this.tests.delete(id);
        active.controller.abort();
      }
      await customModelStore.remove(id);
      postToPanel(panel, {
        command: "actionDone",
        action: "deleted",
        id
      });
      this.sendState();
    } catch (error) {
      postToPanel(panel, { command: "error", message: errorMessage(error) });
    }
  }

  private async handleDuplicate(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id || !customModelStore.get(id)) {
      postToPanel(panel, {
        command: "error",
        message: l10n.t("Model not found.")
      });
      return;
    }
    try {
      const copy = await customModelStore.duplicate(id);
      if (!copy) {
        postToPanel(panel, {
          command: "error",
          message: l10n.t("Model not found.")
        });
        return;
      }
      postToPanel(panel, { command: "actionDone", action: "duplicated" });
      this.sendState();
    } catch (error) {
      postToPanel(panel, { command: "error", message: errorMessage(error) });
    }
  }

  private async handleSetDefault(
    panel: WebviewPanel,
    event: Record<string, unknown>
  ): Promise<void> {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id || !customModelStore.get(id)) {
      postToPanel(panel, {
        command: "error",
        message: l10n.t("Model not found.")
      });
      return;
    }
    try {
      await customModelStore.setDefault(id);
      postToPanel(panel, { command: "actionDone", action: "defaultChanged" });
      this.sendState();
    } catch (error) {
      postToPanel(panel, { command: "error", message: errorMessage(error) });
    }
  }

  private async handleClearDefault(panel: WebviewPanel): Promise<void> {
    try {
      await customModelStore.clearDefault();
      postToPanel(panel, { command: "actionDone", action: "defaultCleared" });
      this.sendState();
    } catch (error) {
      postToPanel(panel, { command: "error", message: errorMessage(error) });
    }
  }
}
