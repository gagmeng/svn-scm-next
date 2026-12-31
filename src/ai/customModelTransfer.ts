"use strict";

import { l10n } from "vscode";
import {
  CustomModel,
  CustomModelInput,
  generateModelId,
  isSensitiveHeader,
  resolveRequestUrl,
  toStoredCustomModel,
  validateCustomModelInput
} from "./customModels";

export const AI_CONFIG_EXPORT_KIND = "svn-scm-next.ai-config";
export const AI_CONFIG_VERSION = 1;
export const AI_CONFIG_FILE_NAME = "svn-ai-models.json";
export const AI_CONFIG_MAX_BYTES = 1024 * 1024;

export type ExportedCustomModel = Omit<CustomModel, "apiKey"> & {
  apiKey?: string;
};
export interface AiConfigExport {
  kind: typeof AI_CONFIG_EXPORT_KIND;
  version: typeof AI_CONFIG_VERSION;
  exportedAt: string;
  includesApiKeys: boolean;
  selectedModelId: string | null;
  models: ExportedCustomModel[];
}
export interface AiConfigExportOptions {
  includeApiKeys: boolean;
  now?: Date;
}

const PLAIN_PARAMETER_NAMES = new Set(["maxtoken", "tokenlimit"]);

// 只影响导出副本。保留 temperature、max_tokens 等普通参数和协议头。
function credentialField(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (PLAIN_PARAMETER_NAMES.has(normalized)) return false;
  return (
    isSensitiveHeader(name) ||
    /(?:apikey|subscriptionkey|accesskey(?:id)?|secretkey|privatekey|token|password|passwd|secret|authorization|credential[s]?|signature|sessionid|auth)$/.test(
      normalized
    ) ||
    ["key", "sig", "pwd", "bearer", "xgoogcredential"].includes(normalized)
  );
}

function cleanParams(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object") return value;
  if (depth > 64)
    throw new Error(l10n.t("Extra parameters are nested too deeply."));
  if (Array.isArray(value))
    return value.map(item => cleanParams(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !credentialField(key))
      .map(([key, item]) => [key, cleanParams(item, depth + 1)])
  );
}

function cleanUrl(value: string): string {
  const url = new URL(value);
  const sensitive = [...url.searchParams.keys()].filter(credentialField);
  if (!url.username && !url.password && !sensitive.length) return value;
  url.username = url.password = "";
  for (const key of sensitive) url.searchParams.delete(key);
  return url.toString();
}

export function buildAiConfigExport(
  models: readonly CustomModel[],
  selectedModelId: string | undefined,
  options: AiConfigExportOptions
): AiConfigExport {
  const exported = models.map(model => {
    const { apiKey, ...rest } = toStoredCustomModel(model);
    const safe: ExportedCustomModel = {
      ...rest,
      baseUrl: cleanUrl(rest.baseUrl),
      customHeaders: Object.fromEntries(
        Object.entries(rest.customHeaders).filter(
          ([name, value]) =>
            !credentialField(name) && !/^\s*(?:Bearer|Basic)\s+/i.test(value)
        )
      ),
      extraParams: cleanParams(rest.extraParams) as Record<string, unknown>
    };
    // 自由文本也可能复制了 API Key，发现重复值时拒绝生成误导性的无密钥副本。
    if (options.includeApiKeys === true) safe.apiKey = apiKey;
    else if (
      apiKey.length >= 8 &&
      JSON.stringify(safe).includes(JSON.stringify(apiKey).slice(1, -1))
    ) {
      throw new Error(
        l10n.t(
          "An API key was found in another field. Remove it from that field before exporting."
        )
      );
    }
    return safe;
  });
  return {
    kind: AI_CONFIG_EXPORT_KIND,
    version: AI_CONFIG_VERSION,
    exportedAt: (options.now ?? new Date()).toISOString(),
    includesApiKeys: exported.some(item => !!item.apiKey),
    selectedModelId:
      selectedModelId && exported.some(m => m.id === selectedModelId)
        ? selectedModelId
        : null,
    models: exported
  };
}

export function serializeAiConfigExport(
  models: readonly CustomModel[],
  selectedModelId: string | undefined,
  options: AiConfigExportOptions
): string {
  const text =
    JSON.stringify(
      buildAiConfigExport(models, selectedModelId, options),
      null,
      2
    ) + "\n";
  if (Buffer.byteLength(text, "utf8") > AI_CONFIG_MAX_BYTES) {
    throw new Error(
      l10n.t("The export exceeds the 1 MB import limit. No file was written.")
    );
  }
  return text;
}

