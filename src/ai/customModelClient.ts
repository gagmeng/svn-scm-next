"use strict";

import * as http from "http";
import * as https from "https";
import { l10n } from "vscode";
import {
  buildModelDiscoveryUrls,
  buildRequestBody,
  buildRequestHeaders,
  CustomModelInput,
  extractModelIds,
  redactSecrets,
  resolveRequestUrl
} from "./customModels";

export const DISCOVERY_TIMEOUT_MS = 30000;
export const CONNECTIVITY_TIMEOUT_MS = 45000;
export const CONNECTIVITY_PROMPT =
  "Output the numbers 1 through 120 separated by a single space. No commas, no newlines, no explanation.";

export class CustomModelCancelledError extends Error {
  readonly code = "cancelled";
  constructor() {
    super(l10n.t("Operation cancelled."));
    this.name = "AbortError";
  }
}

export class CustomModelHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "CustomModelHttpError";
  }
}

function formatTimeoutSeconds(timeoutMs: number): number {
  return Math.max(1, Math.round(timeoutMs / 1000));
}

function connectionClosedError(): Error {
  return new Error(
    l10n.t("Connection closed before the response was complete.")
  );
}

export interface ModelConnectivityResult {
  durationMs: number;
  firstValidResponseMs: number | null;
  outputTokens: number;
  tokensPerSecond: number;
  tokensEstimated: boolean;
  output: string;
}

interface HttpStreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  res: http.IncomingMessage;
}

function secretsOf(model: CustomModelInput): string[] {
  const secrets = [model.apiKey];
  for (const [name, value] of Object.entries(model.customHeaders)) {
    if (
      name.toLowerCase() === "authorization" ||
      name.toLowerCase() === "x-api-key" ||
      name.toLowerCase() === "api-key" ||
      name.toLowerCase() === "proxy-authorization"
    ) {
      secrets.push(value);
    }
  }
  return secrets;
}

function openRequest(
  url: string,
  options: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<HttpStreamResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(
        new Error(
          l10n.t("Server address or full request URL is not a valid URL.")
        )
      );
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error(l10n.t("Request URL must use http or https.")));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      reject(error);
    };
    const onAbort = () => {
      req.destroy();
      finishReject(new CustomModelCancelledError());
    };
    const requestHeaders = { ...options.headers };
    if (options.body !== undefined) {
      const hasFraming = Object.keys(requestHeaders).some(key => {
        const lower = key.toLowerCase();
        return lower === "content-length" || lower === "transfer-encoding";
      });
      if (!hasFraming) {
        requestHeaders["content-length"] = String(
          Buffer.byteLength(options.body, "utf8")
        );
      }
    }
    const req = transport.request(
      parsed,
      {
        method: options.method,
        headers: requestHeaders
      },
      res => {
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, res });
      }
    );
    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy();
        finishReject(new CustomModelCancelledError());
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      req.destroy();
      finishReject(
        new Error(
          l10n.t(
            "Request timed out after {0} seconds.",
            formatTimeoutSeconds(options.timeoutMs)
          )
        )
      );
    }, options.timeoutMs);
    req.on("error", error => finishReject(error));
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface ReadAllOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function readAll(
  res: http.IncomingMessage,
  options: ReadAllOptions = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      settle();
    };
    const onAbort = () => {
      finish(() => reject(new CustomModelCancelledError()));
      res.destroy();
    };
    res.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    res.on("end", () =>
      finish(() => resolve(Buffer.concat(chunks).toString("utf8")))
    );
    res.on("error", error => finish(() => reject(error)));
    res.on("aborted", () =>
      finish(() =>
        reject(
          options.signal?.aborted
            ? new CustomModelCancelledError()
            : connectionClosedError()
        )
      )
    );
    res.on("close", () => {
      if (!res.complete) {
        finish(() =>
          reject(
            options.signal?.aborted
              ? new CustomModelCancelledError()
              : connectionClosedError()
          )
        );
      }
    });
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              l10n.t(
                "Request timed out after {0} seconds.",
                formatTimeoutSeconds(options.timeoutMs ?? 0)
              )
            )
          )
        );
        res.destroy();
      }, options.timeoutMs);
    }
  });
}

function friendlyNetworkError(error: unknown, model: CustomModelInput): Error {
  const raw = error instanceof Error ? error.message : String(error);
  return new Error(redactSecrets(raw, secretsOf(model)));
}

