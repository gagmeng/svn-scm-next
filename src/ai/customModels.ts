"use strict";

import { l10n } from "vscode";
import {
  CustomModelType,
  OpenAIEndpoint,
  ThinkingEffort,
  trimTrailingSlash
} from "./customModelPresets";

export type { CustomModelType, OpenAIEndpoint, ThinkingEffort };

/** 自定义模型记录（可编辑字段）。 */
export interface CustomModelInput {
  displayName: string;
  type: CustomModelType;
  baseUrl: string;
  useFullUrl: boolean;
  openaiEndpoint: OpenAIEndpoint;
  apiKey: string;
  modelId: string;
  icon: string;
  tooltip: string;
  reasoningEffort: ThinkingEffort | null;
  anthropicThinkingEffort: ThinkingEffort | null;
  maxOutputTokens: number | null;
  contextWindowTokens: number | null;
  customHeadersEnabled: boolean;
  customHeaders: Record<string, string>;
  extraParamsEnabled: boolean;
  extraParams: Record<string, unknown>;
  fallbackModelId: string | null;
}

/** 持久化记录：在可编辑字段之外增加稳定标识与时间戳。 */
export interface CustomModel extends CustomModelInput {
  id: string;
  createdAt: number;
  updatedAt: number;
}

export const CUSTOM_MODEL_CONFIG_SECTION = "ai.customModels";

/** Anthropic 协议未设置最大输出时的默认值，对齐常见适配层约定。 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 65000;

export const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "cookie",
  "set-cookie"
]);

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.trim().toLowerCase());
}

/** 由扩展管理的请求头/帧头，自定义头不能覆盖，避免破坏请求格式。 */
export const RESERVED_HEADER_NAMES = new Set([
  "content-type",
  "content-length",
  "transfer-encoding",
  "host",
  "connection"
]);

export function isReservedHeader(name: string): boolean {
  return RESERVED_HEADER_NAMES.has(name.trim().toLowerCase());
}

/** 从自定义头中移除敏感头，避免明文凭据被保存或发送到 Webview。 */
export function stripSensitiveHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!isSensitiveHeader(name)) {
      result[name] = value;
    }
  }
  return result;
}

export function normalizeEndpoint(
  value: string | undefined | null
): OpenAIEndpoint {
  return value === "/v1/chat/completions"
    ? "/v1/chat/completions"
    : "/v1/responses";
}

/**
 * 校验并归一化请求地址：仅接受 http/https、必须有主机名、禁止 fragment。
 */
export function normalizeRequestUrl(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      l10n.t("Server address or full request URL is not a valid URL.")
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(l10n.t("Request URL must use http or https."));
  }
  if (!url.hostname) {
    throw new Error(l10n.t("Request URL must contain a host."));
  }
  if (url.hash) {
    throw new Error(l10n.t("Request URL must not contain a fragment (#)."));
  }
  return trimmed;
}

function hasTrailingVersion(path: string): boolean {
  const last = path.split("/").pop() ?? "";
  return last.length > 1 && last.startsWith("v") && /^\d+$/.test(last.slice(1));
}

/**
 * 在不使用完整地址时追加标准端点：
 * - 基础路径尾段已是版本段（如 `/v1`）时不再重复追加 `/v1`；
 * - 否则保留基础路径并追加端点（含完整地址中已有的子路径，例如
 *   `https://open.bigmodel.cn/api/coding/paas/v4/chat/completions`）。
 */
export function appendStandardEndpoint(
  baseUrl: string,
  endpoint: string
): string {
  const url = new URL(normalizeRequestUrl(baseUrl));
  const basePath = url.pathname.replace(/\/+$/, "");
  const suffix = hasTrailingVersion(basePath)
    ? endpoint.startsWith("/v1")
      ? endpoint.slice(3)
      : endpoint
    : endpoint;
  url.pathname = `${basePath}${suffix}`;
  url.hash = "";
  return normalizeRequestUrl(url.toString());
}

export interface RequestUrlParts {
  type: CustomModelType;
  baseUrl: string;
  openaiEndpoint: string | null | undefined;
  useFullUrl: boolean;
}