export interface ImportedModelEntry {
  index: number;
  id?: string;
  label: string;
  input: CustomModelInput;
  createdAt: number;
}
export interface ImportedInvalidEntry {
  index: number;
  label: string;
  reason: string;
}
export interface ParsedAiConfig {
  models: ImportedModelEntry[];
  invalid: ImportedInvalidEntry[];
  total: number;
  selectedModelId?: string;
  includesApiKeys: boolean;
}

// 预览只显示有限长度的名称，不回传请求头、查询串或错误原文片段。
export function previewLabel(
  label: string,
  source: Record<string, unknown> | CustomModelInput
): string {
  const text = label.trim().slice(0, 120);
  if (
    !text ||
    /(?:\b(?:sk|key|token)-[\w-]{4,}|bearer\s+|:\/\/|(?:password|api[_-]?key|token)\s*[:=])/i.test(
      text
    )
  )
    return "";
  const headers = source.customHeaders;
  const values =
    headers && typeof headers === "object" ? Object.values(headers) : [];
  if (
    [source.apiKey, ...values].some(
      v => typeof v === "string" && v.trim() && text.includes(v.trim())
    )
  )
    return "";
  return text;
}

function extractModelsList(data: unknown): {
  models: unknown[];
  selectedModelId?: string;
} {
  if (Array.isArray(data)) return { models: data };
  if (!data || typeof data !== "object") {
    throw new Error(
      l10n.t(
        "The selected file does not contain any custom model configuration."
      )
    );
  }
  const record = data as Record<string, unknown>;
  if (record.kind !== undefined && record.kind !== AI_CONFIG_EXPORT_KIND) {
    const kind =
      typeof record.kind === "string" && /^[a-z]+\.[a-z]+$/i.test(record.kind)
        ? previewLabel(record.kind, record)
        : "";
    throw new Error(
      l10n.t("Unsupported AI configuration file format: {0}", kind || "?")
    );
  }
  if (record.version !== undefined && record.version !== AI_CONFIG_VERSION) {
    if (
      typeof record.version === "number" &&
      record.version > AI_CONFIG_VERSION
    ) {
      throw new Error(
        l10n.t(
          "This AI configuration file was created by a newer version and cannot be imported."
        )
      );
    }
    throw new Error(l10n.t("Unsupported AI configuration file version."));
  }
  if (
    record.kind === undefined &&
    record.values &&
    typeof record.values === "object" &&
    !Array.isArray(record.values)
  ) {
    const values = record.values as Record<string, unknown>;
    for (const prefix of ["svn.ai.", "ai."]) {
      const models = values[prefix + "customModels"];
      const selected = values[prefix + "model"];
      if (Array.isArray(models)) {
        return {
          models,
          selectedModelId:
            typeof selected === "string" &&
            selected.trim().startsWith("custom:")
              ? selected.trim().slice(7).trim()
              : undefined
        };
      }
    }
  }
  if (!Array.isArray(record.models)) {
    throw new Error(
      record.kind
        ? l10n.t("The AI configuration file is missing its models list.")
        : l10n.t(
            "The selected file does not contain any custom model configuration."
          )
    );
  }
  return {
    models: record.models,
    selectedModelId:
      typeof record.selectedModelId === "string"
        ? record.selectedModelId
            .trim()
            .replace(/^custom:/, "")
            .trim() || undefined
        : undefined
  };
}