async function readErrorMessage(
  res: http.IncomingMessage,
  status: number,
  model: CustomModelInput
): Promise<string> {
  let body = "";
  try {
    body = await readAll(res);
  } catch {
    body = "";
  }
  let message = body.trim();
  try {
    const parsed = JSON.parse(body);
    const candidate =
      parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? undefined;
    if (typeof candidate === "string" && candidate.trim()) {
      message = candidate.trim();
    }
  } catch {
    // 保留原始文本。
  }
  if (message.length > 500) {
    message = `${message.slice(0, 500)}…`;
  }
  const detail = message ? `: ${message}` : "";
  return redactSecrets(`HTTP ${status}${detail}`, secretsOf(model));
}

function discoveryHeaders(
  model: CustomModelInput,
  includeAuth: boolean
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (includeAuth && model.apiKey) {
    if (model.type === "anthropic") {
      headers["x-api-key"] = model.apiKey;
    } else {
      headers["authorization"] = `Bearer ${model.apiKey}`;
    }
  }
  if (model.type === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
  }
  if (model.customHeadersEnabled) {
    for (const [name, value] of Object.entries(model.customHeaders)) {
      const lower = name.toLowerCase();
      if (
        lower === "authorization" ||
        lower === "x-api-key" ||
        lower === "api-key" ||
        lower === "proxy-authorization" ||
        lower === "user-agent" ||
        lower === "content-type" ||
        lower === "accept"
      ) {
        continue;
      }
      headers[name] = value;
    }
  }
  return headers;
}

function appendQuery(url: string, query: Record<string, string>): string {
  const parsed = new URL(url);
  for (const [key, value] of Object.entries(query)) {
    parsed.searchParams.set(key, value);
  }
  return parsed.toString();
}

async function fetchDiscoveredAt(
  model: CustomModelInput,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string[]> {
  if (model.type === "anthropic") {
    return fetchAnthropicModels(model, url, timeoutMs, signal);
  }
  const response = await openRequest(url, {
    method: "GET",
    headers: discoveryHeaders(model, true),
    timeoutMs,
    signal
  });
  if (response.status < 200 || response.status >= 300) {
    throw new CustomModelHttpError(
      response.status,
      await readErrorMessage(response.res, response.status, model)
    );
  }
  const text = await readAll(response.res, { signal, timeoutMs });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(l10n.t("Model service returned an invalid JSON response."));
  }
  return extractModelIds(body);
}