/** 根据模型类型、基础地址与协议设置计算最终请求地址。 */
export function resolveRequestUrl(parts: RequestUrlParts): string {
  const baseUrl = normalizeRequestUrl(parts.baseUrl);
  if (parts.useFullUrl) {
    return baseUrl;
  }
  const endpoint =
    parts.type === "anthropic"
      ? "/v1/messages"
      : normalizeEndpoint(parts.openaiEndpoint);
  return appendStandardEndpoint(baseUrl, endpoint);
}

export function isValidModelType(value: unknown): value is CustomModelType {
  return value === "openai" || value === "anthropic";
}

function parseJsonObjectField(
  value: unknown,
  label: string
): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(l10n.t("{0} must be valid JSON.", label));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(l10n.t("{0} must be a JSON object.", label));
    }
    return parsed as Record<string, unknown>;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(l10n.t("{0} must be a JSON object.", label));
}

export function parseCustomHeaders(value: unknown): Record<string, string> {
  const parsed = parseJsonObjectField(value, l10n.t("Custom Headers"));
  if (!parsed) {
    return {};
  }
  for (const [key, headerValue] of Object.entries(parsed)) {
    if (typeof headerValue !== "string") {
      throw new Error(l10n.t("Custom header values must all be strings."));
    }
    if (!key.trim()) {
      throw new Error(l10n.t("Header names must not be empty."));
    }
  }
  const result: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(parsed)) {
    result[key.trim()] = headerValue as string;
  }
  return result;
}

export function parseExtraParams(value: unknown): Record<string, unknown> {
  const parsed = parseJsonObjectField(value, l10n.t("Extra parameters"));
  return parsed ?? {};
}

function positiveInteger(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
    throw new Error(l10n.t("{0} must be a positive integer.", label));
  }
  return num;
}

function normalizeThinkingEffort(value: unknown): ThinkingEffort | null {
  return value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
    ? value
    : null;
}

/**
 * 校验并归一化来自设置面板或配置的原始输入。
 * 抛出带本地化说明的错误，由调用方展示在表单内。
 */
export function validateCustomModelInput(raw: unknown): CustomModelInput {
  if (!raw || typeof raw !== "object") {
    throw new Error(l10n.t("Model data is not a valid object."));
  }
  const source = raw as Record<string, unknown>;
  const type: CustomModelType = isValidModelType(source.type)
    ? source.type
    : "openai";
  const baseUrl =
    typeof source.baseUrl === "string" ? source.baseUrl.trim() : "";
  const modelId =
    typeof source.modelId === "string" ? source.modelId.trim() : "";
  const displayName =
    typeof source.displayName === "string"
      ? source.displayName.trim()
      : modelId;

  if (!baseUrl || !modelId || !displayName) {
    throw new Error(
      l10n.t(
        "Server address or full request URL, model name and display name cannot be empty."
      )
    );
  }
  normalizeRequestUrl(baseUrl);

  // 自定义 Headers 允许在未启用时保留无效文本（由面板负责处理）；
  // 这里仅当启用或传入对象时校验。
  const customHeadersEnabled = source.customHeadersEnabled === true;
  const customHeaders = customHeadersEnabled
    ? stripSensitiveHeaders(parseCustomHeaders(source.customHeaders))
    : {};
  const extraParamsEnabled = source.extraParamsEnabled === true;
  const extraParams = extraParamsEnabled
    ? parseExtraParams(source.extraParams)
    : {};

  const contextWindowTokens = positiveInteger(
    source.contextWindowTokens,
    l10n.t("Context window tokens")
  );
  const maxOutputTokens = positiveInteger(
    source.maxOutputTokens,
    l10n.t("Max output tokens")
  );
  const reasoningEffort = normalizeThinkingEffort(source.reasoningEffort);
  const anthropicThinkingEffort = normalizeThinkingEffort(
    source.anthropicThinkingEffort
  );

  const useFullUrl = source.useFullUrl === true;
  const openaiEndpoint = normalizeEndpoint(
    typeof source.openaiEndpoint === "string"
      ? source.openaiEndpoint
      : undefined
  );

  // 无论是否使用完整地址都先校验拼接结果，避免保存后才发现错误。
  resolveRequestUrl({ type, baseUrl, openaiEndpoint, useFullUrl });

  return {
    displayName,
    type,
    baseUrl,
    useFullUrl,
    openaiEndpoint,
    apiKey: typeof source.apiKey === "string" ? source.apiKey.trim() : "",
    modelId,
    icon: typeof source.icon === "string" ? source.icon.trim() : "",
    tooltip: typeof source.tooltip === "string" ? source.tooltip.trim() : "",
    reasoningEffort: type === "openai" ? reasoningEffort : null,
    anthropicThinkingEffort:
      type === "anthropic" ? anthropicThinkingEffort : null,
    maxOutputTokens,
    contextWindowTokens,
    customHeadersEnabled,
    customHeaders,
    extraParamsEnabled,
    extraParams,
    fallbackModelId:
      typeof source.fallbackModelId === "string" && source.fallbackModelId
        ? source.fallbackModelId
        : null
  };
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 4) return "••••";
  const tail = trimmed.slice(-4);
  return `••••${tail}`;
}

function maskHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

/** 供日志或界面展示的脱敏摘要，不得包含明文 API Key 或敏感头值。 */
export function sanitizeModelForDisplay(
  model: CustomModelInput
): CustomModelInput & {
  apiKeySummary: string;
  sensitiveHeaderNames: string[];
  redactedHeaders: Record<string, string>;
} {
  const redactedHeaders: Record<string, string> = {};
  const sensitiveHeaderNames: string[] = [];
  for (const [name, value] of Object.entries(model.customHeaders)) {
    if (isSensitiveHeader(name)) {
      sensitiveHeaderNames.push(name);
      redactedHeaders[name] = maskHeaderValue(value);
    } else {
      redactedHeaders[name] = value;
    }
  }
  return {
    ...model,
    customHeaders: { ...model.customHeaders },
    apiKey: maskApiKey(model.apiKey),
    apiKeySummary: maskApiKey(model.apiKey),
    sensitiveHeaderNames,
    redactedHeaders
  };
}

/** 解析持久化配置里的数组，忽略非法条目并返回有效记录。 */
export function parseStoredCustomModels(value: unknown): CustomModel[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const models: CustomModel[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim()) continue;
    try {
      const input = validateCustomModelInput(record);
      models.push({
        ...input,
        id: record.id.trim(),
        createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
        updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0
      });
    } catch {
      // 跳过已损坏或旧格式的记录，不让一条坏记录阻断整个设置面板。
    }
  }
  return models;
}

export function toStoredCustomModel(model: CustomModel): CustomModel {
  const { id, createdAt, updatedAt, ...input } = model;
  return {
    ...input,
    id,
    createdAt,
    updatedAt
  };
}