export function parseAiConfigFile(text: string): ParsedAiConfig {
  if (Buffer.byteLength(text, "utf8") > AI_CONFIG_MAX_BYTES)
    throw new Error(l10n.t("The selected file is too large to import."));
  const trimmed = text.trim();
  if (!trimmed) throw new Error(l10n.t("The selected file is empty."));
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    // 不同 V8 版本可能在异常中回显文件片段。
    throw new Error(l10n.t("The selected file is not valid JSON."));
  }
  const { models: rawModels, selectedModelId } = extractModelsList(data);
  if (!rawModels.length)
    throw new Error(l10n.t("The selected file contains no custom models."));
  const models: ImportedModelEntry[] = [];
  const invalid: ImportedInvalidEntry[] = [];
  rawModels.forEach((raw, i) => {
    const index = i + 1;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      invalid.push({
        index,
        label: "",
        reason: l10n.t("Model data is not a valid object.")
      });
      return;
    }
    const record = raw as Record<string, unknown>;
    const name =
      typeof record.displayName === "string"
        ? record.displayName
        : record.modelId;
    const label = previewLabel(typeof name === "string" ? name : "", record);
    try {
      const input = validateCustomModelInput(record);
      // 防止深层嵌套值在后续序列化时引发栈溢出。
      if (input.extraParamsEnabled) cleanParams(input.extraParams);
      models.push({
        index,
        id:
          typeof record.id === "string"
            ? record.id.trim() || undefined
            : undefined,
        label,
        input,
        createdAt:
          typeof record.createdAt === "number" && record.createdAt > 0
            ? record.createdAt
            : 0
      });
    } catch (error) {
      // 校验器只使用固定的本地化字段名称，不拼接任何输入值。
      invalid.push({
        index,
        label,
        reason:
          error instanceof Error && error.constructor === Error
            ? error.message
            : l10n.t("Model data is not a valid object.")
      });
    }
  });
  // 文件中的声明可能过时，预览和应用始终依据实际非空密钥。
  return {
    models,
    invalid,
    total: rawModels.length,
    selectedModelId,
    includesApiKeys: models.some(m => !!m.input.apiKey)
  };
}

export interface ImportPlan {
  models: CustomModel[];
  added: number;
  updated: number;
  removed: number;
  selectionAction: "keep" | "set" | "clear";
  nextSelectionId: string | null;
}
export interface ImportPlanOptions {
  replace: boolean;
  currentSelectionId?: string;
  autoSelectFirst?: boolean;
  now?: number;
}

export function sameService(a: CustomModelInput, b: CustomModelInput): boolean {
  return (
    new URL(resolveRequestUrl(a)).origin ===
    new URL(resolveRequestUrl(b)).origin
  );
}

/** 更新同 ID 模型，只有同源服务可继承旧密钥。重复和缺失的 ID 单独分配。 */
export function planCustomModelImport(
  existing: readonly CustomModel[],
  parsed: Pick<ParsedAiConfig, "models" | "selectedModelId">,
  options: ImportPlanOptions
): ImportPlan {
  const now = options.now ?? Date.now();
  const previous = new Map(existing.map(m => [m.id, m]));
  const reserved = new Set(previous.keys());
  for (const entry of parsed.models) if (entry.id) reserved.add(entry.id);
  const imported = new Map<string, CustomModel>();
  let updated = 0;
  for (const entry of parsed.models) {
    const id =
      entry.id && !imported.has(entry.id)
        ? entry.id
        : generateModelId(reserved);
    reserved.add(id);
    const old = previous.get(id);
    if (old) updated++;
    const inheritedKey = old && sameService(old, entry.input) ? old.apiKey : "";
    imported.set(id, {
      ...entry.input,
      id,
      apiKey: entry.input.apiKey || inheritedKey,
      createdAt: old?.createdAt || entry.createdAt || now,
      updatedAt: now
    });
  }
  const retained = existing.filter(m => !imported.has(m.id));
  const result = options.replace
    ? [...imported.values()]
    : [...retained, ...imported.values()];
  const ids = new Set(result.map(m => m.id));
  const models = result.map(m =>
    m.fallbackModelId &&
    (!ids.has(m.fallbackModelId) || m.fallbackModelId === m.id)
      ? { ...m, fallbackModelId: null }
      : m
  );
  const selected =
    parsed.selectedModelId && imported.has(parsed.selectedModelId)
      ? parsed.selectedModelId
      : undefined;
  const current = options.currentSelectionId;
  let selectionAction: ImportPlan["selectionAction"] = "keep";
  let nextSelectionId = current ?? null;
  if (selected) {
    selectionAction = "set";
    nextSelectionId = selected;
  } else if (current ? !ids.has(current) : options.autoSelectFirst) {
    nextSelectionId = imported.keys().next().value ?? null;
    selectionAction = nextSelectionId ? "set" : "clear";
  }
  return {
    models,
    added: imported.size - updated,
    updated,
    removed: options.replace ? retained.length : 0,
    selectionAction,
    nextSelectionId
  };
}