async function fetchAnthropicModels(
  model: CustomModelInput,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string[]> {
  const found = new Set<string>();
  let afterId: string | undefined;
  for (let page = 0; page < 20; page++) {
    const query: Record<string, string> = { limit: "100" };
    if (afterId) {
      query.after_id = afterId;
    }
    const response = await openRequest(appendQuery(url, query), {
      method: "GET",
      headers: discoveryHeaders(model, true),
      timeoutMs,
      signal
    });
    if (response.status < 200 || response.status >= 300) {
      throw new CustomModelHttpError(
        response.status,
        await readErrorMessage(response.res, response.status, model)
      );
    }
    const text = await readAll(response.res, { signal, timeoutMs });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(
        l10n.t("Model service returned an invalid JSON response.")
      );
    }
    for (const id of extractModelIds(body)) {
      found.add(id);
    }
    const record =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (record.has_more !== true) {
      break;
    }
    if (typeof record.last_id !== "string" || !record.last_id) {
      throw new Error(
        l10n.t(
          "Anthropic model response is missing the last_id for pagination."
        )
      );
    }
    afterId = record.last_id;
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** 请求 /models 接口并返回发现到的模型 ID 列表。 */
export async function discoverModels(
  model: CustomModelInput,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string[]> {
  const urls = buildModelDiscoveryUrls(model.type, model.baseUrl);
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  let lastError: unknown;
  for (const url of urls) {
    try {
      return await fetchDiscoveredAt(model, url, timeoutMs, options.signal);
    } catch (error) {
      if (error instanceof CustomModelCancelledError) {
        throw error;
      }
      lastError = error;
    }
  }
  if (lastError instanceof CustomModelHttpError) {
    throw new Error(lastError.message);
  }
  throw friendlyNetworkError(
    lastError ?? new Error(l10n.t("No model discovery URL available.")),
    model
  );
}

export class SseDecoder {
  private buffer = "";
  /** 上一块末尾是否为未配对的 CR，需与下一块开头的 LF 合并。 */
  private pendingCr = false;

  /** 传入文本块，返回其中完整的 SSE 事件数据。 */
  push(chunk: string): Array<{ event: string; data: string }> {
    let text = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (text.startsWith("\n")) {
        text = text.slice(1);
      }
      this.buffer += "\n";
    }
    if (text.endsWith("\r")) {
      this.pendingCr = true;
      text = text.slice(0, -1);
    }
    this.buffer += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    return this.drain();
  }

  private drain(): Array<{ event: string; data: string }> {
    const events: Array<{ event: string; data: string }> = [];
    let index: number;
    while ((index = this.buffer.indexOf("\n\n")) !== -1) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const parsed = SseDecoder.parseBlock(raw);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  flush(): Array<{ event: string; data: string }> {
    if (this.pendingCr) {
      this.pendingCr = false;
      this.buffer += "\n";
    }
    const events = this.drain();
    const raw = this.buffer;
    this.buffer = "";
    if (raw.trim()) {
      const parsed = SseDecoder.parseBlock(raw);
      if (parsed) events.push(parsed);
    }
    return events;
  }

  private static parseBlock(
    raw: string
  ): { event: string; data: string } | null {
    let event = "";
    const data: string[] = [];
    for (const line of raw.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      }
    }
    if (data.length === 0) return null;
    return { event, data: data.join("\n") };
  }
}

export interface ParsedProviderEvent {
  textDelta?: string;
  outputTokens?: number;
  done?: boolean;
  error?: string;
}

/** 解析单个 SSE 事件，返回文本增量、token 用量、完成标记或错误。 */
export function parseProviderEvent(
  model: CustomModelInput,
  event: { event: string; data: string }
): ParsedProviderEvent {
  const data = event.data.trim();
  if (!data || data === "[DONE]") {
    return { done: data === "[DONE]" };
  }
  let value: any;
  try {
    value = JSON.parse(data);
  } catch {
    return {};
  }
  if (model.type === "anthropic") {
    const kind = value?.type ?? event.event;
    if (kind === "error" || event.event === "error") {
      return {
        error:
          errorMessageFrom(value) ?? l10n.t("Model service returned an error.")
      };
    }
    if (kind === "message_stop") {
      return { done: true };
    }
    if (kind === "content_block_delta" && value?.delta?.type === "text_delta") {
      return {
        textDelta:
          typeof value.delta.text === "string" ? value.delta.text : undefined
      };
    }
    if (kind === "message_delta" && value?.usage?.output_tokens) {
      return { outputTokens: Number(value.usage.output_tokens) || undefined };
    }
    return {};
  }
  if (model.openaiEndpoint === "/v1/chat/completions") {
    if (value?.error) {
      return {
        error:
          errorMessageFrom(value) ?? l10n.t("Model service returned an error.")
      };
    }
    const usageTokens = value?.usage?.completion_tokens;
    const content = value?.choices?.[0]?.delta?.content;
    const parsedResult: ParsedProviderEvent = {};
    if (typeof content === "string" && content.length > 0) {
      parsedResult.textDelta = content;
    }
    if (typeof usageTokens === "number" && usageTokens > 0) {
      parsedResult.outputTokens = usageTokens;
    }
    return parsedResult;
  }
  // OpenAI Responses
  const kind = value?.type ?? event.event;
  if (kind === "error" || kind === "response.failed" || value?.error) {
    return {
      error:
        errorMessageFrom(value) ?? l10n.t("Model service returned an error.")
    };
  }
  if (
    kind === "response.output_text.delta" &&
    typeof value?.delta === "string"
  ) {
    return { textDelta: value.delta };
  }
  if (kind === "response.output_text.done" && typeof value?.text === "string") {
    return { textDelta: "" };
  }
  if (kind === "response.completed") {
    const tokens = value?.response?.usage?.output_tokens;
    return {
      done: true,
      outputTokens:
        typeof tokens === "number" && tokens > 0 ? tokens : undefined
    };
  }
  return {};
}

function errorMessageFrom(value: any): string | undefined {
  const candidate =
    value?.message ??
    value?.error?.message ??
    value?.response?.error?.message ??
    (typeof value?.error === "string" ? value.error : undefined) ??
    (typeof value?.response?.error === "string"
      ? value.response.error
      : undefined);
  return typeof candidate === "string" && candidate.trim()
    ? candidate.trim()
    : undefined;
}

/** 兼容服务端忽略 stream 参数、直接返回完整 JSON 的情况。 */
function parseNonStreamingJson(
  model: CustomModelInput,
  raw: string
): { text?: string; outputTokens?: number; error?: string } {
  let value: any;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(l10n.t("Model service returned an invalid JSON response."));
  }
  if (value?.error) {
    return {
      error:
        errorMessageFrom(value) ?? l10n.t("Model service returned an error.")
    };
  }
  if (model.type === "anthropic") {
    const parts = Array.isArray(value?.content) ? value.content : [];
    const text = parts
      .filter(
        (part: any) => part?.type === "text" && typeof part.text === "string"
      )
      .map((part: any) => part.text)
      .join("");
    const tokens = value?.usage?.output_tokens;
    return {
      text,
      outputTokens:
        typeof tokens === "number" && tokens > 0 ? tokens : undefined
    };
  }
  if (model.openaiEndpoint === "/v1/chat/completions") {
    const text = value?.choices?.[0]?.message?.content;
    const tokens = value?.usage?.completion_tokens;
    return {
      text: typeof text === "string" ? text : undefined,
      outputTokens:
        typeof tokens === "number" && tokens > 0 ? tokens : undefined
    };
  }
  let text: string | undefined;
  if (typeof value?.output_text === "string") {
    text = value.output_text;
  } else if (Array.isArray(value?.output)) {
    for (const item of value.output) {
      if (Array.isArray(item?.content)) {
        for (const part of item.content) {
          if (part?.type === "output_text" && typeof part.text === "string") {
            text = (text ?? "") + part.text;
          }
        }
      }
    }
  }
  const tokens = value?.usage?.output_tokens;
  return {
    text,
    outputTokens: typeof tokens === "number" && tokens > 0 ? tokens : undefined
  };
}

function estimateOutputTokens(output: string): number {
  const words = output.trim().split(/\s+/).filter(Boolean).length;
  if (words > 0) return words;
  if (!output) return 0;
  return Math.ceil(Array.from(output).length / 4);
}

export interface StreamOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onChunk?: (text: string, accumulated: string) => void;
}

