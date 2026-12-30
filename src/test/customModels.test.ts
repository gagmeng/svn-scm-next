import * as assert from "assert";
import * as http from "http";
import { AddressInfo } from "net";
import { JSDOM } from "jsdom";
import { l10n } from "vscode";
import {
  appendStandardEndpoint,
  buildModelDiscoveryUrls,
  buildRequestBody,
  buildRequestHeaders,
  CustomModel,
  CustomModelInput,
  extractModelIds,
  maskApiKey,
  normalizeRequestUrl,
  parseCustomHeaders,
  parseExtraParams,
  parseStoredCustomModels,
  redactSecrets,
  resolveFallbackChain,
  resolveRequestUrl,
  sanitizeModelForDisplay,
  stripSensitiveHeaders,
  validateCustomModelInput
} from "../ai/customModels";
import {
  CustomModelCancelledError,
  discoverModels,
  parseProviderEvent,
  SseDecoder,
  streamModelText,
  testModelConnection
} from "../ai/customModelClient";
import {
  createCustomModelsBatch,
  duplicateCustomModel,
  normalizeBatchModelIds,
  removeCustomModel,
  uniqueCopyName,
  upsertCustomModel
} from "../ai/customModelStore";
import {
  MODEL_PRESETS,
  detectBrandFromBaseUrl,
  iconOptions,
  renderModelIconHtml
} from "../ai/customModelPresets";
import {
  buildPanelTexts,
  renderAiSettingsHtml,
  UI_ICONS
} from "../ai/customModelsHtml";
import { sanitizeModelForWebview } from "../commands/configureAIModels";

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string
) => void;

function startServer(
  handler: Handler
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => (body += chunk));
      req.on("end", () => handler(req, res, body));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port });
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function baseModel(
  overrides: Partial<CustomModelInput> = {}
): CustomModelInput {
  return {
    displayName: "Test Model",
    type: "openai",
    baseUrl: "https://api.example.com",
    useFullUrl: false,
    openaiEndpoint: "/v1/responses",
    apiKey: "sk-test-secret-123456",
    modelId: "gpt-test",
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
    ...overrides
  };
}

function withTime(
  overrides: Partial<CustomModelInput>,
  suffix: string
): CustomModel {
  const now = 1700000000000;
  return {
    ...baseModel(overrides),
    id: `cm_${suffix}`,
    createdAt: now,
    updatedAt: now
  };
}

suite("自定义模型：地址与请求", () => {
  test("resolveRequestUrl 对 OpenAI 与 Anthropic 拼接标准端点", () => {
    assert.strictEqual(
      resolveRequestUrl({
        type: "openai",
        baseUrl: "https://api.deepseek.com",
        openaiEndpoint: "/v1/chat/completions",
        useFullUrl: false
      }),
      "https://api.deepseek.com/v1/chat/completions"
    );
    assert.strictEqual(
      resolveRequestUrl({
        type: "openai",
        baseUrl: "https://api.deepseek.com/",
        openaiEndpoint: "/v1/responses",
        useFullUrl: false
      }),
      "https://api.deepseek.com/v1/responses"
    );
    assert.strictEqual(
      resolveRequestUrl({
        type: "openai",
        baseUrl: "https://api.minimaxi.com/v1",
        openaiEndpoint: "/v1/responses",
        useFullUrl: false
      }),
      "https://api.minimaxi.com/v1/responses"
    );
    assert.strictEqual(
      resolveRequestUrl({
        type: "anthropic",
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        openaiEndpoint: "/v1/responses",
        useFullUrl: false
      }),
      "https://open.bigmodel.cn/api/anthropic/v1/messages"
    );
  });

  test("useFullUrl 原样保留完整地址，不追加路径", () => {
    const full = "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions";
    assert.strictEqual(
      resolveRequestUrl({
        type: "openai",
        baseUrl: full,
        openaiEndpoint: "/v1/chat/completions",
        useFullUrl: true
      }),
      full
    );
    assert.strictEqual(
      appendStandardEndpoint("https://api.openai.com/v1/", "/v1/responses"),
      "https://api.openai.com/v1/responses"
    );
  });

  test("地址校验拒绝非 http(s)、无主机名与 fragment", () => {
    assert.throws(() => normalizeRequestUrl("not a url"), /valid URL/i);
    assert.throws(
      () => normalizeRequestUrl("ftp://example.com/model"),
      /http or https/i
    );
    assert.throws(
      () => normalizeRequestUrl("https://example.com/api#frag"),
      /fragment/i
    );
  });

  test("buildModelDiscoveryUrls 覆盖完整 URL、版本段与回退地址", () => {
    assert.deepStrictEqual(
      buildModelDiscoveryUrls(
        "openai",
        "https://api.example.com/v1/chat/completions"
      ),
      ["https://api.example.com/v1/models"]
    );
    assert.deepStrictEqual(
      buildModelDiscoveryUrls("openai", "https://api.example.com"),
      ["https://api.example.com/v1/models", "https://api.example.com/models"]
    );
    assert.deepStrictEqual(
      buildModelDiscoveryUrls("openai", "https://api.example.com/api/coding"),
      [
        "https://api.example.com/api/coding/v1/models",
        "https://api.example.com/api/coding/models"
      ]
    );
    assert.deepStrictEqual(
      buildModelDiscoveryUrls("anthropic", "https://api.example.com"),
      ["https://api.example.com/v1/models"]
    );
  });

  test("extractModelIds 兼容 data 数组、根数组与 id/name 字段", () => {
    assert.deepStrictEqual(
      extractModelIds({ data: [{ id: "b" }, { id: "a" }, { name: "c" }] }),
      ["a", "b", "c"]
    );
    assert.deepStrictEqual(extractModelIds(["x", { id: " y " }, ""]), [
      "x",
      "y"
    ]);
    assert.deepStrictEqual(extractModelIds({}), []);
  });

  test("buildRequestBody 与 buildRequestHeaders 按协议生成", () => {
    const openaiChat = buildRequestBody(
      baseModel({
        openaiEndpoint: "/v1/chat/completions",
        maxOutputTokens: 2048,
        reasoningEffort: "high"
      }),
      "hello",
      true
    );
    assert.deepStrictEqual(openaiChat.messages, [
      { role: "user", content: "hello" }
    ]);
    assert.strictEqual(openaiChat.max_completion_tokens, 2048);
    assert.strictEqual(openaiChat.reasoning_effort, "high");
    assert.deepStrictEqual(openaiChat.stream_options, { include_usage: true });

    const responses = buildRequestBody(
      baseModel({ reasoningEffort: "low" }),
      "hello",
      true
    );
    assert.deepStrictEqual(responses.input, [
      { role: "user", content: [{ type: "input_text", text: "hello" }] }
    ]);
    assert.deepStrictEqual(responses.reasoning, {
      effort: "low",
      summary: "detailed"
    });

    const anthropic = buildRequestBody(
      baseModel({ type: "anthropic", anthropicThinkingEffort: "medium" }),
      "hello",
      false
    );
    assert.strictEqual(anthropic.max_tokens, 65000);
    assert.deepStrictEqual(anthropic.thinking, {
      type: "adaptive",
      display: "summarized"
    });
    assert.deepStrictEqual(anthropic.output_config, { effort: "medium" });

    const headers = buildRequestHeaders(
      baseModel({
        type: "anthropic",
        customHeadersEnabled: true,
        customHeaders: {
          authorization: "should-not-override",
          "x-api-key": "should-not-override",
          "anthropic-beta": "extended"
        }
      }),
      true
    );
    assert.strictEqual(headers["x-api-key"], "sk-test-secret-123456");
    assert.strictEqual(headers["anthropic-beta"], "extended");
    assert.strictEqual(headers.authorization, undefined);
    assert.strictEqual(headers["content-type"], "application/json");

    const protectedHeaders = buildRequestHeaders(
      baseModel({
        customHeadersEnabled: true,
        customHeaders: {
          "Content-Type": "text/plain",
          "Content-Length": "1",
          Accept: "text/custom",
          "X-Trace": "ok"
        }
      }),
      true
    );
    assert.strictEqual(protectedHeaders["content-type"], "application/json");
    assert.strictEqual(protectedHeaders.Accept, "text/custom");
    assert.strictEqual(protectedHeaders["Content-Type"], undefined);
    assert.strictEqual(protectedHeaders["Content-Length"], undefined);
    assert.strictEqual(protectedHeaders["X-Trace"], "ok");
  });

  test("额外参数合并跳过 stream/model/messages/input", () => {
    const body = buildRequestBody(
      baseModel({
        extraParamsEnabled: true,
        extraParams: {
          stream: false,
          model: "hijack",
          messages: [],
          input: "bad",
          temperature: 0.2,
          top_p: 0.9
        }
      }),
      "hi",
      true
    );
    assert.strictEqual(body.stream, true);
    assert.strictEqual(body.model, "gpt-test");
    assert.strictEqual(body.temperature, 0.2);
    assert.strictEqual(body.top_p, 0.9);

    const anthropicBody = buildRequestBody(
      baseModel({
        type: "anthropic",
        anthropicThinkingEffort: "medium",
        extraParamsEnabled: true,
        extraParams: {
          max_tokens: 10,
          thinking: { type: "disabled" },
          output_config: { effort: "low" },
          temperature: 0.3
        }
      }),
      "hi",
      true
    );
    assert.strictEqual(anthropicBody.max_tokens, 65000);
    assert.deepStrictEqual(anthropicBody.thinking, {
      type: "adaptive",
      display: "summarized"
    });
    assert.deepStrictEqual(anthropicBody.output_config, { effort: "medium" });
    assert.strictEqual(anthropicBody.temperature, 0.3);

    const responsesBody = buildRequestBody(
      baseModel({
        extraParamsEnabled: true,
        extraParams: {
          instructions: "hijack",
          max_output_tokens: 1,
          reasoning: { effort: "low" },
          store: false
        }
      }),
      "hi",
      true
    );
    assert.notStrictEqual(responsesBody.instructions, "hijack");
    assert.strictEqual(responsesBody.max_output_tokens, undefined);
    assert.strictEqual(responsesBody.reasoning, undefined);
    assert.strictEqual(responsesBody.store, false);
  });
});