export function generateModelId(existing: Iterable<string>): string {
  // 批量导入已维护已用 ID 集合，逐条复制会使导入耗时呈平方增长。
  const used = existing instanceof Set ? existing : new Set(existing);
  for (let i = 0; i < 10000; i++) {
    const id = `cm_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    if (!used.has(id)) {
      return id;
    }
  }
  return `cm_${Date.now().toString(36)}_fallback`;
}

/** 校验“失败时转移到”设置，防止指向自身或形成转移环。 */
export function resolveFallbackChain(
  models: CustomModel[],
  startId: string,
  maxHops = 4
): CustomModel[] {
  const byId = new Map(models.map(model => [model.id, model]));
  const chain: CustomModel[] = [];
  const seen = new Set<string>([startId]);
  let current = byId.get(startId);
  for (let hop = 0; hop < maxHops; hop++) {
    const nextId = current?.fallbackModelId;
    if (!nextId || seen.has(nextId)) {
      break;
    }
    const next = byId.get(nextId);
    if (!next) {
      break;
    }
    chain.push(next);
    seen.add(nextId);
    current = next;
  }
  return chain;
}

/** 描述模型所用协议与是否完整地址，用于卡片与测试结果展示。 */
export function describeModelEndpoint(model: CustomModelInput): string {
  try {
    return resolveRequestUrl(model);
  } catch {
    return model.baseUrl;
  }
}

export { trimTrailingSlash };

/** 按服务商类型、基础地址与自定义头计算模型发现地址列表。 */
export function buildModelDiscoveryUrls(
  type: CustomModelType,
  baseUrl: string
): string[] {
  const normalized = normalizeRequestUrl(baseUrl);
  const configured = new URL(normalized);
  const path = configured.pathname.replace(/\/+$/, "");
  const tail = (path.split("/").pop() ?? "").toLowerCase();
  if (tail === "model" || tail === "models") {
    configured.search = "";
    configured.hash = "";
    return [configured.toString()];
  }

  const versioned =
    tail.length > 1 && tail.startsWith("v") && /^\d+$/.test(tail.slice(1));
  const lower = path.toLowerCase();
  const completeRequestUrl = [
    "/chat/completions",
    "/responses",
    "/messages",
    "/completions"
  ].some(suffix => lower.endsWith(suffix));

  let newPath: string;
  if (lower.endsWith("/chat/completions")) {
    newPath = `${path.slice(0, path.length - "/chat/completions".length)}/models`;
  } else {
    const endpointSuffix = ["/responses", "/messages", "/completions"].find(
      suffix => lower.endsWith(suffix)
    );
    if (endpointSuffix) {
      newPath = `${path.slice(0, path.length - endpointSuffix.length)}/models`;
    } else if (!path) {
      newPath = "/v1/models";
    } else if (versioned) {
      newPath = `${path}/models`;
    } else {
      newPath = `${path}/v1/models`;
    }
  }
  const primary = new URL(normalized);
  primary.pathname = newPath;
  primary.search = "";
  primary.hash = "";
  const urls = [primary.toString()];

  if (versioned || completeRequestUrl) {
    return urls;
  }
  const prefix = newPath.endsWith("/v1/models")
    ? newPath.slice(0, -"/v1/models".length)
    : undefined;
  if (prefix === undefined) {
    return urls;
  }
  const fallback = new URL(primary.toString());
  fallback.pathname = `${prefix}/models`;
  urls.push(fallback.toString());
  // Anthropic 没有版本段时只使用 /v1/models 形式的地址。
  return type === "anthropic" ? [primary.toString()] : urls;
}

/** 解析 /models 响应：兼容 `data` 数组、根数组、字符串与带 id/name 的对象。 */
export function extractModelIds(body: unknown): string[] {
  const list = Array.isArray(body)
    ? body
    : body &&
        typeof body === "object" &&
        Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : [];
  const ids = new Set<string>();
  for (const item of list) {
    if (typeof item === "string") {
      if (item.trim()) ids.add(item.trim());
    } else if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const id = record.id ?? record.name;
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim());
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/** 对话中的一条消息（用户或助手），所有协议共用同一结构。 */
export interface CustomChatMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Normalize the model-facing message list into `{ role, content }` items
 * with plain string content. Chat Completions and Anthropic Messages accept
 * the roles verbatim; the OpenAI Responses endpoint accepts EasyInputMessage
 * items whose `content` is a string. Its content-part form only allows
 * `input_text` parts, so replaying an assistant answer as `output_text`
 * parts is rejected with HTTP 400 validation errors by strict gateways.
 * Used by both the single-prompt path (one user message) and the analysis
 * panel's multi-turn conversation.
 */
function chatMessagesFor(
  messages: readonly CustomChatMessage[]
): Array<{ role: string; content: string }> {
  return messages.map(message => ({
    role: message.role,
    content: message.content
  }));
}

/** 校验思考强度与上下文/输出长度组合后组装请求体。 */
export function buildRequestBody(
  model: CustomModelInput,
  prompt: string | readonly CustomChatMessage[],
  stream: boolean
): Record<string, unknown> {
  const messages: readonly CustomChatMessage[] =
    typeof prompt === "string" ? [{ role: "user", content: prompt }] : prompt;
  const body: Record<string, unknown> = {
    model: model.modelId,
    stream
  };
  const maxTokens = model.maxOutputTokens;
  if (model.type === "openai") {
    if (model.openaiEndpoint === "/v1/chat/completions") {
      body.messages = chatMessagesFor(messages);
      if (stream) {
        body.stream_options = { include_usage: true };
      }
      if (maxTokens !== null) {
        body.max_completion_tokens = maxTokens;
      }
      if (model.reasoningEffort) {
        body.reasoning_effort = model.reasoningEffort;
      }
    } else {
      body.instructions =
        "You are a concise, accurate assistant. Follow the user's instructions and output only the requested text.";
      body.input = chatMessagesFor(messages);
      if (maxTokens !== null) {
        body.max_output_tokens = maxTokens;
      }
      if (model.reasoningEffort) {
        body.reasoning = {
          effort: model.reasoningEffort,
          summary: "detailed"
        };
      }
    }
  } else {
    body.max_tokens = maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
    body.messages = chatMessagesFor(messages);
    if (model.anthropicThinkingEffort) {
      body.thinking = { type: "adaptive", display: "summarized" };
      body.output_config = { effort: model.anthropicThinkingEffort };
    }
  }
  if (model.extraParamsEnabled) {
    const reserved = new Set(["stream", "model", "messages", "input"]);
    if (model.type === "anthropic") {
      for (const key of ["max_tokens", "thinking", "output_config"]) {
        reserved.add(key);
      }
    } else if (model.openaiEndpoint === "/v1/chat/completions") {
      for (const key of [
        "stream_options",
        "max_completion_tokens",
        "reasoning_effort"
      ]) {
        reserved.add(key);
      }
    } else {
      for (const key of [
        "instructions",
        "max_output_tokens",
        "reasoning",
        "reasoning_effort"
      ]) {
        reserved.add(key);
      }
    }
    for (const [key, value] of Object.entries(model.extraParams)) {
      if (
        reserved.has(key) ||
        Object.prototype.hasOwnProperty.call(body, key)
      ) {
        continue;
      }
      body[key] = value;
    }
  }
  return body;
}

/** 计算发送到服务端的请求头；优先级：内置认证 < 自定义头（不覆盖认证安全头）。 */
export function buildRequestHeaders(
  model: CustomModelInput,
  hasBody: boolean
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (model.type === "anthropic") {
    if (model.apiKey) {
      headers["x-api-key"] = model.apiKey;
    }
    headers["anthropic-version"] = "2023-06-01";
  } else if (model.apiKey) {
    headers["authorization"] = `Bearer ${model.apiKey}`;
  }
  if (hasBody) {
    headers["content-type"] = "application/json";
  }
  if (model.customHeadersEnabled) {
    for (const [name, value] of Object.entries(model.customHeaders)) {
      if (isSensitiveHeader(name) || isReservedHeader(name)) {
        // 敏感头只能来自 API Key 字段，避免自定义头覆盖或注入凭据；
        // 保留头（Content-Type/Content-Length 等）不允许被自定义头覆盖。
        continue;
      }
      let collision = false;
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === name.toLowerCase()) {
          collision = true;
          break;
        }
      }
      if (collision) {
        continue;
      }
      headers[name] = value;
    }
  }
  return headers;
}

/** 清理 JSON 中可能包含的凭据文本，用于错误信息与日志。 */
export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      result = result.split(trimmed).join(maskApiKey(trimmed));
    }
  }
  return result;
}

/** 解析校验文本：表单文本字段转正整数或 null。 */
export function parsePositiveIntegerText(
  value: string,
  label: string
): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(l10n.t("{0} must be a positive integer.", label));
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(l10n.t("{0} must be a positive integer.", label));
  }
  return parsed;
}

/** 根据当前协议与地址得到预设应用后的草稿补丁。 */
export function presetPatchForModel(
  model: CustomModelInput,
  preset: {
    name: string;
    brandId: string;
    models: Array<{
      modelId: string;
      displayName: string;
      contextWindowTokens: number | null;
      maxOutputTokens: number | null;
    }>;
    endpoints: Record<
      CustomModelType,
      {
        baseUrl: string;
        useFullUrl: boolean;
        openaiEndpoint: OpenAIEndpoint;
        customHeaders: Record<string, string> | null;
      }
    >;
  }
): Partial<CustomModelInput> {
  const endpoint = preset.endpoints[model.type];
  const first = preset.models[0];
  const patch: Partial<CustomModelInput> = {
    baseUrl: endpoint.baseUrl,
    useFullUrl: endpoint.useFullUrl,
    openaiEndpoint: endpoint.openaiEndpoint,
    customHeadersEnabled: endpoint.customHeaders !== null,
    customHeaders: endpoint.customHeaders ? { ...endpoint.customHeaders } : {},
    icon: `brand:${preset.brandId}`
  };
  if (first) {
    patch.modelId = first.modelId;
    patch.displayName = first.displayName;
    patch.contextWindowTokens = first.contextWindowTokens;
    patch.maxOutputTokens = first.maxOutputTokens;
  }
  if (!model.tooltip.trim()) {
    patch.tooltip = preset.name;
  }
  return patch;
}