export interface StreamResult {
  text: string;
  outputTokens: number | null;
  firstValidResponseMs: number | null;
  durationMs: number;
}

/**
 * 发送流式请求并按协议解析文本增量。`timeoutMs` 仅用于连通性测试的整体超时；
 * 日常生成只依赖取消信号。
 */
export async function streamModelText(
  model: CustomModelInput,
  prompt: string | readonly { role: "user" | "assistant"; content: string }[],
  options: StreamOptions = {}
): Promise<StreamResult> {
  const started = Date.now();
  const url = resolveRequestUrl(model);
  const body = buildRequestBody(model, prompt, true);
  const headers = buildRequestHeaders(model, true);
  const timeoutMs = options.timeoutMs ?? 0;
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new CustomModelCancelledError();
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let timeoutTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  if (timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  try {
    const response = await openRequest(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      timeoutMs: timeoutMs > 0 ? timeoutMs : 10 * 60 * 1000,
      signal: controller.signal
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        await readErrorMessage(response.res, response.status, model)
      );
    }
    const decoder = new SseDecoder();
    let output = "";
    let outputTokens: number | null = null;
    let firstValidResponseMs: number | null = null;
    let sawTerminal = false;
    let streamError: string | undefined;
    const contentType = String(
      response.headers["content-type"] ?? ""
    ).toLowerCase();
    const isJsonResponse =
      contentType.includes("application/json") &&
      !contentType.includes("text/event-stream");

    const consume = (events: Array<{ event: string; data: string }>) => {
      for (const event of events) {
        const parsed = parseProviderEvent(model, event);
        if (parsed.error) {
          streamError = parsed.error;
          return;
        }
        if (
          typeof parsed.textDelta === "string" &&
          parsed.textDelta.length > 0
        ) {
          if (firstValidResponseMs === null) {
            firstValidResponseMs = Date.now() - started;
          }
          output += parsed.textDelta;
          if (options.onChunk) {
            options.onChunk(parsed.textDelta, output);
          }
        }
        if (typeof parsed.outputTokens === "number") {
          outputTokens = Math.max(outputTokens ?? 0, parsed.outputTokens);
        }
        if (parsed.done) {
          sawTerminal = true;
        }
      }
    };

    // 流读取阶段同样需要响应取消与超时：请求头阶段结束后 openRequest 的
    // 监听已解除，这里直接销毁响应流以触发 aborted/error。
    const abortStream = () => {
      response.res.destroy();
    };
    if (controller.signal.aborted) {
      abortStream();
    } else {
      controller.signal.addEventListener("abort", abortStream, { once: true });
    }

    try {
      if (isJsonResponse) {
        const raw = await readAll(response.res, {
          signal: controller.signal,
          timeoutMs: timeoutMs > 0 ? timeoutMs : undefined
        });
        const completedJson = parseNonStreamingJson(model, raw);
        if (completedJson.error) {
          throw new Error(redactSecrets(completedJson.error, secretsOf(model)));
        }
        if (completedJson.text) {
          output = completedJson.text;
          firstValidResponseMs = Date.now() - started;
          if (options.onChunk) {
            options.onChunk(output, output);
          }
        }
        outputTokens = completedJson.outputTokens ?? null;
        sawTerminal = true;
      } else {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (settle: () => void) => {
            if (settled) return;
            settled = true;
            settle();
          };
          response.res.setEncoding("utf8");
          response.res.on("data", (chunk: string) => {
            consume(decoder.push(chunk));
            const dataError = streamError;
            if (dataError) {
              // 先以服务端错误结束 Promise，再销毁响应流；否则 destroy 触发的
              // aborted 事件会先把取消错误作为最终结果。
              finish(() =>
                reject(new Error(redactSecrets(dataError, secretsOf(model))))
              );
              response.res.destroy();
            }
          });
          response.res.on("end", () => {
            consume(decoder.flush());
            const finalError = streamError;
            if (finalError) {
              finish(() =>
                reject(new Error(redactSecrets(finalError, secretsOf(model))))
              );
            } else {
              finish(resolve);
            }
          });
          response.res.on("error", error => {
            if (controller.signal.aborted) {
              finish(() =>
                reject(
                  timedOut
                    ? new Error(
                        l10n.t(
                          "Model connectivity test timed out after {0} seconds.",
                          formatTimeoutSeconds(timeoutMs)
                        )
                      )
                    : new CustomModelCancelledError()
                )
              );
            } else {
              finish(() => reject(error));
            }
          });
          response.res.on("aborted", () => {
            finish(() =>
              reject(
                timedOut
                  ? new Error(
                      l10n.t(
                        "Model connectivity test timed out after {0} seconds.",
                        formatTimeoutSeconds(timeoutMs)
                      )
                    )
                  : controller.signal.aborted
                    ? new CustomModelCancelledError()
                    : connectionClosedError()
              )
            );
          });
          response.res.on("close", () => {
            if (!response.res.complete && !settled) {
              finish(() =>
                reject(
                  timedOut
                    ? new Error(
                        l10n.t(
                          "Model connectivity test timed out after {0} seconds.",
                          formatTimeoutSeconds(timeoutMs)
                        )
                      )
                    : controller.signal.aborted
                      ? new CustomModelCancelledError()
                      : connectionClosedError()
                )
              );
            }
          });
        });
      }
    } finally {
      controller.signal.removeEventListener("abort", abortStream);
    }

    const durationMs = Date.now() - started;
    if (timeoutMs > 0 && !sawTerminal) {
      throw new Error(
        l10n.t(
          "Provider stream ended without completion during connectivity test."
        )
      );
    }
    return { text: output, outputTokens, firstValidResponseMs, durationMs };
  } catch (error) {
    if (timedOut) {
      throw new Error(
        l10n.t(
          "Model connectivity test timed out after {0} seconds.",
          formatTimeoutSeconds(timeoutMs)
        )
      );
    }
    if (error instanceof CustomModelCancelledError) {
      throw error;
    }
    if (
      externalSignal?.aborted &&
      error instanceof Error &&
      (error.name === "AbortError" ||
        /aborted|socket hang up/i.test(error.message))
    ) {
      throw new CustomModelCancelledError();
    }
    if (
      error instanceof Error &&
      (error.name === "AbortError" ||
        /aborted|socket hang up/i.test(error.message))
    ) {
      // 非用户取消引起的连接中断：按网络错误上报，避免被上层当成取消静默吞掉。
      throw friendlyNetworkError(connectionClosedError(), model);
    }
    if (
      error instanceof Error &&
      (error.message.startsWith("HTTP ") ||
        error.name === "CustomModelHttpError")
    ) {
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("Model ")) {
      throw error;
    }
    throw friendlyNetworkError(error, model);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/** 连通性测试：发送固定提示词并统计首字延迟、耗时与速度。 */
export async function testModelConnection(
  model: CustomModelInput,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<ModelConnectivityResult> {
  const timeoutMs = options.timeoutMs ?? CONNECTIVITY_TIMEOUT_MS;
  const result = await streamModelText(model, CONNECTIVITY_PROMPT, {
    signal: options.signal,
    timeoutMs
  });
  const output = result.text.trim();
  if (result.firstValidResponseMs === null || !output) {
    throw new Error(
      l10n.t("Model connectivity test received no valid response.")
    );
  }
  const tokensEstimated = result.outputTokens === null;
  const outputTokens = result.outputTokens ?? estimateOutputTokens(output);
  const elapsedSeconds = Math.max(result.durationMs, 1) / 1000;
  return {
    durationMs: result.durationMs,
    firstValidResponseMs: result.firstValidResponseMs,
    outputTokens,
    tokensPerSecond: outputTokens / elapsedSeconds,
    tokensEstimated,
    output
  };
}