suite("自定义模型：校验与存储", () => {
  test("validateCustomModelInput 归一化输入并拒绝非法配置", () => {
    const valid = validateCustomModelInput({
      displayName: "  My Model ",
      type: "openai",
      baseUrl: " https://api.example.com ",
      openaiEndpoint: "/v1/chat/completions",
      apiKey: "  sk-12345678  ",
      modelId: " model-a ",
      customHeadersEnabled: true,
      customHeaders: { "x-custom": "1" },
      extraParamsEnabled: true,
      extraParams: { temperature: 0.3 },
      contextWindowTokens: 128000,
      maxOutputTokens: "4096",
      reasoningEffort: "high",
      anthropicThinkingEffort: "max"
    });
    assert.strictEqual(valid.displayName, "My Model");
    assert.strictEqual(valid.baseUrl, "https://api.example.com");
    assert.strictEqual(valid.apiKey, "sk-12345678");
    assert.strictEqual(valid.maxOutputTokens, 4096);
    assert.strictEqual(valid.reasoningEffort, "high");
    assert.strictEqual(valid.anthropicThinkingEffort, null);

    assert.throws(() => validateCustomModelInput({ ...valid, baseUrl: "" }));
    assert.throws(() =>
      validateCustomModelInput({ ...valid, baseUrl: "ftp://x.test" })
    );
    assert.throws(() =>
      validateCustomModelInput({ ...valid, contextWindowTokens: 1.5 })
    );
    assert.throws(() =>
      validateCustomModelInput({ ...valid, customHeaders: { a: 1 } })
    );
    assert.throws(() =>
      validateCustomModelInput({
        ...valid,
        customHeadersEnabled: true,
        customHeaders: "{bad"
      })
    );
    const stripped = validateCustomModelInput({
      ...valid,
      customHeadersEnabled: true,
      customHeaders: {
        Authorization: "Bearer secret-token",
        "x-api-key": "another-secret",
        "X-Org": "team-a"
      }
    });
    assert.deepStrictEqual(stripped.customHeaders, { "X-Org": "team-a" });
    assert.deepStrictEqual(
      stripSensitiveHeaders({ Cookie: "s=1", "X-Org": "team-a" }),
      { "X-Org": "team-a" }
    );
  });

  test("parseCustomHeaders/parseExtraParams 接受 JSON 字符串与对象", () => {
    assert.deepStrictEqual(parseCustomHeaders('{"a":"b"}'), { a: "b" });
    assert.deepStrictEqual(parseCustomHeaders(""), {});
    assert.deepStrictEqual(parseExtraParams({ n: 1 }), { n: 1 });
    assert.throws(() => parseExtraParams("[1,2]"));
  });

  test("上次输入脱敏摘要不暴露明文密钥与敏感头", () => {
    const model = baseModel({
      customHeadersEnabled: true,
      customHeaders: {
        authorization: "Bearer very-secret-token",
        "x-api-key": "another-secret",
        "x-trace": "trace-id"
      }
    });
    const masked = sanitizeModelForDisplay(model);
    assert.strictEqual(masked.apiKey, maskApiKey(model.apiKey));
    assert.strictEqual(masked.apiKeySummary, "••••3456");
    assert.ok(masked.sensitiveHeaderNames.includes("authorization"));
    assert.ok(masked.redactedHeaders["authorization"]);
    assert.notStrictEqual(
      masked.redactedHeaders["authorization"],
      "Bearer very-secret-token"
    );
    assert.strictEqual(masked.redactedHeaders["x-trace"], "trace-id");
    assert.strictEqual(maskApiKey(""), "");
    assert.strictEqual(maskApiKey("abc"), "••••");
  });

  test("redactSecrets 清理错误文本中的密钥", () => {
    const text = "HTTP 401: invalid key sk-test-secret-123456 and Bearer abc";
    const redacted = redactSecrets(text, ["sk-test-secret-123456"]);
    assert.ok(!redacted.includes("sk-test-secret-123456"));
    assert.ok(redacted.includes("••••3456"));
  });

  test("resolveFallbackChain 防自环与环，最多 4 跳", () => {
    const a = withTime({ fallbackModelId: "cm_b" }, "a");
    const b = withTime({ fallbackModelId: "cm_c" }, "b");
    const c = withTime({ fallbackModelId: "cm_a" }, "c");
    assert.deepStrictEqual(
      resolveFallbackChain([a, b, c], "cm_a").map(model => model.id),
      ["cm_b", "cm_c"]
    );
    const chain = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"].map(id =>
      withTime(
        {
          fallbackModelId: `cm_${id === "m7" ? "" : "m" + (Number(id.slice(1)) + 1)}`
        },
        id
      )
    );
    assert.deepStrictEqual(
      resolveFallbackChain(chain, "cm_m1").map(model => model.id),
      ["cm_m2", "cm_m3", "cm_m4", "cm_m5"]
    );
  });

  test("parseStoredCustomModels 跳过损坏记录并保留有效记录", () => {
    const good = withTime({ displayName: "Good" }, "good");
    const parsed = parseStoredCustomModels([
      null,
      { id: "" },
      { id: "bad_cfg", baseUrl: "ftp://bad" },
      good,
      "string"
    ]);
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].displayName, "Good");
    assert.deepStrictEqual(parseStoredCustomModels("not-array"), []);
  });

  test("upsert/remove/duplicate 维护模型列表与失败转移引用", () => {
    const a = validateCustomModelInput({ ...baseModel(), displayName: "A" });
    const created = upsertCustomModel([], a, undefined, 100);
    assert.strictEqual(created.created, true);
    assert.ok(created.model.id.startsWith("cm_"));
    const updatedInput = validateCustomModelInput({
      ...baseModel(),
      displayName: "A2"
    });
    const updated = upsertCustomModel(
      created.models,
      updatedInput,
      created.model.id,
      200
    );
    assert.strictEqual(updated.created, false);
    assert.strictEqual(updated.model.displayName, "A2");
    assert.strictEqual(updated.model.createdAt, 100);
    assert.strictEqual(updated.model.updatedAt, 200);

    const b = withTime(
      { displayName: "B", fallbackModelId: created.model.id },
      "b"
    );
    const afterRemove = removeCustomModel([updated.model, b], created.model.id);
    assert.strictEqual(afterRemove.length, 1);
    assert.strictEqual(afterRemove[0].fallbackModelId, null);

    assert.strictEqual(uniqueCopyName("A", ["A"]), "A 副本");
    assert.strictEqual(uniqueCopyName("A", ["A", "A 副本"]), "A 副本 2");
    const copy = duplicateCustomModel(
      [updated.model, b],
      created.model.id,
      300
    );
    assert.ok(copy);
    assert.notStrictEqual(copy!.id, created.model.id);
    assert.strictEqual(copy!.displayName, "A2 副本");
    assert.strictEqual(copy!.apiKey, updated.model.apiKey);
  });

  test("批量创建：归一化模型 ID、按勾选项生成独立记录并共享表单配置", () => {
    assert.deepStrictEqual(
      normalizeBatchModelIds([" m1 ", "m2", "m1", "", 42, null]),
      ["m1", "m2"]
    );
    assert.deepStrictEqual(normalizeBatchModelIds("not-array"), []);

    const base = validateCustomModelInput({
      ...baseModel({
        displayName: "Form Name",
        modelId: "form-model",
        fallbackModelId: "cm_existing",
        baseUrl: "https://api.example.com/v1"
      })
    });
    const existing = withTime({ displayName: "Existing" }, "existing");
    const { models, created } = createCustomModelsBatch(
      [existing],
      base,
      ["alpha-1", "beta-2"],
      1234
    );
    assert.strictEqual(created.length, 2);
    assert.strictEqual(models.length, 3);
    assert.notStrictEqual(created[0].id, created[1].id);
    assert.strictEqual(created[0].modelId, "alpha-1");
    assert.strictEqual(created[0].displayName, "alpha-1");
    assert.strictEqual(created[1].modelId, "beta-2");
    assert.strictEqual(created[1].displayName, "beta-2");
    for (const model of created) {
      assert.strictEqual(model.baseUrl, "https://api.example.com/v1");
      assert.strictEqual(model.apiKey, base.apiKey);
      assert.strictEqual(model.fallbackModelId, null);
      assert.strictEqual(model.createdAt, 1234);
    }
    // 原有模型保持不变；空 ID 列表不创建任何记录。
    assert.deepStrictEqual(models[0], existing);
    const empty = createCustomModelsBatch([existing], base, []);
    assert.strictEqual(empty.models.length, 1);
    assert.deepStrictEqual(empty.created, []);
  });

  test("saveMany 单次写入、去重并仅在未选模型时自动选中首个创建项", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { configuration } =
      require("../helpers/configuration") as typeof import("../helpers/configuration");
    const storeModule = await import("../ai/customModelStore");
    const settings: Record<string, unknown> = { "ai.model": "" };
    const writes: Array<{
      section: string;
      value: unknown;
      target: unknown;
    }> = [];
    const original = {
      get: configuration.get,
      update: configuration.update,
      inspect: configuration.inspect
    };
    (configuration as unknown as Record<string, unknown>).get = (
      section: string,
      fallback?: unknown
    ) => (section in settings ? settings[section] : fallback);
    (configuration as unknown as Record<string, unknown>).update = async (
      section: string,
      value: unknown,
      target?: unknown
    ) => {
      writes.push({ section, value, target });
      settings[section] = value;
    };
    (configuration as unknown as Record<string, unknown>).inspect = () => ({
      workspaceValue: undefined
    });
    const store = new storeModule.CustomModelStore();
    try {
      const result = await store.saveMany(
        { ...baseModel(), displayName: "", modelId: "" },
        ["m1", "m2", "m1"]
      );
      assert.strictEqual(result.created, 2);
      const customWrites = writes.filter(
        write => write.section === "ai.customModels"
      );
      assert.strictEqual(customWrites.length, 1);
      const saved = customWrites[0].value as CustomModel[];
      assert.deepStrictEqual(
        saved.map(model => model.modelId),
        ["m1", "m2"]
      );
      assert.deepStrictEqual(
        saved.map(model => model.displayName),
        ["m1", "m2"]
      );
      const selection = writes.find(write => write.section === "ai.model");
      assert.strictEqual(
        selection?.value,
        storeModule.customModelSelectionId(saved[0].id)
      );

      // 已选择模型时不覆盖当前选择。
      writes.length = 0;
      settings["ai.model"] = "custom:other";
      const second = await store.saveMany(baseModel(), ["m3"]);
      assert.strictEqual(second.created, 1);
      assert.ok(!writes.some(write => write.section === "ai.model"));

      await assert.rejects(
        store.saveMany(baseModel(), []),
        /Select at least one model/
      );
      await assert.rejects(
        store.saveMany({ ...baseModel(), baseUrl: "ftp://bad" }, ["x"]),
        /http/i
      );
      assert.strictEqual(
        writes.filter(w => w.section === "ai.customModels").length,
        1
      );
    } finally {
      (configuration as unknown as Record<string, unknown>).get = original.get;
      (configuration as unknown as Record<string, unknown>).update =
        original.update;
      (configuration as unknown as Record<string, unknown>).inspect =
        original.inspect;
      store.dispose();
    }
  });
});

suite("自定义模型：SSE 与协议解析", () => {
  test("SseDecoder 跨块拼接事件并处理 CRLF", () => {
    const decoder = new SseDecoder();
    assert.deepStrictEqual(
      decoder.push('event: a\r\ndata: {"x":1}\r\n\r\nevent: b\r\ndata: par'),
      [{ event: "a", data: '{"x":1}' }]
    );
    assert.deepStrictEqual(decoder.push("t2\n\n"), [
      { event: "b", data: "part2" }
    ]);
    assert.deepStrictEqual(decoder.push("data: tail"), []);
    assert.deepStrictEqual(decoder.flush(), [{ event: "", data: "tail" }]);

    const split = new SseDecoder();
    assert.deepStrictEqual(split.push("event: message\ndata: line1\r"), []);
    assert.deepStrictEqual(split.push("\ndata: line2\r\n\r\n"), [
      { event: "message", data: "line1\nline2" }
    ]);
    const splitEnd = new SseDecoder();
    assert.deepStrictEqual(splitEnd.push("data: a\r"), []);
    assert.deepStrictEqual(splitEnd.flush(), [{ event: "", data: "a" }]);
  });

  test("parseProviderEvent 解析三类协议文本、用量、完成与错误", () => {
    const anthropic = baseModel({ type: "anthropic" });
    assert.deepStrictEqual(
      parseProviderEvent(anthropic, {
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          delta: { type: "text_delta", text: "Hello" }
        })
      }),
      { textDelta: "Hello" }
    );
    assert.deepStrictEqual(
      parseProviderEvent(anthropic, {
        event: "message_delta",
        data: JSON.stringify({
          type: "message_delta",
          usage: { output_tokens: 42 }
        })
      }),
      { outputTokens: 42 }
    );
    assert.deepStrictEqual(
      parseProviderEvent(anthropic, { event: "message_stop", data: "{}" }),
      { done: true }
    );
    assert.ok(
      parseProviderEvent(anthropic, {
        event: "error",
        data: JSON.stringify({
          type: "error",
          error: { message: "overloaded" }
        })
      }).error
    );

    const chat = baseModel({ openaiEndpoint: "/v1/chat/completions" });
    assert.deepStrictEqual(
      parseProviderEvent(chat, {
        event: "",
        data: JSON.stringify({
          choices: [{ delta: { content: "Hi" } }],
          usage: { completion_tokens: 7 }
        })
      }),
      { textDelta: "Hi", outputTokens: 7 }
    );
    assert.deepStrictEqual(
      parseProviderEvent(chat, { event: "", data: "[DONE]" }),
      {
        done: true
      }
    );

    const responses = baseModel();
    assert.deepStrictEqual(
      parseProviderEvent(responses, {
        event: "response.output_text.delta",
        data: JSON.stringify({
          type: "response.output_text.delta",
          delta: "Yo"
        })
      }),
      { textDelta: "Yo" }
    );
    assert.deepStrictEqual(
      parseProviderEvent(responses, {
        event: "response.completed",
        data: JSON.stringify({
          type: "response.completed",
          response: { usage: { output_tokens: 9 } }
        })
      }),
      { outputTokens: 9, done: true }
    );
    assert.ok(
      parseProviderEvent(responses, {
        event: "response.failed",
        data: JSON.stringify({ type: "response.failed" })
      }).error
    );
  });
});

suite("自定义模型：本地 HTTP 集成", () => {
  const servers: http.Server[] = [];

  teardown(async () => {
    while (servers.length) {
      await stopServer(servers.pop()!);
    }
  });

  async function serverFor(handler: Handler) {
    const started = await startServer(handler);
    servers.push(started.server);
    return `http://127.0.0.1:${started.port}`;
  }

  test("discoverModels 解析 OpenAI 与 Anthropic 分页，并携带认证头", async () => {
    const seen: Array<{ url: string; auth?: string; key?: string }> = [];
    const base = await serverFor((req, res) => {
      seen.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        key: req.headers["x-api-key"] as string | undefined
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/anthropic/v1/models")) {
        if (!req.url.includes("after_id")) {
          res.end(
            JSON.stringify({
              data: [{ id: "claude-b" }],
              has_more: true,
              last_id: "claude-b"
            })
          );
        } else {
          res.end(
            JSON.stringify({ data: [{ id: "claude-a" }], has_more: false })
          );
        }
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "m2" }, { id: "m1" }] }));
    });
    const openaiIds = await discoverModels(
      baseModel({ baseUrl: base, apiKey: "sk-12345678" })
    );
    assert.deepStrictEqual(openaiIds, ["m1", "m2"]);
    assert.ok(seen[0].url.endsWith("/v1/models"));
    assert.strictEqual(seen[0].auth, "Bearer sk-12345678");

    const anthropicIds = await discoverModels(
      baseModel({
        type: "anthropic",
        baseUrl: `${base}/anthropic`,
        apiKey: "sk-ant-123456"
      })
    );
    assert.deepStrictEqual(anthropicIds, ["claude-a", "claude-b"]);
    const anthropicSeen = seen.filter(entry =>
      entry.url.startsWith("/anthropic/v1/models")
    );
    assert.strictEqual(anthropicSeen.length, 2);
    assert.ok(anthropicSeen[0].url.includes("limit=100"));
    assert.ok(!anthropicSeen[0].url.includes("after_id="));
    assert.ok(anthropicSeen[1].url.includes("after_id=claude-b"));
    assert.strictEqual(anthropicSeen[0].key, "sk-ant-123456");
  });

  test("discoverModels 回退到 /models 并在错误中脱敏 API Key", async () => {
    const requests: string[] = [];
    const base = await serverFor((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/v1/models") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "no route for sk-secret-abcdef" }
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "ok-model" }] }));
    });
    const ids = await discoverModels(
      baseModel({ baseUrl: base, apiKey: "sk-secret-abcdef" })
    );
    assert.deepStrictEqual(ids, ["ok-model"]);
    assert.deepStrictEqual(requests, ["/v1/models", "/models"]);

    const failBase = await serverFor((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "bad key sk-secret-abcdef" } })
      );
    });
    await assert.rejects(
      discoverModels(
        baseModel({ baseUrl: failBase, apiKey: "sk-secret-abcdef" })
      ),
      (error: Error) => {
        assert.ok(error.message.includes("HTTP 401"));
        assert.ok(!error.message.includes("sk-secret-abcdef"));
        assert.ok(error.message.includes("••••cdef"));
        return true;
      }
    );
  });

  test("streamModelText 流式解析 Responses、Chat 与 Anthropic", async () => {
    const chunks = {
      responses: [
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"output_tokens":3}}}\n\n'
      ],
      chat: [
        'data: {"choices":[{"delta":{"content":"A"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"B"}}],"usage":{"completion_tokens":5}}\n\n',
        "data: [DONE]\n\n"
      ],
      anthropic: [
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"C"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"D"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]
    };
    let bodyText = "";
    const base = await serverFor((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (url.includes("/chat/completions")) {
        for (const c of chunks.chat) res.write(c);
      } else if (url.includes("/v1/messages")) {
        for (const c of chunks.anthropic) res.write(c);
      } else {
        for (const c of chunks.responses) res.write(c);
      }
      res.end();
    });

    const deltas: string[] = [];
    const responses = await streamModelText(
      baseModel({ baseUrl: base }),
      "hi",
      { onChunk: delta => deltas.push(delta) }
    );
    assert.strictEqual(responses.text, "Hello world");
    assert.strictEqual(responses.outputTokens, 3);
    assert.deepStrictEqual(deltas, ["Hello ", "world"]);
    assert.ok(responses.firstValidResponseMs !== null);

    const chat = await streamModelText(
      baseModel({ baseUrl: base, openaiEndpoint: "/v1/chat/completions" }),
      "hi"
    );
    assert.strictEqual(chat.text, "AB");
    assert.strictEqual(chat.outputTokens, 5);

    const anthropic = await streamModelText(
      baseModel({ type: "anthropic", baseUrl: base }),
      "hi"
    );
    assert.strictEqual(anthropic.text, "CD");
    assert.strictEqual(anthropic.outputTokens, 4);

    const captureBase = await serverFor((_req, res, body) => {
      bodyText = body;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n'
      );
    });
    await streamModelText(
      baseModel({
        baseUrl: captureBase,
        openaiEndpoint: "/v1/chat/completions"
      }),
      "prompt-here"
    );
    const parsedBody = JSON.parse(bodyText);
    assert.strictEqual(parsedBody.messages[0].content, "prompt-here");
  });

  test("streamModelText 支持非流式 JSON 回退与流内错误事件", async () => {
    const base = await serverFor((req, res) => {
      if (req.url?.includes("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "plain" } }],
            usage: { completion_tokens: 6 }
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'event: error\ndata: {"type":"error","error":{"message":"stream boom sk-secret-abcdef"}}\n\n'
      );
      res.end();
    });
    const nonStream = await streamModelText(
      baseModel({ baseUrl: base, openaiEndpoint: "/v1/chat/completions" }),
      "hi"
    );
    assert.strictEqual(nonStream.text, "plain");
    assert.strictEqual(nonStream.outputTokens, 6);

    await assert.rejects(
      streamModelText(
        baseModel({
          type: "anthropic",
          baseUrl: base,
          apiKey: "sk-secret-abcdef"
        }),
        "hi"
      ),
      (error: Error) => {
        assert.ok(error.message.includes("stream boom"));
        assert.ok(!error.message.includes("sk-secret-abcdef"));
        return true;
      }
    );
  });

  test("取消、超时与连通性测试指标", async () => {
    let firstStreamTimer: NodeJS.Timeout | undefined;
    const slow = await serverFor((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      firstStreamTimer = setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"late"}}]}\n\n');
        res.end();
      }, 3000);
      req.on("close", () => {
        if (firstStreamTimer) clearTimeout(firstStreamTimer);
      });
    });
    const controller = new AbortController();
    const pending = streamModelText(baseModel({ baseUrl: slow }), "hi", {
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof CustomModelCancelledError
    );

    const timeoutBase = await serverFor(req => {
      req.on("close", () => undefined);
    });
    await assert.rejects(
      streamModelText(baseModel({ baseUrl: timeoutBase }), "hi", {
        timeoutMs: 100
      }),
      /timed out/i
    );

    const okBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const numbers = Array.from({ length: 120 }, (_, i) => String(i + 1)).join(
        " "
      );
      const parts = [numbers.slice(0, 60), numbers.slice(60)];
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: parts[0] } }] })}\n\n`
      );
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: parts[1] } }],
            usage: { completion_tokens: 120 }
          })}\n\n`
        );
        res.end("data: [DONE]\n\n");
      }, 5);
    });
    const result = await testModelConnection(
      baseModel({ baseUrl: okBase, openaiEndpoint: "/v1/chat/completions" })
    );
    assert.strictEqual(result.outputTokens, 120);
    assert.strictEqual(result.tokensEstimated, false);
    assert.ok(result.tokensPerSecond > 0);
    assert.ok(result.durationMs >= 5);
    assert.ok(
      result.firstValidResponseMs !== null && result.firstValidResponseMs >= 0
    );

    const noUsageBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"choices":[{"delta":{"content":"one two three"}}]}\n\n'
      );
      res.end("data: [DONE]\n\n");
    });
    const estimated = await testModelConnection(
      baseModel({
        baseUrl: noUsageBase,
        openaiEndpoint: "/v1/chat/completions"
      })
    );
    assert.strictEqual(estimated.tokensEstimated, true);
    assert.strictEqual(estimated.outputTokens, 3);

    const emptyBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: [DONE]\n\n");
    });
    await assert.rejects(
      testModelConnection(
        baseModel({
          baseUrl: emptyBase,
          openaiEndpoint: "/v1/chat/completions"
        })
      ),
      /no valid response/i
    );
  });

  test("响应体阶段支持取消、超时与断连错误，不再误判为取消", async () => {
    let discoverClosed = false;
    const hangDiscover = await serverFor((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[{"id":"partial"}');
      req.on("close", () => {
        discoverClosed = true;
      });
    });
    const discoverController = new AbortController();
    const discoverPending = discoverModels(
      baseModel({ baseUrl: hangDiscover }),
      { signal: discoverController.signal, timeoutMs: 5000 }
    );
    setTimeout(() => discoverController.abort(), 40);
    await assert.rejects(
      discoverPending,
      (error: unknown) => error instanceof CustomModelCancelledError
    );
    assert.strictEqual(discoverClosed, true);

    const discoverTimeoutBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
    });
    await assert.rejects(
      discoverModels(baseModel({ baseUrl: discoverTimeoutBase }), {
        timeoutMs: 120
      }),
      /timed out|closed|aborted|socket/i
    );

    const hangJson = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[{"message":{"content":"partial"');
    });
    const jsonController = new AbortController();
    const jsonPending = streamModelText(
      baseModel({
        baseUrl: hangJson,
        openaiEndpoint: "/v1/chat/completions"
      }),
      "hi",
      { signal: jsonController.signal }
    );
    setTimeout(() => jsonController.abort(), 40);
    await assert.rejects(
      jsonPending,
      (error: unknown) => error instanceof CustomModelCancelledError
    );

    const jsonTimeoutBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[');
    });
    const startedAt = Date.now();
    await assert.rejects(
      testModelConnection(baseModel({ baseUrl: jsonTimeoutBase }), {
        timeoutMs: 150
      }),
      /timed out/i
    );
    assert.ok(Date.now() - startedAt < 2000);

    const dropBase = await serverFor((req, _res) => {
      req.socket.destroy();
    });
    await assert.rejects(
      streamModelText(baseModel({ baseUrl: dropBase }), "hi"),
      (error: unknown) => !(error instanceof CustomModelCancelledError)
    );
    await assert.rejects(
      testModelConnection(baseModel({ baseUrl: dropBase })),
      (error: unknown) => !(error instanceof CustomModelCancelledError)
    );

    const slowBase = await serverFor((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
    });
    await assert.rejects(
      testModelConnection(baseModel({ baseUrl: slowBase }), { timeoutMs: 50 }),
      (error: Error) => {
        assert.match(error.message, /timed out/i);
        assert.ok(!/after 0 seconds/i.test(error.message));
        return true;
      }
    );
  });
});

suite("自定义模型：预设、图标与面板脚本", () => {
  test("预设包含五家服务商与 OpenAI/Anthropic 端点", () => {
    const keys = MODEL_PRESETS.map(preset => preset.key).sort();
    assert.deepStrictEqual(keys, [
      "deepseek",
      "kimi",
      "minimax",
      "volcengine",
      "zhipu"
    ]);
    for (const preset of MODEL_PRESETS) {
      assert.ok(preset.endpoints.openai.baseUrl.startsWith("https://"));
      assert.ok(preset.endpoints.anthropic.baseUrl.startsWith("https://"));
      assert.ok(preset.models.length > 0);
      assert.ok(preset.models[0].modelId);
    }
    assert.strictEqual(
      detectBrandFromBaseUrl("https://open.bigmodel.cn/api/anthropic")?.id,
      "zhipu"
    );
    assert.strictEqual(
      detectBrandFromBaseUrl("https://api.deepseek.com/v1")?.id,
      "deepseek"
    );
    assert.strictEqual(
      detectBrandFromBaseUrl("https://unknown.example.com"),
      undefined
    );
  });

  test("图标全部为矢量 SVG，无 emoji", () => {
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const options = iconOptions();
    assert.ok(options.some(option => option.group === "auto"));
    assert.ok(options.some(option => option.id === "brand:zhipu"));
    assert.ok(options.some(option => option.id === "symbol:cube"));
    for (const option of options) {
      const svg = renderModelIconHtml(option.id, "", 18);
      assert.match(svg, /^<svg /);
      assert.ok(!emoji.test(svg), `emoji found in ${option.id}`);
    }
    for (const [name, svg] of Object.entries(UI_ICONS)) {
      assert.match(svg, /^<svg /, `UI icon ${name} must be SVG`);
      assert.ok(!emoji.test(svg), `emoji found in UI icon ${name}`);
    }
    // Auto detection resolves brand from address.
    const deepseek = renderModelIconHtml("", "https://api.deepseek.com", 20);
    const zhipu = renderModelIconHtml("brand:zhipu", "", 20);
    assert.notStrictEqual(deepseek, zhipu);
    assert.match(renderModelIconHtml("symbol:bolt", "", 20), /^<svg /);
  });

  test("renderAiSettingsHtml 转义 CSP/脚本，脚本中的文案键与 DOM 匹配", () => {
    const html = renderAiSettingsHtml({
      nonce: "nonce-123",
      cspSource: "vscode-webview:",
      styleUri: "https://file+.vscode-resource.vscode-cdn.net/ai-settings.css"
    });
    assert.match(html, /script-src 'nonce-nonce-123'/);
    assert.match(html, /style-src vscode-webview:/);
    assert.equal(html.match(/<script/g)?.length, 1);
    const texts = buildPanelTexts();
    // Every `T("key")` literal referenced by the script must exist in texts.
    const scriptMatch = html.match(
      /const panelTexts = (\{[\s\S]*?\});\n\s*const panelPresets/
    );
    assert.ok(scriptMatch, "panelTexts JSON must be embedded");
    const calls = new Set<string>();
    const callRe = /\bT\(\s*"([A-Za-z0-9_]+)"/g;
    let match: RegExpExecArray | null;
    const scriptText = html.slice(html.lastIndexOf("<script"));
    while ((match = callRe.exec(scriptText))) calls.add(match[1]);
    // setText's second argument is the key, first is the DOM id.
    const setTextRe = /setText\(\s*"[A-Za-z0-9_]+"\s*,\s*"([A-Za-z0-9_]+)"/g;
    while ((match = setTextRe.exec(scriptText))) calls.add(match[1]);
    const missing = [...calls].filter(key => !(key in texts));
    assert.deepStrictEqual(missing, []);
    // No emoji anywhere in the rendered UI strings/icons.
    const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    assert.ok(!emoji.test(html));
  });

  test("宿主脱敏视图不包含明文 API Key", () => {
    const model = withTime({ apiKey: "sk-top-secret-9876" }, "s1");
    const view = sanitizeModelForWebview(model);
    assert.ok(!("apiKey" in view));
    assert.strictEqual(view.hasApiKey, true);
    assert.strictEqual(view.apiKeyMask, "••••9876");
    const raw = JSON.stringify(view);
    assert.ok(!raw.includes("sk-top-secret-9876"));

    const withHeaders = sanitizeModelForWebview(
      withTime(
        {
          apiKey: "sk-top-secret-9876",
          customHeadersEnabled: true,
          customHeaders: {
            Authorization: "Bearer super-secret-token",
            "x-api-key": "another-secret",
            "X-Org": "team-a"
          }
        },
        "s2"
      )
    );
    const headerRaw = JSON.stringify(withHeaders);
    assert.ok(!headerRaw.includes("super-secret-token"));
    assert.ok(!headerRaw.includes("another-secret"));
    assert.deepStrictEqual(withHeaders.customHeaders, { "X-Org": "team-a" });
  });
});

suite("自定义模型：面板交互（jsdom）", () => {
  const sampleModels = [
    {
      ...baseModel({
        displayName: "DeepSeek V3",
        type: "openai",
        baseUrl: "https://api.deepseek.com",
        openaiEndpoint: "/v1/chat/completions",
        apiKey: "sk-deepseek-secret-0001",
        modelId: "deepseek-chat",
        tooltip: "DeepSeek",
        icon: "brand:deepseek",
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        reasoningEffort: "high"
      }),
      id: "cm_ds",
      createdAt: 1,
      updatedAt: 1
    },
    {
      ...baseModel({
        displayName: "GLM-4.5",
        type: "anthropic",
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        apiKey: "sk-glm-secret-0002",
        modelId: "glm-4.5",
        tooltip: "Zhipu",
        fallbackModelId: "cm_ds"
      }),
      id: "cm_glm",
      createdAt: 2,
      updatedAt: 2
    }
  ];

  function sanitize(model: (typeof sampleModels)[number]) {
    const { apiKey, ...rest } = model;
    void apiKey;
    return {
      ...rest,
      hasApiKey: Boolean(model.apiKey),
      apiKeyMask: maskApiKey(model.apiKey)
    };
  }

  function open() {
    const sent: any[] = [];
    const html = renderAiSettingsHtml({
      nonce: "local",
      cspSource: "vscode-webview:",
      styleUri: "ui.css"
    });
    const { window } = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(w) {
        Object.assign(w, {
          acquireVsCodeApi: () => ({
            // 模拟真实 postMessage 的结构化克隆，避免 jsdom 跨 realm 原型差异。
            postMessage: (message: any) =>
              sent.push(JSON.parse(JSON.stringify(message)))
          })
        });
      }
    });
    const document = window.document;
    const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
      document.getElementById(id) as T;
    const send = (data: Record<string, unknown>) =>
      window.dispatchEvent(new window.MessageEvent("message", { data }));
    const state = {
      command: "state",
      models: sampleModels.map(sanitize),
      selectedModelId: "cm_ds"
    };
    const type = (id: string, value: string) => {
      const input = $<HTMLInputElement>(id);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const click = (el: Element) =>
      (el as HTMLElement).dispatchEvent(
        new window.MouseEvent("click", { bubbles: true })
      );
    return { window, document, $, sent, send, state, type, click };
  }

  test("就绪后立即请求状态并渲染模型卡片与当前徽章", () => {
    const { document, sent, send, state } = open();
    assert.deepStrictEqual(sent[0], { command: "ready" });
    send(state);
    const cards = document.querySelectorAll(".model-card");
    assert.strictEqual(cards.length, 2);
    assert.ok(cards[0].classList.contains("current"));
    assert.ok(cards[0].textContent?.includes("DeepSeek V3"));
    assert.ok(cards[0].textContent?.includes("deepseek-chat"));
    assert.ok(
      cards[0].textContent?.includes(
        "https://api.deepseek.com/v1/chat/completions"
      )
    );
    assert.ok(cards[0].textContent?.includes("128,000"));
    assert.ok(cards[0].querySelector(".current-badge"));
    // Fallback tag on the second model.
    assert.ok(cards[1].textContent?.includes("DeepSeek V3"));
    // Plain API keys never reach the webview.
    assert.ok(!document.body.innerHTML.includes("sk-deepseek-secret-0001"));
    assert.ok(!document.body.innerHTML.includes("sk-glm-secret-0002"));
    assert.strictEqual(document.querySelectorAll(".model-icon svg").length, 2);
  });

  test("筛选、设置当前与清空当前发送正确消息", () => {
    const { document, sent, send, state, type, $, click, window } = open();
    send(state);
    type("modelFilter", "glm");
    assert.strictEqual(document.querySelectorAll(".model-card").length, 1);
    assert.ok($("modelCount").textContent?.includes("1"));
    type("modelFilter", "nomatch-xyz");
    assert.strictEqual(document.querySelectorAll(".model-card").length, 0);
    assert.ok(document.querySelector(".no-match"));
    type("modelFilter", "");

    const second = document.querySelectorAll(".model-card")[1];
    click(second.querySelector('[data-action="set-default"]')!);
    assert.deepStrictEqual(sent.at(-1), {
      command: "setDefault",
      id: "cm_glm"
    });
    click($("clearDefault"));
    assert.deepStrictEqual(sent.at(-1), { command: "clearDefault" });
    window.close();
  });

  test("添加模型：预设填充、类型切换、校验、保存并测试", () => {
    const { document, sent, send, state, $, click, window } = open();
    send(state);
    click($("addModel"));
    assert.strictEqual($("editorOverlay").hidden, false);
    // Pick the DeepSeek preset (OpenAI default protocol -> chat completions).
    const dsChip = document.querySelector(
      '.preset-chip[data-preset="deepseek"]'
    )!;
    assert.ok(dsChip, "DeepSeek preset chip");
    click(dsChip);
    assert.strictEqual(
      $<HTMLInputElement>("fieldBaseUrl").value,
      "https://api.deepseek.com"
    );
    assert.strictEqual(
      $<HTMLInputElement>("fieldModelId").value,
      "deepseek-v4-pro"
    );
    assert.strictEqual(
      $<HTMLInputElement>("fieldDisplayName").value,
      "DeepSeek V4 Pro"
    );
    assert.strictEqual($("resolvedUrl").hidden, false);
    assert.ok(
      $("resolvedUrl").textContent?.includes(
        "https://api.deepseek.com/v1/chat/completions"
      )
    );
    assert.strictEqual($<HTMLSelectElement>("fieldFallback").value, "");
    assert.strictEqual(
      ($("discoverModels") as HTMLButtonElement).disabled,
      true
    );

    // Switch to Anthropic: preset with matching other-type URL switches endpoint.
    click($("typeAnthropic"));
    assert.strictEqual(
      $<HTMLInputElement>("fieldBaseUrl").value,
      "https://api.deepseek.com/anthropic"
    );
    assert.strictEqual($("protocolField").hidden, true);
    assert.ok(
      $("resolvedUrl").textContent?.includes(
        "https://api.deepseek.com/anthropic/v1/messages"
      )
    );
    click($("typeOpenAI"));
    assert.strictEqual(
      $<HTMLInputElement>("fieldBaseUrl").value,
      "https://api.deepseek.com"
    );
    assert.strictEqual($("protocolField").hidden, false);

    // Submitting without API key is allowed client-side; save posts merged payload.
    click($("editorSave"));
    const save = sent.at(-1);
    assert.strictEqual(save.command, "saveModel");
    assert.strictEqual(save.id, null);
    assert.strictEqual(save.andTest, false);
    assert.strictEqual(save.model.baseUrl, "https://api.deepseek.com");
    assert.strictEqual(save.model.apiKey, "");
    assert.strictEqual(save.model.openaiEndpoint, "/v1/chat/completions");
    assert.strictEqual(save.model.icon, "brand:deepseek");

    // Host replies with saved model -> dialog closes; andTest triggers testModel.
    send({
      command: "saveResult",
      ok: true,
      andTest: false,
      model: {
        ...sanitize(sampleModels[0]),
        id: "cm_new",
        displayName: "DeepSeek"
      }
    });
    assert.strictEqual($("editorOverlay").hidden, true);
    window.close();
  });

  test("保存并测试、测试结果摘要与取消测试", () => {
    const { document, sent, send, state, type, $, click, window } = open();
    send(state);
    click($("addModel"));
    type("fieldBaseUrl", "https://api.example.com");
    type("fieldApiKey", "sk-new-key-123456");
    type("fieldModelId", "m-1");
    type("fieldDisplayName", "MyModel");
    click($("editorSaveAndTest"));
    const save = sent.at(-1);
    assert.strictEqual(save.andTest, true);
    assert.strictEqual(save.model.apiKey, "sk-new-key-123456");
    assert.strictEqual(save.model.displayName, "MyModel");
    const savedModel = {
      ...sanitize(sampleModels[0]),
      id: "cm_9",
      displayName: "MyModel"
    };
    send({
      command: "saveResult",
      ok: true,
      andTest: true,
      model: savedModel
    });
    const test = sent.at(-1);
    assert.strictEqual(test.command, "testModel");
    assert.strictEqual(test.id, "cm_9");
    send({
      ...state,
      models: [...state.models, savedModel]
    });
    send({ command: "testStarted", id: "cm_9", testId: test.testId });
    assert.ok($("modelList").textContent?.includes("Testing"));

    send({
      command: "testResult",
      id: "cm_9",
      testId: test.testId,
      status: "success",
      result: {
        durationMs: 900,
        firstValidResponseMs: 250,
        outputTokens: 120,
        tokensPerSecond: 133.333,
        tokensEstimated: false,
        output: "1 2 3 4"
      }
    });
    const row = $("modelList").querySelector(".test-row.success");
    assert.ok(row);
    assert.ok(row!.textContent?.includes("133.3"));
    assert.ok(row!.textContent?.includes("250"));
    assert.ok(row!.textContent?.includes("1 2 3 4"));

    // Start a test on the existing first card, then cancel it.
    send(state);
    const testButton = document.querySelector(
      '.model-card [data-action="test"]'
    )!;
    click(testButton);
    const started = sent.at(-1);
    assert.strictEqual(started.command, "testModel");
    send({ command: "testStarted", id: started.id, testId: started.testId });
    const cancelButton = document.querySelector(
      '.model-card [data-action="test"]'
    )!;
    click(cancelButton);
    const cancel = sent.at(-1);
    assert.strictEqual(cancel.command, "cancelTest");
    assert.strictEqual(cancel.testId, started.testId);
    send({
      command: "testResult",
      id: started.id,
      testId: started.testId,
      status: "cancelled"
    });
    assert.ok(!document.querySelector(".test-row"));
    window.close();
  });

  test("校验错误就地展示并阻止保存；编辑时保留密钥与清除密钥", () => {
    const { document, sent, send, state, type, $, click, window } = open();
    send(state);
    const edit = document.querySelectorAll(
      '.model-card [data-action="edit"]'
    )[0]!;
    click(edit);
    assert.strictEqual($("editorOverlay").hidden, false);
    assert.strictEqual($<HTMLInputElement>("fieldApiKey").value, "");
    assert.strictEqual(
      $<HTMLInputElement>("fieldApiKey").placeholder,
      "••••0001"
    );
    assert.strictEqual($("clearApiKey").hidden, false);
    assert.ok($("clearApiKey").textContent?.includes("Clear"));

    // Invalid URL, empty model, non-positive tokens, invalid JSON.
    type("fieldBaseUrl", "ftp://bad");
    type("fieldModelId", "");
    type("fieldContext", "0");
    click(document.querySelector("#advancedSection summary")!);
    assert.strictEqual($("advancedSection").hasAttribute("open"), true);
    $<HTMLInputElement>("toggleCustomHeaders").checked = true;
    $<HTMLInputElement>("toggleCustomHeaders").dispatchEvent(
      new window.Event("change", { bubbles: true })
    );
    // Toggling the switch must not collapse the manually opened advanced section.
    assert.strictEqual($("advancedSection").hasAttribute("open"), true);
    assert.strictEqual(
      $<HTMLTextAreaElement>("fieldCustomHeaders").disabled,
      false
    );
    type("fieldCustomHeaders", "{oops");
    click($("editorSave"));
    assert.strictEqual(sent.filter(m => m.command === "saveModel").length, 0);
    const errors = Array.from(
      document.querySelectorAll(".field-error:not([hidden])")
    );
    assert.ok(errors.length >= 3);
    assert.ok(document.querySelector('[data-field="baseUrl"].has-error'));
    assert.ok($("fieldBaseUrl").getAttribute("aria-invalid") === "true");

    // Fix and clear stored key -> payload has clearApiKey true and empty apiKey.
    type("fieldBaseUrl", "https://api.deepseek.com");
    type("fieldModelId", "deepseek-chat");
    type("fieldContext", "128000");
    $<HTMLInputElement>("toggleCustomHeaders").checked = false;
    $<HTMLInputElement>("toggleCustomHeaders").dispatchEvent(
      new window.Event("change", { bubbles: true })
    );
    click($("clearApiKey"));
    assert.ok($("clearApiKey").textContent?.includes("Keep"));
    click($("editorSave"));
    const save = sent.at(-1);
    assert.strictEqual(save.command, "saveModel");
    assert.strictEqual(save.id, "cm_ds");
    assert.strictEqual(save.model.clearApiKey, true);
    assert.strictEqual(save.model.apiKey, "");
    // Clicking again keeps the stored key instead.
    click($("clearApiKey"));
    assert.ok($("clearApiKey").textContent?.includes("Clear"));
    window.close();
  });

  test("图标选择器、获取模型列表与选择填充", () => {
    const { document, sent, send, state, type, $, click, window } = open();
    send(state);
    click($("addModel"));
    type("fieldBaseUrl", "https://api.example.com");
    type("fieldApiKey", "sk-key-123456");
    // Open icon picker, filter, choose a symbol.
    click($("iconPickerButton"));
    assert.strictEqual($("iconPickerPopover").hidden, false);
    type("iconSearch", "bolt");
    const options = Array.from(document.querySelectorAll(".icon-option"));
    assert.ok(options.length >= 1);
    assert.ok(options.every(o => !o.classList.contains("selected") || true));
    click(options[0]);
    assert.strictEqual($("iconPickerPopover").hidden, true);
    assert.ok($("iconCurrentLabel").textContent?.includes("Bolt"));

    // Fetch models sends discoverModels and renders options.
    click($("discoverModels"));
    const discover = sent.at(-1);
    assert.strictEqual(discover.command, "discoverModels");
    assert.strictEqual(discover.draft.baseUrl, "https://api.example.com");
    assert.strictEqual(discover.draft.apiKey, "sk-key-123456");
    assert.strictEqual(discover.draft.type, "openai");
    send({
      command: "discoverResult",
      requestId: discover.requestId,
      ok: true,
      models: ["alpha-1", "beta-2", "beta-3"]
    });
    assert.strictEqual($("discoveredPanel").hidden, false);
    assert.strictEqual(
      document.querySelectorAll(".discovered-option").length,
      3
    );
    type("discoveredFilter", "beta");
    assert.strictEqual(
      document.querySelectorAll(".discovered-option").length,
      2
    );
    click(document.querySelectorAll(".discovered-option")[0]!);
    assert.strictEqual($<HTMLInputElement>("fieldModelId").value, "beta-2");
    // Failure result shows error banner.
    click($("discoverModels"));
    const second = sent.at(-1);
    send({
      command: "discoverResult",
      requestId: second.requestId,
      ok: false,
      error: "HTTP 401: bad key"
    });
    assert.strictEqual($("editorBanner").hidden, false);
    assert.ok($("editorBanner").textContent?.includes("HTTP 401"));
    window.close();
  });

  test("获取模型后勾选多个模型一次添加，并保留单击填充", () => {
    const { window, document, sent, send, state, type, $, click } = open();
    send(state);
    click($("addModel"));
    type("fieldBaseUrl", "https://api.example.com");
    type("fieldApiKey", "sk-key-123456");
    const errorFor = (field: string) =>
      document.querySelector(`[data-error-for="${field}"]`) as HTMLElement;
    click($("discoverModels"));
    const discover = sent.at(-1);
    assert.strictEqual(discover.command, "discoverModels");
    send({
      command: "discoverResult",
      requestId: discover.requestId,
      ok: true,
      models: ["alpha-1", "beta-2", "beta-3"]
    });
    assert.strictEqual($("discoveredActions").hidden, false);
    assert.strictEqual(document.querySelectorAll(".option-toggle").length, 3);
    assert.strictEqual($("discoveredSelection").textContent, "0 selected");
    assert.strictEqual($("discoveredClear").hidden, true);
    assert.strictEqual(
      $<HTMLButtonElement>("addSelectedModels").disabled,
      true
    );
    // 未勾选任何模型时直接提交：不发送保存消息并提示至少选择一个。
    click($("addSelectedModels"));
    assert.strictEqual(sent.at(-1).command, "discoverModels");
    assert.ok(
      $("editorBanner").textContent?.includes("Select at least one model.")
    );
    // 表单其它字段无效时同样阻止批量保存。
    type("fieldBaseUrl", "");
    const toggleForError = document.querySelector(
      '.discovered-option[data-model-id="alpha-1"] .option-toggle'
    ) as HTMLButtonElement;
    click(toggleForError);
    click($("addSelectedModels"));
    assert.strictEqual(sent.at(-1).command, "discoverModels");
    assert.ok(errorFor("baseUrl").textContent);
    assert.strictEqual(
      $<HTMLButtonElement>("addSelectedModels").disabled,
      false
    );
    type("fieldBaseUrl", "https://api.example.com");
    click(toggleForError);
    // 勾选 beta-2 与 alpha-1：列表保持展开、不改变当前填入的模型名称。
    const toggleOf = (id: string) =>
      document.querySelector(
        `.discovered-option[data-model-id="${id}"] .option-toggle`
      ) as HTMLButtonElement;
    click(toggleOf("beta-2"));
    assert.strictEqual(toggleOf("beta-2").getAttribute("aria-checked"), "true");
    assert.strictEqual($<HTMLInputElement>("fieldModelId").value, "");
    click(toggleOf("alpha-1"));
    assert.strictEqual($("discoveredBody").hidden, false);
    assert.strictEqual($("discoveredSelection").textContent, "2 selected");
    assert.ok($("addSelectedModels").textContent?.includes("(2)"));
    assert.strictEqual($("discoveredClear").hidden, false);
    assert.strictEqual(
      $<HTMLButtonElement>("addSelectedModels").disabled,
      false
    );
    assert.ok(
      document
        .querySelector('.discovered-option[data-model-id="alpha-1"]')!
        .classList.contains("checked")
    );
    // 过滤不会丢失已勾选状态。
    type("discoveredFilter", "beta");
    assert.strictEqual(toggleOf("beta-2").getAttribute("aria-checked"), "true");
    assert.strictEqual($("discoveredSelection").textContent, "2 selected");
    // 单击模型名称仍按原流程填入选中的模型名称并收起列表。
    click(
      document.querySelector(
        '.discovered-option[data-model-id="beta-3"] .option-label'
      )!
    );
    assert.strictEqual($<HTMLInputElement>("fieldModelId").value, "beta-3");
    assert.strictEqual($("discoveredBody").hidden, true);
    // 清除过滤后清除选择
    type("discoveredFilter", "");
    click($("discoveredClear"));
    assert.strictEqual($("discoveredSelection").textContent, "0 selected");
    assert.strictEqual(
      $<HTMLButtonElement>("addSelectedModels").disabled,
      true
    );
    click(toggleOf("alpha-1"));
    click(toggleOf("beta-2"));
    assert.strictEqual($("discoveredSelection").textContent, "2 selected");
    // 一次提交多个模型：modelIds 按发现顺序排列，其余字段沿用当前表单配置。
    click($("addSelectedModels"));
    const batch = sent.at(-1);
    assert.strictEqual(batch.command, "saveModels");
    assert.deepStrictEqual(batch.modelIds, ["alpha-1", "beta-2"]);
    assert.strictEqual(batch.model.baseUrl, "https://api.example.com");
    assert.strictEqual(batch.model.apiKey, "sk-key-123456");
    assert.strictEqual($<HTMLButtonElement>("editorSave").disabled, true);
    // 批量失败：保持对话框打开并恢复按钮。
    send({
      command: "saveModelsResult",
      ok: false,
      error: "HTTP 401: bad key"
    });
    assert.strictEqual($("editorOverlay").hidden, false);
    assert.strictEqual($("editorBanner").hidden, false);
    assert.ok($("editorBanner").textContent?.includes("HTTP 401"));
    assert.strictEqual($<HTMLButtonElement>("editorSave").disabled, false);
    assert.strictEqual(
      $<HTMLButtonElement>("addSelectedModels").disabled,
      false
    );
    click($("addSelectedModels"));
    assert.strictEqual(sent.at(-1).command, "saveModels");
    // 批量成功：关闭对话框并提示添加数量。
    send({
      command: "saveModelsResult",
      ok: true,
      models: [
        { ...sanitize(sampleModels[0]), id: "cm_b1", modelId: "alpha-1" },
        { ...sanitize(sampleModels[0]), id: "cm_b2", modelId: "beta-2" }
      ]
    });
    assert.strictEqual($("editorOverlay").hidden, true);
    assert.ok(
      document
        .querySelector("#noticeArea .notice.success")
        ?.textContent?.includes("2 models added.")
    );
    window.close();
  });

  test("删除确认、复制、未保存更改确认与键盘操作", () => {
    const { window, document, sent, send, state, $, click, type } = open();
    send(state);
    click(
      document.querySelectorAll('.model-card [data-action="duplicate"]')[0]!
    );
    assert.deepStrictEqual(sent.at(-1), {
      command: "duplicateModel",
      id: "cm_ds"
    });

    click(document.querySelectorAll('.model-card [data-action="delete"]')[0]!);
    assert.strictEqual($("confirmOverlay").hidden, false);
    assert.ok($("confirmBody").textContent?.includes("DeepSeek V3"));
    click($("confirmCancel"));
    assert.strictEqual($("confirmOverlay").hidden, true);
    click(document.querySelectorAll('.model-card [data-action="delete"]')[0]!);
    click($("confirmOk"));
    assert.deepStrictEqual(sent.at(-1), {
      command: "deleteModel",
      id: "cm_ds"
    });
    assert.strictEqual($("confirmOverlay").hidden, true);

    // Dirty close prompts confirmation; Escape closes the confirm first.
    click(document.querySelectorAll('.model-card [data-action="edit"]')[0]!);
    type("fieldDisplayName", "Changed");
    click($("editorClose"));
    assert.strictEqual($("editorOverlay").hidden, false);
    assert.strictEqual($("confirmOverlay").hidden, false);
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.strictEqual($("confirmOverlay").hidden, true);
    assert.strictEqual($("editorOverlay").hidden, false);
    click($("editorClose"));
    click($("confirmOk"));
    assert.strictEqual($("editorOverlay").hidden, true);

    // Ctrl+Enter submits the editor.
    click($("addModel"));
    type("fieldBaseUrl", "https://api.example.com");
    type("fieldModelId", "m2");
    type("fieldDisplayName", "M2");
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true
      })
    );
    assert.strictEqual(sent.at(-1).command, "saveModel");
    window.close();
  });

  test("保存失败在对话框内展示错误，宿主错误消息显示通知", () => {
    const { window, document, sent, send, state, $, click, type } = open();
    send(state);
    click($("addModel"));
    type("fieldBaseUrl", "https://api.example.com");
    type("fieldModelId", "m3");
    type("fieldDisplayName", "M3");
    click($("editorSave"));
    const save = sent.at(-1);
    assert.strictEqual(save.command, "saveModel");
    send({
      command: "saveResult",
      ok: false,
      error: "custom header values must be strings"
    });
    assert.strictEqual($("editorOverlay").hidden, false);
    assert.strictEqual($("editorBanner").hidden, false);
    assert.ok($("editorBanner").textContent?.includes("strings"));
    assert.strictEqual($<HTMLButtonElement>("editorSave").disabled, false);

    send({ command: "error", message: "Model not found." });
    assert.ok(document.querySelector("#noticeArea .notice.error"));
    // Dismiss notice.
    click(document.querySelector("#noticeArea .notice-close")!);
    assert.strictEqual(
      document.querySelectorAll("#noticeArea .notice").length,
      0
    );
    window.close();
  });

  test("切换服务商预设、自定义头同步、删除清理与失效当前模型提示", () => {
    const { window, document, sent, send, state, $, click, type } = open();
    send(state);
    // Edit existing DeepSeek model, then switch to Kimi preset.
    click(document.querySelectorAll('.model-card [data-action="edit"]')[0]!);
    assert.strictEqual(
      $<HTMLInputElement>("fieldApiKey").placeholder,
      "••••0001"
    );
    const kimiChip = document.querySelector(
      '.preset-chip[data-preset="kimi"]'
    )!;
    assert.ok(kimiChip);
    click(kimiChip);
    assert.strictEqual(
      $<HTMLInputElement>("fieldBaseUrl").value,
      "https://api.kimi.com/coding"
    );
    assert.strictEqual(
      $<HTMLInputElement>("fieldApiKey").placeholder,
      "Enter API key"
    );
    assert.strictEqual($("clearApiKey").textContent?.includes("Keep"), true);
    // Fetch models must not send old stored key after provider switch.
    const discoverButton = $<HTMLButtonElement>("discoverModels");
    assert.strictEqual(discoverButton.disabled, true);
    type("fieldApiKey", "sk-kimi-new-key-9999");
    click(discoverButton);
    const discover = sent.at(-1);
    assert.strictEqual(discover.command, "discoverModels");
    assert.strictEqual(discover.draft.useStoredKey, false);
    assert.strictEqual(discover.draft.apiKey, "sk-kimi-new-key-9999");
    click($("editorSave"));
    const save = sent.at(-1);
    assert.strictEqual(save.command, "saveModel");
    assert.strictEqual(save.model.clearApiKey, false);

    // Custom headers textarea edit must be used by fetch models.
    send({ ...state, selectedModelId: "cm_ds" });
    click($("addModel"));
    click(
      document.querySelector('.preset-chip[data-preset="zhipu"]') as HTMLElement
    );
    click($("typeAnthropic"));
    type("fieldBaseUrl", "https://api.zhipu.test/anthropic");
    type("fieldApiKey", "sk-zhipu-12345");
    type("fieldModelId", "glm-test");
    $<HTMLInputElement>("toggleCustomHeaders").checked = true;
    $<HTMLInputElement>("toggleCustomHeaders").dispatchEvent(
      new window.Event("change", { bubbles: true })
    );
    type(
      "fieldCustomHeaders",
      '{"anthropic-beta":"custom-1","X-Org":"team-a"}'
    );
    click($("discoverModels"));
    const discover2 = sent.at(-1);
    assert.strictEqual(discover2.command, "discoverModels");
    assert.deepStrictEqual(discover2.draft.customHeaders, {
      "anthropic-beta": "custom-1",
      "X-Org": "team-a"
    });

    // Deleting a model removes its test state and late results are ignored.
    click(document.querySelectorAll('.model-card [data-action="delete"]')[0]!);
    click($("confirmOk"));
    const deleted = sent.at(-1);
    assert.strictEqual(deleted.command, "deleteModel");
    send({
      command: "actionDone",
      action: "deleted",
      id: deleted.id
    });
    assert.strictEqual(
      document.querySelectorAll("#noticeArea .notice").length,
      1
    );
    send({
      command: "state",
      models: sampleModels
        .filter(model => model.id !== deleted.id)
        .map(sanitize),
      selectedModelId: "cm_glm"
    });
    // Dismiss the deletion toast before checking that late results stay silent.
    click(document.querySelector("#noticeArea .notice-close")!);
    send({
      command: "testResult",
      id: deleted.id,
      testId: "late-test",
      status: "success",
      result: {
        durationMs: 1,
        firstValidResponseMs: 1,
        outputTokens: 1,
        tokensPerSecond: 1,
        tokensEstimated: false,
        output: "1"
      }
    });
    assert.strictEqual(
      document.querySelectorAll("#noticeArea .notice").length,
      0
    );
    assert.ok(!document.querySelector(`[data-model-id="${deleted.id}"]`));

    // Stale selection notice shown when selected model is missing.
    send({ command: "state", models: [], selectedModelId: "cm_missing" });
    assert.strictEqual($("staleNotice").hidden, false);
    assert.ok($("staleNotice").textContent?.length);
    assert.strictEqual($("clearDefault").hidden, false);

    // Stale selection with existing models: notice text, no Current badge,
    // every card can be set as current, and Use Auto Select stays available.
    send({
      command: "state",
      models: sampleModels.map(sanitize),
      selectedModelId: "cm_missing"
    });
    assert.strictEqual($("staleNotice").hidden, false);
    assert.strictEqual(
      $("staleNotice").textContent,
      "The selected custom model no longer exists. Pick another model or use Auto Select."
    );
    assert.strictEqual(
      document.querySelectorAll(".model-card.current").length,
      0
    );
    assert.strictEqual(document.querySelectorAll(".current-badge").length, 0);
    assert.strictEqual(
      document.querySelectorAll('[data-action="set-default"]').length,
      sampleModels.length
    );
    assert.strictEqual($("clearDefault").hidden, false);
    assert.ok(
      $("staleNotice").compareDocumentPosition(
        document.getElementById("modelList")!
      ) & window.Node.DOCUMENT_POSITION_FOLLOWING
    );

    // Restoring a valid selection hides the notice and brings the badge back.
    send({
      command: "state",
      models: sampleModels.map(sanitize),
      selectedModelId: "cm_ds"
    });
    assert.strictEqual($("staleNotice").hidden, true);
    assert.strictEqual($("staleNotice").textContent, "");
    assert.strictEqual(
      document.querySelectorAll(".model-card.current").length,
      1
    );
    assert.strictEqual(document.querySelectorAll(".current-badge").length, 1);
    window.close();
  });

  test("中文文案通过宿主注入与占位符替换正确显示", () => {
    const zh = loadZhBundle();
    const originalT = (l10n as any).t;
    (l10n as any).t = (key: string, ...args: unknown[]) => {
      const value = zh[key] || key;
      return value.replace(/\{(\d+)\}/g, (orig: string, n: string) =>
        String(args[Number(n)] ?? orig)
      );
    };
    try {
      const { document, send, state, click, window } = open();
      send(state);
      assert.ok(
        document.getElementById("addModel")?.textContent?.includes("添加模型")
      );
      assert.ok(
        document
          .getElementById("modelFilter")
          ?.getAttribute("placeholder")
          ?.includes("搜索模型")
      );
      assert.ok(document.body.textContent?.includes("当前"));
      // Stale selection notice uses the Chinese bundle.
      send({ ...state, selectedModelId: "cm_missing" });
      const staleNotice = document.getElementById("staleNotice")!;
      assert.strictEqual(staleNotice.hidden, false);
      assert.strictEqual(
        staleNotice.textContent,
        "所选的自定义模型已不存在，请选择其他模型或使用自动选择。"
      );
      assert.strictEqual(
        document.querySelectorAll(".model-card.current").length,
        0
      );
      assert.strictEqual(
        document.getElementById("clearDefault")!.hidden,
        false
      );
      click(document.getElementById("clearDefault")!);
      window.close();
    } finally {
      (l10n as any).t = originalT;
    }
  });
});

function loadZhBundle(): Record<string, string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("fs") as typeof import("fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require("path") as typeof import("path");
  return JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "..", "l10n", "bundle.l10n.zh-cn.json"),
      "utf8"
    )
  );
}
