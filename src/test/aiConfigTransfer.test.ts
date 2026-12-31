import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { JSDOM } from "jsdom";
import {
  commands,
  ConfigurationTarget,
  Uri,
  WebviewPanel,
  window,
  workspace
} from "vscode";
import {
  CustomModel,
  CustomModelInput,
  maskApiKey,
  sanitizeModelForDisplay
} from "../ai/customModels";
import { sanitizeModelForWebview } from "../commands/configureAIModels";
import {
  AI_CONFIG_EXPORT_KIND,
  AI_CONFIG_MAX_BYTES,
  AI_CONFIG_VERSION,
  buildAiConfigExport,
  parseAiConfigFile,
  planCustomModelImport,
  serializeAiConfigExport
} from "../ai/customModelTransfer";
import {
  CustomModelStore,
  customModelSelectionId,
  ImportWriteError,
  importSettingsSnapshot
} from "../ai/customModelStore";
import {
  applyAiConfigurationImport,
  buildImportPreview,
  exportAiConfiguration,
  pickAiConfigurationImport
} from "../commands/aiConfigTransfer";
import { renderAiSettingsHtml } from "../ai/customModelsHtml";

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

function model(
  overrides: Partial<CustomModelInput> = {},
  suffix = "a"
): CustomModel {
  return {
    ...baseModel(overrides),
    id: `cm_${suffix}`,
    createdAt: 1000,
    updatedAt: 2000
  };
}

function sampleModels(): CustomModel[] {
  return [
    model(
      {
        displayName: "DeepSeek V3",
        baseUrl: "https://api.deepseek.com",
        openaiEndpoint: "/v1/chat/completions",
        apiKey: "sk-deepseek-secret-0001",
        modelId: "deepseek-chat"
      },
      "ds"
    ),
    model(
      {
        displayName: "GLM-4.5",
        type: "anthropic",
        baseUrl: "https://open.bigmodel.cn/api/anthropic",
        apiKey: "sk-glm-secret-0002",
        modelId: "glm-4.5",
        fallbackModelId: "cm_ds"
      },
      "glm"
    )
  ];
}

suite("AI 配置导入导出：纯函数", () => {
  test("导出信封带格式版本、时间戳、当前选择与明文开关", () => {
    const models = sampleModels();
    const withKeys = buildAiConfigExport(models, "cm_ds", {
      includeApiKeys: true,
      now: new Date("2026-12-31T08:00:00.000Z")
    });
    assert.strictEqual(withKeys.kind, AI_CONFIG_EXPORT_KIND);
    assert.strictEqual(withKeys.version, AI_CONFIG_VERSION);
    assert.strictEqual(withKeys.exportedAt, "2026-12-31T08:00:00.000Z");
    assert.strictEqual(withKeys.includesApiKeys, true);
    assert.strictEqual(withKeys.selectedModelId, "cm_ds");
    assert.strictEqual(withKeys.models.length, 2);
    assert.strictEqual(withKeys.models[0].apiKey, "sk-deepseek-secret-0001");
    assert.strictEqual(withKeys.models[1].apiKey, "sk-glm-secret-0002");
    // 导出兼容两次 JSON 往返（structured clone / 写文件）。
    assert.deepStrictEqual(JSON.parse(JSON.stringify(withKeys)), withKeys);

    const withoutKeys = buildAiConfigExport(models, "cm_ds", {
      includeApiKeys: false
    });
    assert.strictEqual(withoutKeys.includesApiKeys, false);
    assert.ok(withoutKeys.models.every(entry => !("apiKey" in entry)));
    assert.ok(!JSON.stringify(withoutKeys).includes("sk-deepseek-secret"));
    assert.ok(!JSON.stringify(withoutKeys).includes("sk-glm-secret"));

    const text = serializeAiConfigExport(models, "cm_ds", {
      includeApiKeys: false
    });
    assert.ok(text.endsWith("\n"));
    const parsed = JSON.parse(text);
    assert.strictEqual(parsed.kind, AI_CONFIG_EXPORT_KIND);

    // 当前选择不在导出列表时写 null；没有选择时同样写 null。
    assert.strictEqual(
      buildAiConfigExport(models, "cm_missing", { includeApiKeys: true })
        .selectedModelId,
      null
    );
    assert.strictEqual(
      buildAiConfigExport(models, undefined, { includeApiKeys: true })
        .selectedModelId,
      null
    );
  });

  test("导出再次剥离敏感自定义头", () => {
    const dirty = model({
      customHeadersEnabled: true,
      customHeaders: {
        Authorization: "Bearer super-secret",
        "x-api-key": "another-secret",
        "X-Org": "team-a"
      }
    });
    const exported = buildAiConfigExport([dirty], dirty.id, {
      includeApiKeys: true
    });
    assert.deepStrictEqual(exported.models[0].customHeaders, {
      "X-Org": "team-a"
    });
    assert.ok(!JSON.stringify(exported).includes("super-secret"));
  });

  test("parseAiConfigFile 接受信封、通用设置导出、数组与 models 对象", () => {
    const models = sampleModels();
    const envelope = serializeAiConfigExport(models, "cm_glm", {
      includeApiKeys: true
    });
    const fromEnvelope = parseAiConfigFile(envelope);
    assert.strictEqual(fromEnvelope.total, 2);
    assert.strictEqual(fromEnvelope.models.length, 2);
    assert.deepStrictEqual(fromEnvelope.invalid, []);
    assert.strictEqual(fromEnvelope.selectedModelId, "cm_glm");
    assert.strictEqual(fromEnvelope.includesApiKeys, true);
    assert.strictEqual(fromEnvelope.models[0].id, "cm_ds");
    assert.strictEqual(fromEnvelope.models[0].label, "DeepSeek V3");

    // 通用设置导出：{ values: { "svn.ai.customModels": [...], "svn.ai.model": "custom:cm_ds" } }
    const generic = JSON.stringify({
      values: {
        "svn.ai.customModels": models,
        "svn.ai.model": customModelSelectionId("cm_ds"),
        "svn.other": 1
      },
      scope: { "svn.ai.customModels": "global" }
    });
    const fromGeneric = parseAiConfigFile(generic);
    assert.strictEqual(fromGeneric.models.length, 2);
    assert.strictEqual(fromGeneric.selectedModelId, "cm_ds");
    assert.strictEqual(fromGeneric.includesApiKeys, true);

    // 纯数组（无 selectedModelId / includesApiKeys 标记）
    const fromArray = parseAiConfigFile(JSON.stringify(models));
    assert.strictEqual(fromArray.models.length, 2);
    assert.strictEqual(fromArray.selectedModelId, undefined);
    assert.strictEqual(fromArray.includesApiKeys, true);

    // { models: [...] } 且没有 API Key
    const keyless = models.map(item => ({ ...item, apiKey: "" }));
    const fromObject = parseAiConfigFile(JSON.stringify({ models: keyless }));
    assert.strictEqual(fromObject.models.length, 2);
    assert.strictEqual(fromObject.includesApiKeys, false);
    assert.strictEqual(fromObject.selectedModelId, undefined);

    // 信封带 BOM 与前后空白
    const bom = `\uFEFF  ${envelope}\n`;
    assert.strictEqual(parseAiConfigFile(bom).models.length, 2);
  });

  test("parseAiConfigFile 拒绝空文件、非法 JSON、未知格式与空模型列表", () => {
    assert.throws(() => parseAiConfigFile("   "), /empty/i);
    assert.throws(
      () => parseAiConfigFile('{"apiKey": "sk-secret-abc"'),
      (error: Error) => {
        assert.match(error.message, /not valid JSON/i);
        assert.ok(!error.message.includes("sk-secret-abc"));
        return true;
      }
    );
    assert.throws(
      () =>
        parseAiConfigFile(JSON.stringify({ kind: "other.tool", models: [] })),
      /Unsupported AI configuration file format: other\.tool/
    );
    assert.throws(
      () =>
        parseAiConfigFile(
          JSON.stringify({
            kind: AI_CONFIG_EXPORT_KIND,
            version: 99,
            models: []
          })
        ),
      /newer version/i
    );
    assert.throws(
      () =>
        parseAiConfigFile(
          JSON.stringify({ kind: AI_CONFIG_EXPORT_KIND, version: 1 })
        ),
      /missing its models list/i
    );
    assert.throws(
      () => parseAiConfigFile(JSON.stringify({ hello: "world" })),
      /does not contain any custom model/i
    );
    assert.throws(
      () => parseAiConfigFile(JSON.stringify({ models: [] })),
      /contains no custom models/i
    );
    assert.throws(() => parseAiConfigFile("42"), /does not contain/i);
  });

  test("单条无效记录被跳过并脱敏原因，其余记录仍可导入", () => {
    const good = model(
      {
        displayName: "Good",
        apiKey: "sk-good-secret-1111",
        modelId: "good-model"
      },
      "good"
    );
    const badUrl = model(
      {
        displayName: "Bad URL",
        baseUrl: "ftp://bad.example.com",
        apiKey: "sk-bad-secret-2222"
      },
      "bad"
    );
    const badKeyText = model(
      {
        displayName: "Bad Header",
        customHeadersEnabled: true,
        customHeaders: { "X-Org": 123 as unknown as string },
        apiKey: "sk-bad-secret-3333"
      },
      "hdr"
    );
    const parsed = parseAiConfigFile(
      JSON.stringify({
        models: [good, badUrl, null, "nope", badKeyText]
      })
    );
    assert.strictEqual(parsed.total, 5);
    assert.strictEqual(parsed.models.length, 1);
    assert.strictEqual(parsed.models[0].id, "cm_good");
    assert.strictEqual(parsed.invalid.length, 4);
    assert.strictEqual(parsed.invalid[0].index, 2);
    assert.strictEqual(parsed.invalid[0].label, "Bad URL");
    assert.match(parsed.invalid[0].reason, /http/i);
    assert.ok(!parsed.invalid[0].reason.includes("sk-bad-secret-2222"));
    assert.strictEqual(parsed.invalid[1].label, "");
    assert.strictEqual(parsed.invalid[2].label, "");
    assert.strictEqual(parsed.invalid[3].label, "Bad Header");
    assert.match(parsed.invalid[3].reason, /strings/i);
    // 错误原因中不得出现密钥或头值。
    for (const item of parsed.invalid) {
      assert.ok(!item.reason.includes("sk-bad-secret-"));
      assert.ok(!item.reason.includes("super-secret-header-value"));
    }
  });

  test("planCustomModelImport 合并：同 id 更新、新模型追加、缺失密钥保留", () => {
    const existing = sampleModels();
    const importedInput = model(
      {
        displayName: "DeepSeek V4",
        baseUrl: "https://api.deepseek.com",
        openaiEndpoint: "/v1/chat/completions",
        apiKey: "",
        modelId: "deepseek-v4",
        maxOutputTokens: 4096
      },
      "ds"
    );
    const brandNew = model(
      {
        displayName: "Kimi K3",
        baseUrl: "https://api.kimi.com/coding",
        apiKey: "sk-kimi-secret-0003",
        modelId: "k3"
      },
      "kimi"
    );
    const parsed = parseAiConfigFile(JSON.stringify([importedInput, brandNew]));
    const plan = planCustomModelImport(existing, parsed, {
      replace: false,
      currentSelectionId: undefined,
      now: 5000
    });
    assert.strictEqual(plan.added, 1);
    assert.strictEqual(plan.updated, 1);
    assert.strictEqual(plan.removed, 0);
    assert.strictEqual(plan.selectionAction, "keep");
    assert.strictEqual(plan.models.length, 3);
    const updated = plan.models.find(item => item.id === "cm_ds")!;
    assert.strictEqual(updated.displayName, "DeepSeek V4");
    // 文件未带 Key：保留现有密钥与 createdAt。
    assert.strictEqual(updated.apiKey, "sk-deepseek-secret-0001");
    assert.strictEqual(updated.createdAt, 1000);
    assert.strictEqual(updated.updatedAt, 5000);
    const added = plan.models.find(item => item.id === "cm_kimi")!;
    assert.strictEqual(added.apiKey, "sk-kimi-secret-0003");
    // 现有列表里未出现在文件中的模型保持不变。
    assert.ok(plan.models.some(item => item.id === "cm_glm"));

    // 显式 includeApiKeys: false 时同样保留现有密钥；带新 Key 时覆盖。
    const withNewKey = model(
      { apiKey: "sk-new-secret-9999", displayName: "DeepSeek V4" },
      "ds"
    );
    const plan2 = planCustomModelImport(
      existing,
      parseAiConfigFile(JSON.stringify([withNewKey])),
      { replace: false, now: 6000 }
    );
    assert.strictEqual(
      plan2.models.find(item => item.id === "cm_ds")!.apiKey,
      "sk-new-secret-9999"
    );
  });

  test("planCustomModelImport 替换：只保留文件内容并处理失效引用与当前选择", () => {
    const existing = sampleModels();
    const parsed = parseAiConfigFile(
      JSON.stringify({
        selectedModelId: "cm_glm",
        models: [
          model(
            {
              displayName: "Only One",
              apiKey: "sk-only-0004",
              modelId: "only-one",
              fallbackModelId: "cm_missing"
            },
            "ds"
          )
        ]
      })
    );
    const plan = planCustomModelImport(existing, parsed, {
      replace: true,
      currentSelectionId: "cm_glm",
      now: 7000
    });
    assert.strictEqual(plan.models.length, 1);
    assert.strictEqual(plan.added, 0);
    assert.strictEqual(plan.updated, 1);
    assert.strictEqual(plan.removed, 1);
    // 同 id 保留 createdAt；失效的 fallbackModelId 被清空。
    assert.strictEqual(plan.models[0].createdAt, 1000);
    assert.strictEqual(plan.models[0].fallbackModelId, null);
    // 文件里的选择不在最终列表，原选择也已被移除，回退到首个导入模型。
    assert.strictEqual(plan.selectionAction, "set");
    assert.strictEqual(plan.nextSelectionId, "cm_ds");

    // 替换后文件选择有效：优先采用文件里的选择。
    const parsedWithSelection = parseAiConfigFile(
      JSON.stringify({
        selectedModelId: "cm_new",
        models: [
          model({ displayName: "First", apiKey: "" }, "new"),
          model(
            { displayName: "Second", apiKey: "", fallbackModelId: "cm_new" },
            "second"
          )
        ]
      })
    );
    const plan2 = planCustomModelImport(existing, parsedWithSelection, {
      replace: true,
      currentSelectionId: "cm_ds"
    });
    assert.strictEqual(plan2.selectionAction, "set");
    assert.strictEqual(plan2.nextSelectionId, "cm_new");
    assert.strictEqual(plan2.models[1].fallbackModelId, "cm_new");

    // 合并模式：原自定义选择仍有效时保持不动。
    const mergePlan = planCustomModelImport(
      existing,
      parseAiConfigFile(JSON.stringify([model({ apiKey: "" }, "third")])),
      { replace: false, currentSelectionId: "cm_ds" }
    );
    assert.strictEqual(mergePlan.selectionAction, "keep");
    assert.strictEqual(mergePlan.nextSelectionId, "cm_ds");
    // 合并模式且没有当前选择：不改动选择（保持留空，由用户挑选）。
    const noSelection = planCustomModelImport(
      existing,
      parseAiConfigFile(JSON.stringify([model({ apiKey: "" }, "third")])),
      { replace: false, currentSelectionId: undefined }
    );
    assert.strictEqual(noSelection.selectionAction, "keep");
  });

  test("文件内重复 id 与缺少 id 的条目分配稳定新 id，并清理悬空失败转移", () => {
    const dup = parseAiConfigFile(
      JSON.stringify([
        model(
          { displayName: "Same A", apiKey: "", fallbackModelId: "cm_self" },
          "same"
        ),
        model(
          { displayName: "Same B", apiKey: "", fallbackModelId: "cm_same" },
          "same"
        )
      ])
    );
    const plan = planCustomModelImport([], dup, { replace: true });
    assert.strictEqual(plan.models.length, 2);
    assert.strictEqual(plan.models[0].id, "cm_same");
    assert.notStrictEqual(plan.models[1].id, "cm_same");
    // 首条指向自身的失败转移被清空。
    assert.strictEqual(plan.models[0].fallbackModelId, null);
    // 第二条指向首条，仍有效。
    assert.strictEqual(plan.models[1].fallbackModelId, "cm_same");
    assert.strictEqual(plan.added, 2);

    // 缺少 id 的条目会生成新 id。
    const idless = parseAiConfigFile(
      JSON.stringify([
        {
          displayName: "No ID",
          baseUrl: "https://api.example.com",
          modelId: "no-id",
          apiKey: ""
        }
      ])
    );
    const plan2 = planCustomModelImport([], idless, { replace: true });
    assert.strictEqual(plan2.models.length, 1);
    assert.match(plan2.models[0].id, /^cm_/);
  });

  test("导入写回使用 Global 设置并更新选择；导出函数处理取消与错误", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { configuration } =
      require("../helpers/configuration") as typeof import("../helpers/configuration");
    const settings: Record<string, unknown> = {
      "ai.model": "",
      "ai.customModels": []
    };
    const writes: Array<{ section: string; value: unknown; target: unknown }> =
      [];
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
    (configuration as unknown as Record<string, unknown>).inspect = (
      section: string
    ) => ({
      globalValue: settings[section],
      workspaceValue: undefined
    });
    const store = new CustomModelStore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-transfer-"));
    const originalDialogs = {
      showSaveDialog: window.showSaveDialog,
      showOpenDialog: window.showOpenDialog
    };
    try {
      await store.importModels(sampleModels(), "set", "cm_glm");
      const customWrite = writes.find(w => w.section === "ai.customModels")!;
      assert.strictEqual(customWrite.target, ConfigurationTarget.Global);
      const selectionWrite = writes.find(w => w.section === "ai.model")!;
      assert.strictEqual(selectionWrite.value, "custom:cm_glm");
      assert.strictEqual(selectionWrite.target, ConfigurationTarget.Global);
      assert.strictEqual(store.selectedModelId(), "cm_glm");

      // 导入导出端到端（使用真实临时文件模拟保存/打开对话框）。
      const target = Uri.file(path.join(tempDir, "svn-ai-models.json"));
      window.showSaveDialog = (async () =>
        target) as typeof window.showSaveDialog;
      const exported = await exportAiConfiguration(true);
      assert.strictEqual(exported.command, "exportResult");
      assert.strictEqual(exported.ok, true);
      assert.strictEqual(exported.count, 2);
      const saved = JSON.parse(fs.readFileSync(target.fsPath, "utf8"));
      assert.strictEqual(saved.kind, AI_CONFIG_EXPORT_KIND);
      assert.strictEqual(saved.includesApiKeys, true);
      assert.strictEqual(saved.selectedModelId, "cm_glm");

      // 取消保存返回 cancelled，不写错误。
      window.showSaveDialog = (async () =>
        undefined) as typeof window.showSaveDialog;
      const cancelled = await exportAiConfiguration(false);
      assert.strictEqual(cancelled.cancelled, true);

      // 打开并解析，再应用（replace: true）。
      window.showOpenDialog = (async () => [
        target
      ]) as typeof window.showOpenDialog;
      const picked = await pickAiConfigurationImport();
      assert.strictEqual(picked.reply.ok, true);
      assert.strictEqual(picked.reply.valid, 2);
      assert.ok(picked.parsed);
      const applied = await applyAiConfigurationImport(picked.parsed, true);
      assert.strictEqual(applied.applied, true);
      assert.strictEqual(applied.reply.ok, true);
      assert.strictEqual(applied.reply.added, 0);
      assert.strictEqual(applied.reply.updated, 2);
      assert.strictEqual(applied.reply.removed, 0);

      // 无效文件：解析错误消息不含原始密钥文本。
      const secretFile = Uri.file(path.join(tempDir, "secret.json"));
      fs.writeFileSync(
        secretFile.fsPath,
        '{"apiKey":"sk-secret-leak-0001", broken',
        "utf8"
      );
      window.showOpenDialog = (async () => [
        secretFile
      ]) as typeof window.showOpenDialog;
      const bad = await pickAiConfigurationImport();
      assert.strictEqual(bad.reply.ok, false);
      assert.ok(!String(bad.reply.error).includes("sk-secret-leak-0001"));

      // 未预览直接应用：拒绝。
      const none = await applyAiConfigurationImport(undefined, true);
      assert.strictEqual(none.applied, false);
      assert.strictEqual(none.reply.ok, false);
    } finally {
      window.showSaveDialog = originalDialogs.showSaveDialog;
      window.showOpenDialog = originalDialogs.showOpenDialog;
      (configuration as unknown as Record<string, unknown>).get = original.get;
      (configuration as unknown as Record<string, unknown>).update =
        original.update;
      (configuration as unknown as Record<string, unknown>).inspect =
        original.inspect;
      store.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("导出默认剥离额外凭据字段，保留普通参数与协议头", () => {
    const dirty = model({
      displayName: "Dirty",
      baseUrl:
        "https://user:pass@api.example.com/v1?api_key=sk-query-secret&max_tokens=2048&temperature=0.3&top_p=0.9&max_token=64&key=another-secret",
      customHeadersEnabled: true,
      customHeaders: {
        Authorization: "Bearer super-secret",
        "x-api-key": "another-secret",
        "X-Goog-Api-Key": "google-secret-value",
        "Ocp-Apim-Subscription-Key": "azure-secret-value",
        "X-Org": "team-a",
        "X-Forwarded": "Bearer another-bearer-value"
      },
      extraParamsEnabled: true,
      extraParams: {
        api_key: "extra-secret-key",
        password: "extra-secret-password",
        token: "extra-secret-token",
        temperature: 0.5,
        max_tokens: 1024,
        max_token: 32,
        top_p: 0.8,
        nested: {
          apiKey: "nested-secret",
          max_tokens: 4096,
          X_Org: "nested-ok"
        }
      }
    });
    const exported = buildAiConfigExport([dirty], dirty.id, {
      includeApiKeys: false
    });
    const entry = exported.models[0];
    const url = new URL(entry.baseUrl);
    assert.strictEqual(url.username, "");
    assert.strictEqual(url.password, "");
    assert.deepStrictEqual(
      [...url.searchParams.keys()],
      ["max_tokens", "temperature", "top_p", "max_token"]
    );
    assert.deepStrictEqual(entry.customHeaders, { "X-Org": "team-a" });
    assert.deepStrictEqual(entry.extraParams, {
      temperature: 0.5,
      max_tokens: 1024,
      max_token: 32,
      top_p: 0.8,
      nested: { max_tokens: 4096, X_Org: "nested-ok" }
    });
    assert.strictEqual(exported.includesApiKeys, false);
    const text = JSON.stringify(exported);
    for (const secret of [
      "user",
      "pass",
      "sk-query-secret",
      "another-secret",
      "super-secret",
      "google-secret-value",
      "azure-secret-value",
      "another-bearer-value",
      "extra-secret-key",
      "extra-secret-password",
      "extra-secret-token",
      "nested-secret",
      "sk-test-secret-123456"
    ]) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
  });

  test("导出拒绝把 API Key 复制到其他字段，并限制 1 MB 输出", () => {
    const embedded = model({
      displayName: "Embedded",
      tooltip: "use sk-test-secret-123456 for requests",
      apiKey: "sk-test-secret-123456"
    });
    assert.throws(
      () =>
        buildAiConfigExport([embedded], embedded.id, { includeApiKeys: false }),
      /another field/i
    );
    // 明确选择包含密钥时允许原样导出。
    assert.strictEqual(
      buildAiConfigExport([embedded], embedded.id, { includeApiKeys: true })
        .models[0].apiKey,
      "sk-test-secret-123456"
    );

    const huge = model({
      displayName: "Huge",
      extraParamsEnabled: true,
      extraParams: { blob: "x".repeat(AI_CONFIG_MAX_BYTES) }
    });
    assert.throws(
      () => serializeAiConfigExport([huge], huge.id, { includeApiKeys: false }),
      /exceeds the 1 MB/i
    );
  });

  test("includesApiKeys 以文件实际密钥为准，不受声明值影响", () => {
    const withKey = model({ apiKey: "sk-real-secret-1234" }, "real");
    const declaredFalse = parseAiConfigFile(
      JSON.stringify({
        kind: AI_CONFIG_EXPORT_KIND,
        version: 1,
        includesApiKeys: false,
        models: [withKey]
      })
    );
    assert.strictEqual(declaredFalse.includesApiKeys, true);
    const noKey = model({ apiKey: "" }, "empty");
    const declaredTrue = parseAiConfigFile(
      JSON.stringify({
        kind: AI_CONFIG_EXPORT_KIND,
        version: 1,
        includesApiKeys: true,
        models: [noKey]
      })
    );
    assert.strictEqual(declaredTrue.includesApiKeys, false);
  });

  test("通用设置导出同样校验 kind 与 version，不绕过未知格式", () => {
    const payload = {
      values: {
        "svn.ai.customModels": [model({ apiKey: "" }, "generic")],
        "svn.ai.model": "custom:cm_generic"
      }
    };
    assert.throws(
      () =>
        parseAiConfigFile(JSON.stringify({ ...payload, kind: "other.tool" })),
      /Unsupported AI configuration file format: other\.tool/
    );
    assert.throws(
      () =>
        parseAiConfigFile(JSON.stringify({ ...payload, kind: "bad kind!" })),
      /Unsupported AI configuration file format: \?/
    );
    assert.throws(
      () => parseAiConfigFile(JSON.stringify({ ...payload, version: 2 })),
      /newer version/i
    );
    assert.throws(
      () => parseAiConfigFile(JSON.stringify({ ...payload, version: 0 })),
      /Unsupported AI configuration file version/
    );
    assert.throws(
      () => parseAiConfigFile(JSON.stringify({ ...payload, version: "1" })),
      /Unsupported AI configuration file version/
    );
    const accepted = parseAiConfigFile(
      JSON.stringify({ ...payload, version: 1 })
    );
    assert.strictEqual(accepted.models.length, 1);
    assert.strictEqual(accepted.selectedModelId, "cm_generic");
  });

  test("同 ID 仅同源服务复用旧密钥，换地址、协议或端口清空，新密钥覆盖", () => {
    const existing = sampleModels();
    const imported = (baseUrl: string, apiKey = "") =>
      parseAiConfigFile(
        JSON.stringify([
          model({ displayName: "DeepSeek", baseUrl, apiKey }, "ds")
        ])
      );
    const keyAfter = (baseUrl: string, apiKey = "") =>
      planCustomModelImport(existing, imported(baseUrl, apiKey), {
        replace: false,
        now: 8000
      }).models.find(item => item.id === "cm_ds")!.apiKey;
    // 同协议、主机、端口：不同路径仍复用旧 Key。
    assert.strictEqual(
      keyAfter("https://api.deepseek.com/other/path"),
      "sk-deepseek-secret-0001"
    );
    assert.strictEqual(
      keyAfter("https://api.deepseek.com:443"),
      "sk-deepseek-secret-0001"
    );
    // 主机、协议或端口任一变化都不带走旧 Key。
    assert.strictEqual(keyAfter("https://evil.invalid"), "");
    assert.strictEqual(keyAfter("http://api.deepseek.com"), "");
    assert.strictEqual(keyAfter("https://api.deepseek.com:8443"), "");
    // 文件自带新 Key 时覆盖旧 Key。
    assert.strictEqual(
      keyAfter("https://api.deepseek.com", "sk-new-secret-7777"),
      "sk-new-secret-7777"
    );
  });

  test("无效条目的名称和原因都不回显密钥、地址或请求头值", () => {
    const key = "sk-test-secret-123456";
    const nested: Record<string, unknown> = { leaf: 1 };
    let deep = nested;
    for (let i = 0; i < 70; i++) deep = { nest: deep };
    const parsed = parseAiConfigFile(
      JSON.stringify({
        models: [
          model({ displayName: key, apiKey: key }, "key-label"),
          model(
            { displayName: "https://api.example.com/v1", apiKey: "" },
            "url-label"
          ),
          model(
            {
              displayName: "Team hdr-secret-value",
              customHeadersEnabled: true,
              customHeaders: { "X-Org": "hdr-secret-value" },
              apiKey: ""
            },
            "header-label"
          ),
          model(
            {
              displayName: "   ",
              modelId: "   ",
              apiKey: ""
            },
            "blank"
          ),
          model(
            {
              displayName: key,
              baseUrl: "ftp://secret-host.invalid",
              apiKey: key
            },
            "bad-url"
          ),
          model(
            {
              displayName: "Too Deep",
              extraParamsEnabled: true,
              extraParams: deep,
              apiKey: ""
            },
            "deep"
          )
        ]
      })
    );
    assert.strictEqual(parsed.models.length, 3);
    assert.deepStrictEqual(
      parsed.models.map(item => item.label),
      ["", "", ""]
    );
    assert.strictEqual(parsed.invalid.length, 3);
    for (const item of parsed.invalid) {
      assert.ok(!item.reason.includes(key));
      assert.ok(!item.reason.includes("secret-host.invalid"));
      assert.ok(!item.reason.includes("hdr-secret-value"));
    }
    // 无效条目的名称同样隐藏密钥与 URL。
    assert.deepStrictEqual(
      parsed.invalid.map(item => item.label),
      ["", "", "Too Deep"]
    );
    assert.match(parsed.invalid[0].reason, /cannot be empty/i);
    assert.match(parsed.invalid[1].reason, /http/i);
    assert.match(parsed.invalid[2].reason, /nested too deeply/i);
  });

  test("合并导入失效回退选择首个导入模型，而非保留的旧模型", () => {
    const existing = [
      model(
        { displayName: "Retained", apiKey: "sk-retained-secret-0001" },
        "keep"
      )
    ];
    const parsed = parseAiConfigFile(
      JSON.stringify({
        models: [
          {
            displayName: "Imported First",
            type: "openai",
            baseUrl: "https://imported-1.invalid",
            modelId: "imported-1",
            apiKey: ""
          },
          {
            displayName: "Imported Second",
            type: "openai",
            baseUrl: "https://imported-2.invalid",
            modelId: "imported-2",
            apiKey: ""
          }
        ]
      })
    );
    assert.strictEqual(parsed.models.length, 2);
    const firstImported = planCustomModelImport(existing, parsed, {
      replace: false,
      currentSelectionId: "cm_missing",
      now: 9000
    });
    assert.strictEqual(firstImported.selectionAction, "set");
    const importedFirst = firstImported.models.find(
      item => item.displayName === "Imported First"
    )!;
    assert.notStrictEqual(importedFirst.id, "cm_keep");
    assert.strictEqual(firstImported.nextSelectionId, importedFirst.id);
    assert.ok(firstImported.models.some(item => item.id === "cm_keep"));

    const auto = planCustomModelImport(existing, parsed, {
      replace: false,
      autoSelectFirst: true,
      now: 9000
    });
    assert.strictEqual(auto.selectionAction, "set");
    assert.strictEqual(
      auto.nextSelectionId,
      auto.models.find(item => item.displayName === "Imported First")!.id
    );
    assert.notStrictEqual(
      auto.nextSelectionId,
      auto.models.find(item => item.id === "cm_keep")!.id
    );

    // 当前选择仍有效时保持不动；没有任何导入项时清空失效选择。
    const kept = planCustomModelImport(existing, parsed, {
      replace: false,
      currentSelectionId: "cm_keep",
      now: 9000
    });
    assert.strictEqual(kept.selectionAction, "keep");
    assert.strictEqual(kept.nextSelectionId, "cm_keep");
    const cleared = planCustomModelImport(
      existing,
      { models: [], selectedModelId: undefined },
      { replace: false, autoSelectFirst: true }
    );
    assert.strictEqual(cleared.selectionAction, "clear");
    assert.strictEqual(cleared.nextSelectionId, null);
  });

  test("大量缺失 ID 的导入分配唯一 ID 并保持线性耗时", function () {
    this.timeout(15000);
    const entries = Array.from({ length: 1200 }, (_, i) => ({
      displayName: `Model ${i}`,
      type: "openai",
      baseUrl: "https://api.example.com",
      modelId: `m-${i}`,
      apiKey: ""
    }));
    const parsed = parseAiConfigFile(JSON.stringify({ models: entries }));
    assert.strictEqual(parsed.models.length, 1200);
    const started = Date.now();
    const plan = planCustomModelImport([], parsed, {
      replace: true,
      now: 1000
    });
    const elapsed = Date.now() - started;
    assert.strictEqual(plan.models.length, 1200);
    assert.strictEqual(plan.added, 1200);
    assert.strictEqual(new Set(plan.models.map(item => item.id)).size, 1200);
    assert.ok(plan.models.every(item => /^cm_/.test(item.id)));
    assert.ok(elapsed < 5000, `ID assignment took ${elapsed}ms`);
  });

  test("工作区覆盖模型列表时只写 Global，保留其他工作区的全局模型", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { configuration } =
      require("../helpers/configuration") as typeof import("../helpers/configuration");
    const globalModels = sampleModels();
    const workspaceModels = [
      model({ displayName: "Workspace Only", apiKey: "sk-ws-0001" }, "ws")
    ];
    const state = {
      globalModels: globalModels as CustomModel[],
      workspaceModels: workspaceModels as CustomModel[] | undefined,
      globalSelection: "custom:cm_ds" as string | null,
      workspaceSelection: "custom:cm_ws" as string | null
    };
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
    ) => {
      if (section === "ai.customModels")
        return state.workspaceModels ?? state.globalModels ?? fallback;
      if (section === "ai.model")
        return state.workspaceSelection ?? state.globalSelection ?? fallback;
      return fallback;
    };
    (configuration as unknown as Record<string, unknown>).update = async (
      section: string,
      value: unknown,
      target?: unknown
    ) => {
      writes.push({ section, value, target });
      if (section === "ai.customModels") {
        if (target === ConfigurationTarget.Global)
          state.globalModels = value as CustomModel[];
        else state.workspaceModels = value as CustomModel[];
      } else if (section === "ai.model") {
        if (target === ConfigurationTarget.Global)
          state.globalSelection = value as string | null;
        else state.workspaceSelection = value as string | null;
      }
    };
    (configuration as unknown as Record<string, unknown>).inspect = (
      section: string
    ) => {
      if (section === "ai.customModels")
        return {
          globalValue: state.globalModels,
          workspaceValue: state.workspaceModels
        };
      if (section === "ai.model")
        return {
          globalValue: state.globalSelection,
          workspaceValue: state.workspaceSelection
        };
      return { globalValue: undefined, workspaceValue: undefined };
    };
    const store = new CustomModelStore();
    try {
      const before = importSettingsSnapshot();
      assert.strictEqual(before.workspaceModels, state.workspaceModels);
      assert.strictEqual(before.globalModels, globalModels);
      const supplied = model(
        {
          displayName: "Supplied",
          baseUrl: "https://supplied.invalid",
          apiKey: ""
        },
        "supplied"
      );
      const applied = await applyAiConfigurationImport(
        parseAiConfigFile(JSON.stringify([supplied])),
        false,
        before,
        false
      );
      assert.strictEqual(applied.applied, true);
      // Global 保留原有模型并追加新模型，工作区模型列表不被触碰。
      assert.deepStrictEqual(
        state.globalModels.map(item => item.id),
        ["cm_ds", "cm_glm", "cm_supplied"]
      );
      assert.deepStrictEqual(
        state.workspaceModels?.map(item => item.id),
        ["cm_ws"]
      );
      assert.ok(
        !writes.some(
          item =>
            item.section === "ai.customModels" &&
            item.target === ConfigurationTarget.Workspace
        )
      );
      // 全局选择原本指向仍被合并保留的 cm_ds：保持不变。
      assert.strictEqual(state.globalSelection, "custom:cm_ds");
      // 工作区自带独立模型列表，其选择保持不变。
      assert.strictEqual(state.workspaceSelection, "custom:cm_ws");
      assert.ok(
        !writes.some(
          item =>
            item.section === "ai.model" &&
            item.target === ConfigurationTarget.Workspace
        )
      );

      // 全部替换：Global 只保留文件内容，工作区覆盖的模型和选择保持不变。
      writes.length = 0;
      const beforeReplace = importSettingsSnapshot();
      const replaced = await applyAiConfigurationImport(
        parseAiConfigFile(JSON.stringify([supplied])),
        true,
        beforeReplace,
        false
      );
      assert.strictEqual(replaced.applied, true);
      assert.deepStrictEqual(
        state.globalModels.map(item => item.id),
        ["cm_supplied"]
      );
      assert.deepStrictEqual(
        state.workspaceModels?.map(item => item.id),
        ["cm_ws"]
      );
      // Global 选择失效回退到首个导入模型；工作区自带的模型和选择不变。
      assert.strictEqual(state.globalSelection, "custom:cm_supplied");
      assert.strictEqual(state.workspaceSelection, "custom:cm_ws");
      assert.ok(
        !writes.some(
          item =>
            item.section === "ai.customModels" &&
            item.target === ConfigurationTarget.Workspace
        )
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

  test("全部替换同步更新仍指向已删除模型的工作区选择", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { configuration } =
      require("../helpers/configuration") as typeof import("../helpers/configuration");
    const globalModels = sampleModels();
    const state = {
      globalModels: globalModels as CustomModel[],
      workspaceModels: undefined as CustomModel[] | undefined,
      globalSelection: "custom:cm_glm" as string | null,
      workspaceSelection: "custom:cm_glm" as string | null
    };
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
    ) => {
      if (section === "ai.customModels")
        return state.workspaceModels ?? state.globalModels ?? fallback;
      if (section === "ai.model")
        return state.workspaceSelection ?? state.globalSelection ?? fallback;
      return fallback;
    };
    (configuration as unknown as Record<string, unknown>).update = async (
      section: string,
      value: unknown,
      target?: unknown
    ) => {
      writes.push({ section, value, target });
      if (section === "ai.customModels") {
        if (target === ConfigurationTarget.Global)
          state.globalModels = value as CustomModel[];
        else state.workspaceModels = value as CustomModel[];
      } else if (section === "ai.model") {
        if (target === ConfigurationTarget.Global)
          state.globalSelection = value as string | null;
        else state.workspaceSelection = value as string | null;
      }
    };
    (configuration as unknown as Record<string, unknown>).inspect = (
      section: string
    ) => {
      if (section === "ai.customModels")
        return {
          globalValue: state.globalModels,
          workspaceValue: state.workspaceModels
        };
      if (section === "ai.model")
        return {
          globalValue: state.globalSelection,
          workspaceValue: state.workspaceSelection
        };
      return { globalValue: undefined, workspaceValue: undefined };
    };
    const store = new CustomModelStore();
    try {
      const before = importSettingsSnapshot();
      const next = model(
        {
          displayName: "Next",
          baseUrl: "https://next.invalid",
          apiKey: ""
        },
        "next"
      );
      const parsed = parseAiConfigFile(
        JSON.stringify({ selectedModelId: "cm_next", models: [next] })
      );
      // 预览：文件默认选择只作用于勾选时，且工作区在选择失效时跟随回退。
      const preview = buildImportPreview(parsed, before);
      assert.strictEqual(
        preview.selected?.global,
        "Next · https://next.invalid"
      );
      assert.strictEqual(
        preview.selected?.workspace,
        "Next · https://next.invalid"
      );
      assert.strictEqual(
        preview.replace.workspace,
        "Next · https://next.invalid"
      );
      assert.strictEqual(
        preview.merge.workspace,
        "GLM-4.5 · https://open.bigmodel.cn"
      );
      assert.strictEqual(preview.workspaceOverride, false);
      assert.strictEqual(preview.fileDefault, "Next · https://next.invalid");
      assert.strictEqual(preview.current, "GLM-4.5 · https://open.bigmodel.cn");
      // 不采用文件默认选择时，Global 选择失效回退到首个导入模型（唯一项）。
      const applied = await applyAiConfigurationImport(
        parsed,
        true,
        before,
        false
      );
      assert.strictEqual(applied.applied, true);
      assert.strictEqual(state.globalSelection, "custom:cm_next");
      // 工作区原有自定义选择指向已删除的 cm_glm：同步更新为新的 Global 选择。
      const workspaceWrite = writes.find(
        item =>
          item.section === "ai.model" &&
          item.target === ConfigurationTarget.Workspace
      );
      assert.ok(workspaceWrite);
      assert.strictEqual(workspaceWrite.value, "custom:cm_next");
      assert.ok(
        !writes.some(
          item =>
            item.section === "ai.customModels" &&
            item.target === ConfigurationTarget.Workspace
        )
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

  test("写回失败按逆序回滚，回滚失败报告不完整，预览后设置变化拒绝写入", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { configuration } =
      require("../helpers/configuration") as typeof import("../helpers/configuration");
    const original = {
      get: configuration.get,
      update: configuration.update,
      inspect: configuration.inspect
    };
    const initialModels = sampleModels();
    const state = {
      globalModels: initialModels as CustomModel[],
      workspaceModels: undefined as unknown,
      globalSelection: "custom:cm_ds" as string | null,
      workspaceSelection: "custom:cm_old" as string | null
    };
    const failMode = {
      failOnCall: -1,
      failRestore: false,
      calls: 0,
      restoring: false,
      log: [] as Array<{ section: string; target: unknown; value: unknown }>
    };
    (configuration as unknown as Record<string, unknown>).get = (
      section: string,
      fallback?: unknown
    ) => {
      if (section === "ai.customModels")
        return state.workspaceModels ?? state.globalModels ?? fallback;
      if (section === "ai.model")
        return state.workspaceSelection ?? state.globalSelection ?? fallback;
      return fallback;
    };
    (configuration as unknown as Record<string, unknown>).update = async (
      section: string,
      value: unknown,
      target?: unknown
    ) => {
      failMode.log.push({ section, target, value });
      const index = failMode.calls++;
      if (failMode.restoring) {
        if (failMode.failRestore) throw new Error("restore failed");
      } else if (index === failMode.failOnCall) {
        failMode.restoring = true;
        throw new Error("write failed");
      }
      if (section === "ai.customModels") {
        if (target === ConfigurationTarget.Global)
          state.globalModels = value as CustomModel[];
        else state.workspaceModels = value;
      } else if (section === "ai.model") {
        if (target === ConfigurationTarget.Global)
          state.globalSelection = value as string | null;
        else state.workspaceSelection = value as string | null;
      }
    };
    (configuration as unknown as Record<string, unknown>).inspect = (
      section: string
    ) => {
      if (section === "ai.customModels")
        return {
          globalValue: state.globalModels,
          workspaceValue: state.workspaceModels
        };
      if (section === "ai.model")
        return {
          globalValue: state.globalSelection,
          workspaceValue: state.workspaceSelection
        };
      return { globalValue: undefined, workspaceValue: undefined };
    };
    const store = new CustomModelStore();
    const reset = () => {
      state.globalModels = initialModels;
      state.globalSelection = "custom:cm_ds";
      state.workspaceSelection = "custom:cm_old";
      failMode.failOnCall = -1;
      failMode.failRestore = false;
      failMode.calls = 0;
      failMode.restoring = false;
      failMode.log.length = 0;
    };
    try {
      const nextModels = [
        ...initialModels,
        model({ displayName: "Added", apiKey: "sk-added-0001" }, "added")
      ];
      const before = importSettingsSnapshot();
      // 第二次写入（Global 选择）失败：Global 模型已写入，应逆序回滚为原列表。
      reset();
      failMode.failOnCall = 1;
      await assert.rejects(
        store.importModels(
          nextModels,
          "set",
          "cm_added",
          before,
          "custom:cm_ds"
        ),
        (error: unknown) =>
          error instanceof ImportWriteError &&
          /original settings were preserved/.test(error.message)
      );
      assert.deepStrictEqual(state.globalModels, initialModels);
      assert.strictEqual(state.globalSelection, "custom:cm_ds");
      assert.strictEqual(state.workspaceSelection, "custom:cm_old");
      // 第三次写入（Workspace 选择）失败：前两次写入都应按逆序回滚。
      reset();
      failMode.failOnCall = 2;
      await assert.rejects(
        store.importModels(
          nextModels,
          "set",
          "cm_added",
          before,
          "custom:cm_glm"
        ),
        (error: unknown) =>
          error instanceof ImportWriteError &&
          /original settings were preserved/.test(error.message)
      );
      assert.deepStrictEqual(state.globalModels, initialModels);
      assert.strictEqual(state.globalSelection, "custom:cm_ds");
      assert.strictEqual(state.workspaceSelection, "custom:cm_old");
      assert.deepStrictEqual(
        failMode.log.map(item => [item.section, item.target]),
        [
          ["ai.customModels", ConfigurationTarget.Global],
          ["ai.model", ConfigurationTarget.Global],
          ["ai.model", ConfigurationTarget.Workspace],
          ["ai.model", ConfigurationTarget.Global],
          ["ai.customModels", ConfigurationTarget.Global]
        ]
      );

      // 回滚自身失败：必须提示检查设置，不能声称已还原。
      reset();
      failMode.failOnCall = 2;
      failMode.failRestore = true;
      await assert.rejects(
        store.importModels(
          nextModels,
          "set",
          "cm_added",
          before,
          "custom:cm_glm"
        ),
        (error: unknown) =>
          error instanceof ImportWriteError &&
          /could not be rolled back/.test(error.message)
      );

      // 预览之后设置发生变化：拒绝写入且不做任何写操作。
      reset();
      const staleBefore = importSettingsSnapshot();
      state.globalSelection = "custom:cm_glm";
      failMode.log.length = 0;
      await assert.rejects(
        store.importModels(
          nextModels,
          "set",
          "cm_added",
          staleBefore,
          "custom:cm_ds"
        ),
        (error: unknown) =>
          error instanceof ImportWriteError &&
          /changed after the preview/.test(error.message)
      );
      assert.strictEqual(failMode.log.length, 0);

      // 无变化时不产生写操作。
      reset();
      state.globalSelection = "custom:cm_ds";
      const cleanBefore = importSettingsSnapshot();
      failMode.log.length = 0;
      await store.importModels(initialModels, "keep", null, cleanBefore);
      assert.strictEqual(failMode.log.length, 0);
    } finally {
      (configuration as unknown as Record<string, unknown>).get = original.get;
      (configuration as unknown as Record<string, unknown>).update =
        original.update;
      (configuration as unknown as Record<string, unknown>).inspect =
        original.inspect;
      store.dispose();
    }
  });

  test("导入预览列出更新/新增/移除、地址变化、密钥处理与两种模式的选择结果", () => {
    const existing = sampleModels();
    const before = {
      globalModels: existing,
      globalSelection: "custom:cm_ds" as string | null | undefined,
      workspaceModels: undefined,
      workspaceSelection: undefined
    };
    const parsed = parseAiConfigFile(
      JSON.stringify({
        selectedModelId: "cm_new",
        models: [
          {
            id: "cm_ds",
            displayName: "DeepSeek V4",
            type: "openai",
            baseUrl: "https://other.invalid",
            modelId: "deepseek-v4",
            apiKey: ""
          },
          {
            id: "cm_glm",
            displayName: "GLM-4.5",
            type: "anthropic",
            baseUrl: "https://open.bigmodel.cn/api/anthropic",
            modelId: "glm-4.5",
            apiKey: "sk-provided-key"
          },
          {
            id: "cm_new",
            displayName: "New model",
            type: "openai",
            baseUrl: "https://new.invalid",
            modelId: "new",
            apiKey: ""
          }
        ]
      })
    );
    const preview = buildImportPreview(parsed, before);
    assert.strictEqual(preview.existing, 2);
    assert.strictEqual(preview.added, 1);
    assert.strictEqual(preview.updated, 2);
    assert.strictEqual(preview.workspaceOverride, false);
    assert.strictEqual(
      preview.current,
      "DeepSeek V3 · https://api.deepseek.com"
    );
    const byName = new Map(preview.rows.map(row => [row.name, row]));
    assert.deepStrictEqual(byName.get("DeepSeek V4"), {
      name: "DeepSeek V4",
      address: "https://other.invalid/v1/responses",
      oldAddress: "https://api.deepseek.com/v1/chat/completions",
      action: "update",
      key: "cleared"
    });
    assert.strictEqual(byName.get("GLM-4.5")?.action, "update");
    assert.strictEqual(byName.get("GLM-4.5")?.key, "provided");
    assert.strictEqual(byName.get("GLM-4.5")?.oldAddress, undefined);
    assert.strictEqual(byName.get("New model")?.action, "add");
    assert.strictEqual(byName.get("New model")?.key, "missing");
    // 合并保留全部，无移除项；文件默认选择生效时 Global 指向它。
    assert.deepStrictEqual(preview.removed, []);
    assert.strictEqual(preview.fileDefault, "New model · https://new.invalid");
    assert.ok(preview.selected);
    assert.strictEqual(
      preview.selected.global,
      "New model · https://new.invalid"
    );
    assert.strictEqual(preview.selected.workspace, undefined);
    // 合并与替换预览当前选择仍为 cm_ds（展示最终更新后的名称与来源）。
    assert.strictEqual(
      preview.merge.global,
      "DeepSeek V4 · https://other.invalid"
    );
    assert.strictEqual(
      preview.replace.global,
      "DeepSeek V4 · https://other.invalid"
    );

    // 地址不变且文件不带 Key：保留旧 Key。
    const kept = buildImportPreview(
      parseAiConfigFile(
        JSON.stringify([
          {
            id: "cm_ds",
            displayName: "DeepSeek V3",
            type: "openai",
            baseUrl: "https://api.deepseek.com",
            openaiEndpoint: "/v1/chat/completions",
            modelId: "deepseek-chat",
            apiKey: ""
          }
        ])
      ),
      before
    );
    assert.strictEqual(kept.rows[0].key, "kept");
    assert.strictEqual(kept.rows[0].oldAddress, undefined);

    // 全部替换时旧模型中不在文件内的进入移除列表。
    const parsedRemoving = parseAiConfigFile(
      JSON.stringify([
        {
          id: "cm_new",
          displayName: "Only New",
          type: "openai",
          baseUrl: "https://new.invalid",
          modelId: "new",
          apiKey: ""
        }
      ])
    );
    const removing = buildImportPreview(parsedRemoving, before);
    assert.deepStrictEqual(
      removing.removed.map(row => [row.name, row.action, row.key]),
      [
        ["DeepSeek V3", "remove", "removed"],
        ["GLM-4.5", "remove", "removed"]
      ]
    );
    // 当前选择失效：全部替换回退到首个导入模型。
    assert.strictEqual(
      removing.replace.global,
      "Only New · https://new.invalid"
    );
    assert.strictEqual(
      removing.merge.global,
      "DeepSeek V3 · https://api.deepseek.com"
    );

    // 工作区覆盖模型列表：不预览工作区选择，并给出警告标记。
    const override = buildImportPreview(parsed, {
      ...before,
      workspaceModels: [
        model({ displayName: "Workspace Only", apiKey: "" }, "ws")
      ],
      workspaceSelection: "custom:cm_ws"
    });
    assert.strictEqual(override.workspaceOverride, true);
    assert.strictEqual(override.selected?.workspace, undefined);
    assert.strictEqual(override.merge.workspace, undefined);
    assert.strictEqual(override.replace.workspace, undefined);

    // 名称或地址带密钥/用户信息时预览脱敏。
    const secret = buildImportPreview(
      parseAiConfigFile(
        JSON.stringify([
          {
            id: "cm_new",
            displayName: "sk-secret-name-1234",
            type: "openai",
            baseUrl: "https://user:pass@new.invalid/path?api_key=sk-q-123456",
            modelId: "sk-secret-id-5678",
            apiKey: "sk-secret-name-1234"
          }
        ])
      ),
      before
    );
    assert.strictEqual(secret.rows[0].name, "Model");
    assert.ok(!secret.rows[0].address.includes("user"));
    assert.ok(!secret.rows[0].address.includes("sk-q-123456"));
  });

  test("pickAiConfigurationImport 预检大小、复检读取结果并限制跳过项数量", async () => {
    const originalOpen = window.showOpenDialog;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-pick-"));
    try {
      let statCalls = 0;
      let readCalls = 0;
      let statSize = 0;
      let readBytes: Uint8Array = new Uint8Array();
      const fakeFs = {
        stat: async () => {
          statCalls++;
          return { type: 1, ctime: 0, mtime: 0, size: statSize };
        },
        readFile: async () => {
          readCalls++;
          return readBytes;
        }
      } as unknown as Pick<typeof workspace.fs, "stat" | "readFile">;
      const file = Uri.file(path.join(tempDir, "big.json"));
      window.showOpenDialog = (async () => [
        file
      ]) as typeof window.showOpenDialog;
      // stat 预检即超限：直接拒绝且不读取内容。
      statSize = AI_CONFIG_MAX_BYTES + 1;
      const tooLarge = await pickAiConfigurationImport(fakeFs);
      assert.strictEqual(tooLarge.reply.ok, false);
      assert.match(String(tooLarge.reply.error), /too large/i);
      assert.strictEqual(statCalls, 1);
      assert.strictEqual(readCalls, 0);

      // stat 返回小值但读取结果超限（文件在两次检查之间被替换）：复检拒绝。
      statSize = 10;
      readBytes = new Uint8Array(AI_CONFIG_MAX_BYTES + 1);
      const grown = await pickAiConfigurationImport(fakeFs);
      assert.strictEqual(grown.reply.ok, false);
      assert.match(String(grown.reply.error), /too large/i);
      assert.strictEqual(readCalls, 1);

      // 120 条有效 + 80 条无效：只回传前 50 条跳过项，skipped 为全量。
      const valid = Array.from({ length: 120 }, (_, i) => ({
        id: `cm_v${i}`,
        displayName: `Valid ${i}`,
        type: "openai",
        baseUrl: "https://api.example.com",
        modelId: `v-${i}`,
        apiKey: ""
      }));
      const invalid = Array.from({ length: 80 }, (_, i) => ({
        displayName: `Bad ${i}`,
        baseUrl: "ftp://bad.invalid",
        modelId: `bad-${i}`
      }));
      statSize = 10;
      readBytes = Buffer.from(
        JSON.stringify({ models: [...valid, ...invalid] }),
        "utf8"
      );
      const many = await pickAiConfigurationImport(fakeFs);
      assert.strictEqual(many.reply.ok, true);
      assert.strictEqual(many.reply.total, 200);
      assert.strictEqual(many.reply.valid, 120);
      assert.strictEqual(many.reply.skipped, 80);
      assert.strictEqual((many.reply.invalid as unknown[]).length, 50);
      assert.strictEqual(
        (many.reply.preview as { rows: unknown[] }).rows.length,
        120
      );
    } finally {
      window.showOpenDialog = originalOpen;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("webview 脱敏视图与显示脱敏摘要不泄露导出前的明文", () => {
    const m = sampleModels()[0];
    assert.strictEqual(maskApiKey(m.apiKey), "••••0001");
    const display = sanitizeModelForDisplay(m);
    assert.strictEqual(display.apiKey, "••••0001");
    const view = sanitizeModelForWebview(m);
    assert.ok(!JSON.stringify(view).includes(m.apiKey));
  });
});

suite("AI 配置导入导出：面板（jsdom）", () => {
  const panelModels = sampleModels();
  const preview = buildImportPreview(
    parseAiConfigFile(
      JSON.stringify({
        selectedModelId: "cm_new",
        models: [
          model({ baseUrl: "https://changed.invalid", apiKey: "" }, "ds"),
          model({ displayName: "New model", apiKey: "" }, "new")
        ]
      })
    ),
    {
      globalModels: panelModels,
      globalSelection: "custom:cm_ds",
      workspaceModels: undefined,
      workspaceSelection: undefined
    }
  );

  function openPanel() {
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
      models: panelModels.map(m => sanitizeModelForWebview(m)),
      selectedModelId: "cm_ds"
    };
    const click = (el: Element) =>
      (el as HTMLElement).dispatchEvent(
        new window.MouseEvent("click", { bubbles: true })
      );
    return { window, document, $, sent, send, state, click };
  }

  test("导出按钮在无模型时禁用；点击后确认明文开关并发送导出请求", () => {
    const { window, document, $, sent, send, state, click } = openPanel();
    // 初始空列表：导出禁用。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const exportButton = $<HTMLButtonElement>("exportModels");
    assert.strictEqual(exportButton.disabled, true);
    send(state);
    assert.strictEqual(exportButton.disabled, false);
    assert.ok(exportButton.textContent?.includes("Export"));
    click(exportButton);
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.ok(
      $("transferTitle").textContent?.includes("Export AI Configuration")
    );
    const includeKeys = $<HTMLInputElement>("transferIncludeKeys");
    assert.ok(includeKeys);
    assert.strictEqual(includeKeys.checked, false);
    assert.match($("transferNote").textContent || "", /not exported/i);

    includeKeys.checked = true;
    includeKeys.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.match($("transferNote").textContent || "", /plain text/i);
    click($("transferOk"));
    const request = sent.at(-1);
    assert.strictEqual(request.command, "exportModels");
    assert.strictEqual(request.includeApiKeys, true);
    // 等待期间按钮锁定。
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, true);

    // 宿主返回成功：关闭对话框并提示导出数量与路径。
    send({
      command: "exportResult",
      ok: true,
      count: 2,
      path: "E:/tmp/svn-ai-models.json",
      requestId: request.requestId
    });
    assert.strictEqual($("transferOverlay").hidden, true);
    const notice = $("noticeArea").querySelector(".notice");
    assert.ok(notice);
    assert.ok(notice.textContent?.includes("Exported 2 model(s)."));
    assert.ok(notice.textContent?.includes("svn-ai-models.json"));

    // 取消保存对话框后仍保持对话框打开、按钮恢复可用。
    click(exportButton);
    click($("transferOk"));
    send({
      command: "exportResult",
      ok: false,
      cancelled: true,
      requestId: sent.at(-1).requestId
    });
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, false);

    // 失败信息就地显示在对话框内，不关闭对话框。
    click($("transferOk"));
    send({
      command: "exportResult",
      ok: false,
      error: "disk full",
      requestId: sent.at(-1).requestId
    });
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.strictEqual($("transferError").hidden, false);
    assert.ok($("transferError").textContent?.includes("disk full"));

    // Esc 关闭对话框。
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.strictEqual($("transferOverlay").hidden, true);
    window.close();
  });

  test("导入：预览显示跳过项，支持合并/全部替换并发送应用请求", () => {
    const { window, $, sent, send, state, click, document } = openPanel();
    send(state);
    click($("importModels"));
    assert.strictEqual($("transferOverlay").hidden, false);
    const pick = sent.at(-1);
    assert.strictEqual(pick.command, "importPick");
    assert.ok(pick.requestId);
    // 原生打开对话框进行中：主按钮锁定并显示“Working…”。
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, true);
    assert.ok($("transferOk").textContent?.includes("Working"));

    send({
      command: "importPreview",
      ok: true,
      requestId: pick.requestId,
      fileName: "svn-ai-models.json",
      total: 3,
      valid: 2,
      preview,
      skipped: 1,
      includesApiKeys: false,
      invalid: [
        {
          index: 2,
          label: "Bad Model",
          reason: "Request URL must use http or https."
        }
      ]
    });
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.ok($("transferBody").textContent?.includes("svn-ai-models.json"));
    assert.ok(
      $("transferBody").textContent?.includes("2 of 3 models are valid.")
    );
    assert.ok($("transferBody").textContent?.includes("no API keys"));
    const skipped = $("transferBody").querySelectorAll(
      ".transfer-invalid-list li"
    );
    assert.strictEqual(skipped.length, 1);
    assert.ok(skipped[0].textContent?.includes("Bad Model"));
    assert.ok(skipped[0].textContent?.includes("http"));
    // 默认合并模式。
    const buttons = $("transferBody").querySelectorAll("button[data-mode]");
    assert.strictEqual(buttons.length, 2);
    assert.ok(buttons[0].classList.contains("active"));
    click(buttons[1]);
    assert.ok(buttons[1].classList.contains("active"));
    assert.ok(
      $("transferModeHint").textContent?.includes(
        "All other user models will be removed"
      )
    );
    assert.strictEqual(
      $("transferPlan").querySelectorAll("tbody tr").length,
      3
    );
    assert.match($("transferPlan").textContent!, /Clear old key/);
    assert.match($("transferPlan").textContent!, /changed.invalid/);
    assert.match($("transferPlan").textContent!, /Remove with model/);
    assert.ok($<HTMLButtonElement>("transferOk").disabled);
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true
      })
    );
    assert.strictEqual(sent.at(-1).command, "importPick");
    $<HTMLInputElement>("transferUseDefault").click();
    assert.match($("transferSelection").textContent!, /New model/);
    $<HTMLInputElement>("transferConfirmRemoval").click();
    assert.ok(!$<HTMLButtonElement>("transferOk").disabled);
    click($("transferOk"));
    const apply = sent.at(-1);
    assert.strictEqual(apply.useFileSelection, true);
    assert.strictEqual(apply.command, "importApply");
    assert.strictEqual(apply.replace, true);
    assert.strictEqual(apply.requestId, pick.requestId);

    send({
      command: "importResult",
      requestId: pick.requestId,
      ok: true,
      added: 1,
      updated: 2,
      removed: 1,
      skipped: 1,
      total: 3
    });
    assert.strictEqual($("transferOverlay").hidden, true);
    const notice = $("noticeArea").querySelector(".notice");
    assert.ok(notice?.textContent?.includes("Imported 3 model(s)."));
    assert.ok(notice?.textContent?.includes("1 added"));
    assert.ok(notice?.textContent?.includes("2 updated"));
    assert.ok(notice?.textContent?.includes("1 removed"));
    assert.ok(notice?.textContent?.includes("1 skipped"));

    // 取消文件选择：对话框保持打开，错误提示清空。
    click($("importModels"));
    const pick2 = sent.at(-1);
    send({
      command: "importPreview",
      ok: false,
      cancelled: true,
      requestId: pick2.requestId
    });
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, false);
    assert.ok($("transferOk").textContent?.includes("Choose File"));
    // 解析错误：在对话框内显示。
    click($("transferOk"));
    send({
      command: "importPreview",
      ok: false,
      error: "The selected file is empty.",
      requestId: sent.at(-1).requestId
    });
    assert.strictEqual($("transferError").hidden, false);
    assert.ok($("transferError").textContent?.includes("empty"));
    // 全部无效：主按钮禁用。
    click($("transferOk"));
    send({
      command: "importPreview",
      ok: true,
      requestId: sent.at(-1).requestId,
      preview,
      skipped: 1,
      fileName: "bad.json",
      total: 1,
      valid: 0,
      invalid: [{ index: 1, label: "", reason: "Invalid" }],
      includesApiKeys: false
    });
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, true);
    assert.ok($("transferBody").textContent?.includes("Item 1: Invalid"));
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.strictEqual($("transferOverlay").hidden, true);
    // 关闭带待导入配置的对话框时通知宿主丢弃已解析结果。
    assert.ok(sent.some(message => message.command === "importCancel"));
    window.close();
  });

  test("预览可备份、重新选择，忽略过期回复并重置删除确认", () => {
    const { window, $, sent, send, state, click } = openPanel();
    send(state);
    click($("importModels"));
    const pick = sent.at(-1);
    const response = {
      command: "importPreview",
      requestId: pick.requestId,
      ok: true,
      fileName: "a.json",
      valid: 2,
      total: 2,
      preview,
      invalid: [],
      skipped: 0
    };
    send(response);
    click($("transferBody").querySelector("[data-mode=replace]")!);
    click($("transferBackup"));
    assert.ok(!$<HTMLInputElement>("transferIncludeKeys").checked);
    click($("transferOk"));
    const backup = sent.at(-1);
    assert.strictEqual(backup.command, "exportModels");
    assert.strictEqual(backup.backup, true);
    assert.strictEqual(backup.includeApiKeys, false);
    send({
      command: "exportResult",
      requestId: backup.requestId,
      ok: true,
      count: 2
    });
    assert.ok($<HTMLButtonElement>("transferOk").disabled);
    click($("transferRepick"));
    assert.strictEqual(sent.at(-2).command, "importCancel");
    const second = sent.at(-1);
    assert.notStrictEqual(second.requestId, pick.requestId);
    send(response);
    assert.ok(!$("transferBody").textContent?.includes("a.json"));
    send({ ...response, fileName: "b.json", requestId: second.requestId });
    assert.ok($("transferBody").textContent?.includes("b.json"));
    assert.strictEqual(
      $("transferBody")
        .querySelector("[data-mode=merge]")!
        .getAttribute("aria-pressed"),
      "true"
    );
    click($("transferOk"));
    assert.strictEqual(sent.at(-1).useFileSelection, false);
    assert.strictEqual(sent.at(-1).replace, false);
    window.close();
  });

  test("地址或密钥更新后清空旧测试，取消进行中请求并丢弃迟到结果", () => {
    const { window, $, sent, send, state, click } = openPanel();
    send(state);
    const start = () => {
      click($("modelList").querySelector('[data-action="test"]')!);
      const request = sent.at(-1);
      send({ ...request, command: "testStarted" });
      return {
        ...request,
        command: "testResult",
        status: "success",
        result: { tokensPerSecond: 12, output: "previous-response" }
      };
    };
    send(start());
    assert.match($("modelList").textContent!, /previous-response/);
    const next = {
      ...state,
      models: [
        { ...state.models[0], baseUrl: "https://other.invalid" },
        state.models[1]
      ]
    };
    send(next);
    assert.ok(!$("modelList").querySelector(".test-row"));
    const late = start();
    send({
      ...state,
      models: [{ ...next.models[0], updatedAt: 7890 }, next.models[1]]
    });
    assert.strictEqual(sent.at(-1).command, "cancelTest");
    assert.strictEqual(sent.at(-1).testId, late.testId);
    send(late);
    assert.ok(!$("modelList").querySelector(".test-row"));
    window.close();
  });

  test("导入失败就地在对话框内提示，应用失败不关闭", () => {
    const { window, $, sent, send, state, click } = openPanel();
    send(state);
    click($("importModels"));
    const pick = sent.at(-1);
    send({
      command: "importPreview",
      ok: true,
      requestId: pick.requestId,
      fileName: "file.json",
      total: 1,
      valid: 1,
      preview,
      skipped: 0,
      includesApiKeys: true,
      invalid: []
    });
    assert.ok($("transferBody").textContent?.includes("includes API keys"));
    click($("transferOk"));
    send({
      command: "importResult",
      ok: false,
      error: "Failed to write settings",
      requestId: pick.requestId
    });
    assert.strictEqual($("transferOverlay").hidden, false);
    assert.ok(
      $("transferError").textContent?.includes("Failed to write settings")
    );
    assert.strictEqual($<HTMLButtonElement>("transferOk").disabled, false);
    window.close();
  });

  test("预览显示工作区覆盖警告，超过 50 行分页显示", () => {
    const { window, $, sent, send, state, click } = openPanel();
    send(state);
    click($("importModels"));
    const pick = sent.at(-1);
    const rows = Array.from({ length: 120 }, (_, i) => ({
      name: `Model ${i + 1}`,
      address: `https://api-${i + 1}.invalid`,
      action: "add",
      key: "missing"
    }));
    send({
      command: "importPreview",
      ok: true,
      requestId: pick.requestId,
      fileName: "many.json",
      total: 120,
      valid: 120,
      skipped: 0,
      includesApiKeys: false,
      invalid: [],
      preview: {
        ...preview,
        rows,
        removed: [],
        added: 120,
        updated: 0,
        existing: 0,
        workspaceOverride: true,
        fileDefault: undefined,
        selected: undefined
      }
    });
    assert.ok(
      $("transferBody").textContent?.includes(
        "This workspace overrides the model list"
      )
    );
    // 首屏 50 行，追加后 100 行，最后 120 行并隐藏按钮。
    assert.strictEqual(
      $("transferPlan").querySelectorAll("tbody tr").length,
      50
    );
    click($("transferMore"));
    assert.strictEqual(
      $("transferPlan").querySelectorAll("tbody tr").length,
      100
    );
    click($("transferMore"));
    assert.strictEqual(
      $("transferPlan").querySelectorAll("tbody tr").length,
      120
    );
    assert.strictEqual($<HTMLButtonElement>("transferMore").hidden, true);
    window.close();
  });
});

suite("AI 配置导入导出：ConfigureAIModels 宿主消息", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { configuration } =
    require("../helpers/configuration") as typeof import("../helpers/configuration");
  const originalConfig = {
    get: configuration.get,
    update: configuration.update,
    inspect: configuration.inspect
  };
  const originalWindow = {
    createWebviewPanel: window.createWebviewPanel,
    showSaveDialog: window.showSaveDialog,
    showOpenDialog: window.showOpenDialog
  };

  function stubConfig(settings: Record<string, unknown>) {
    (configuration as unknown as Record<string, unknown>).get = (
      section: string,
      fallback?: unknown
    ) => (section in settings ? settings[section] : fallback);
    (configuration as unknown as Record<string, unknown>).update = async (
      section: string,
      value: unknown
    ) => {
      settings[section] = value;
    };
    (configuration as unknown as Record<string, unknown>).inspect = (
      section: string
    ) => ({
      globalValue: settings[section],
      workspaceValue: undefined
    });
  }

  function createPanelStub() {
    const posted: Array<Record<string, unknown>> = [];
    let receive: ((message: unknown) => void) | undefined;
    let disposeHandler: (() => void) | undefined;
    const panel = {
      revealed: 0,
      html: "",
      reveal() {
        panel.revealed++;
      },
      webview: {
        cspSource: "vscode-resource:",
        asWebviewUri: (uri: Uri) => uri,
        postMessage: async (message: Record<string, unknown>) => {
          posted.push(message);
        },
        onDidReceiveMessage(fn: (message: unknown) => void) {
          receive = fn;
          return { dispose() {} };
        },
        set html(value: string) {
          panel.html = value;
        }
      },
      onDidDispose(fn: () => void) {
        disposeHandler = fn;
        return { dispose() {} };
      },
      dispose() {
        disposeHandler?.();
      }
    };
    return {
      panel: panel as unknown as WebviewPanel & {
        revealed: number;
        html: string;
      },
      posted,
      receive: (message: unknown) => receive?.(message),
      dispose: () => disposeHandler?.()
    };
  }

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 5000,
    label = "condition"
  ): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out waiting for ${label}`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  teardown(() => {
    window.createWebviewPanel = originalWindow.createWebviewPanel;
    window.showSaveDialog = originalWindow.showSaveDialog;
    window.showOpenDialog = originalWindow.showOpenDialog;
    (configuration as unknown as Record<string, unknown>).get =
      originalConfig.get;
    (configuration as unknown as Record<string, unknown>).update =
      originalConfig.update;
    (configuration as unknown as Record<string, unknown>).inspect =
      originalConfig.inspect;
  });

  test("面板消息完成导出、导入预览/应用、requestId 校验、取消与刷新状态", async () => {
    const settings: Record<string, unknown> = {
      "ai.model": "custom:cm_ds",
      "ai.customModels": sampleModels()
    };
    stubConfig(settings);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-host-"));
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    try {
      await commands.executeCommand("svn.configureAIModels");
      await waitFor(() => stub.panel.html.length > 0, 5000, "panel html");
      stub.receive({ command: "ready" });
      await waitFor(
        () => stub.posted.some(m => m.command === "state"),
        5000,
        "state"
      );
      const initialState = stub.posted.find(m => m.command === "state")!;
      assert.strictEqual((initialState.models as unknown[]).length, 2);
      assert.ok(!JSON.stringify(initialState).includes("sk-deepseek-secret"));

      // 导出：宿主写出 JSON 并回发 exportResult。
      const exportTarget = Uri.file(path.join(tempDir, "exported.json"));
      window.showSaveDialog = (async () =>
        exportTarget) as typeof window.showSaveDialog;
      stub.receive({
        command: "exportModels",
        includeApiKeys: true,
        requestId: "export_1"
      });
      await waitFor(
        () => stub.posted.some(m => m.command === "exportResult"),
        5000,
        "exportResult"
      );
      const exported = stub.posted.find(m => m.command === "exportResult")!;
      assert.strictEqual(exported.ok, true);
      assert.strictEqual(exported.requestId, "export_1");
      assert.strictEqual(exported.count, 2);
      const saved = JSON.parse(fs.readFileSync(exportTarget.fsPath, "utf8"));
      assert.strictEqual(saved.kind, AI_CONFIG_EXPORT_KIND);
      assert.strictEqual(saved.selectedModelId, "cm_ds");
      assert.strictEqual(saved.models[0].apiKey, "sk-deepseek-secret-0001");

      // 取消保存：cancelled 并带回 requestId。
      window.showSaveDialog = (async () =>
        undefined) as typeof window.showSaveDialog;
      stub.receive({
        command: "exportModels",
        includeApiKeys: false,
        requestId: "export_2"
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "exportResult" && m.requestId === "export_2"
          ),
        5000,
        "cancelled export"
      );
      const cancelled = stub.posted.find(
        m => m.command === "exportResult" && m.requestId === "export_2"
      )!;
      assert.strictEqual(cancelled.cancelled, true);

      // 导入预览：一条更新 + 一条新增 + 一条无效记录。
      const importFile = Uri.file(path.join(tempDir, "import.json"));
      fs.writeFileSync(
        importFile.fsPath,
        JSON.stringify({
          kind: AI_CONFIG_EXPORT_KIND,
          version: AI_CONFIG_VERSION,
          exportedAt: "2026-12-31T00:00:00.000Z",
          includesApiKeys: false,
          selectedModelId: null,
          models: [
            {
              id: "cm_ds",
              createdAt: 1000,
              updatedAt: 2000,
              ...baseModel({
                displayName: "DeepSeek V3 Updated",
                baseUrl: "https://api.deepseek.com",
                openaiEndpoint: "/v1/chat/completions",
                apiKey: "",
                modelId: "deepseek-chat"
              })
            },
            {
              id: "cm_new",
              createdAt: 1000,
              updatedAt: 2000,
              ...baseModel({
                displayName: "New Model",
                apiKey: "",
                modelId: "new-model"
              })
            },
            {
              id: "cm_bad",
              displayName: "Bad Model",
              baseUrl: "ftp://nope",
              type: "openai",
              modelId: "bad"
            }
          ]
        }),
        "utf8"
      );
      window.showOpenDialog = (async () => [
        importFile
      ]) as typeof window.showOpenDialog;
      stub.receive({ command: "importPick", requestId: "import_1" });
      await waitFor(
        () => stub.posted.some(m => m.command === "importPreview"),
        5000,
        "importPreview"
      );
      const preview = stub.posted.find(m => m.command === "importPreview")!;
      assert.strictEqual(preview.ok, true);
      assert.strictEqual(preview.requestId, "import_1");
      assert.strictEqual(preview.total, 3);
      assert.strictEqual(preview.valid, 2);
      assert.strictEqual((preview.invalid as unknown[]).length, 1);

      // 错误的 requestId 不会应用待导入配置。
      stub.receive({
        command: "importApply",
        requestId: "import_other",
        replace: true
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importResult" && m.requestId === "import_other"
          ),
        5000,
        "wrong request"
      );
      const wrong = stub.posted.find(
        m => m.command === "importResult" && m.requestId === "import_other"
      )!;
      assert.strictEqual(wrong.ok, false);
      assert.match(String(wrong.error), /ready to import/);
      assert.strictEqual((settings["ai.customModels"] as unknown[]).length, 2);

      // 应用合并导入：同 id 更新并保留密钥，新模型追加，无效项跳过；导入后回发状态。
      stub.receive({
        command: "importApply",
        requestId: "import_1",
        replace: false
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importResult" && m.requestId === "import_1"
          ),
        5000,
        "importResult"
      );
      const applied = stub.posted.find(
        m => m.command === "importResult" && m.requestId === "import_1"
      )!;
      assert.strictEqual(applied.ok, true);
      assert.strictEqual(applied.added, 1);
      assert.strictEqual(applied.updated, 1);
      assert.strictEqual(applied.skipped, 1);
      assert.strictEqual(applied.total, 2);
      const stored = settings["ai.customModels"] as Array<
        Record<string, unknown>
      >;
      assert.strictEqual(stored.length, 3);
      assert.strictEqual(
        stored.find(m => m.id === "cm_ds")!.apiKey,
        "sk-deepseek-secret-0001"
      );
      assert.strictEqual(
        stored.find(m => m.id === "cm_ds")!.displayName,
        "DeepSeek V3 Updated"
      );
      assert.ok(stored.some(m => m.id === "cm_new"));
      assert.strictEqual(settings["ai.model"], "custom:cm_ds");
      await waitFor(
        () => stub.posted.filter(m => m.command === "state").length >= 2,
        5000,
        "state refresh"
      );

      // 取消待导入配置后，同 requestId 的应用被拒绝。
      window.showOpenDialog = (async () => [
        exportTarget
      ]) as typeof window.showOpenDialog;
      stub.receive({ command: "importPick", requestId: "import_2" });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importPreview" && m.requestId === "import_2"
          ),
        5000,
        "second preview"
      );
      stub.receive({ command: "importCancel" });
      stub.receive({
        command: "importApply",
        requestId: "import_2",
        replace: true
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importResult" && m.requestId === "import_2"
          ),
        5000,
        "cancelled apply"
      );
      const afterCancel = stub.posted.find(
        m => m.command === "importResult" && m.requestId === "import_2"
      )!;
      assert.strictEqual(afterCancel.ok, false);
      assert.strictEqual((settings["ai.customModels"] as unknown[]).length, 3);

      // 解析失败：importPreview 返回错误并清空待导入配置。
      const brokenFile = Uri.file(path.join(tempDir, "broken.json"));
      fs.writeFileSync(brokenFile.fsPath, "{ not json", "utf8");
      window.showOpenDialog = (async () => [
        brokenFile
      ]) as typeof window.showOpenDialog;
      stub.receive({ command: "importPick", requestId: "import_3" });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importPreview" && m.requestId === "import_3"
          ),
        5000,
        "broken preview"
      );
      const broken = stub.posted.find(
        m => m.command === "importPreview" && m.requestId === "import_3"
      )!;
      assert.strictEqual(broken.ok, false);
      assert.match(String(broken.error), /not valid JSON/i);
    } finally {
      stub.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("导入更新同 ID 模型或全部替换时取消旧的连通性测试并刷新状态", async () => {
    const settings: Record<string, unknown> = {
      "ai.model": "custom:cm_ds",
      "ai.customModels": sampleModels()
    };
    stubConfig(settings);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-host-test-"));
    const client =
      require("../ai/customModelClient") as typeof import("../ai/customModelClient");
    const originalTest = client.testModelConnection;
    const pending: Array<{
      id?: unknown;
      testId?: unknown;
      signal?: AbortSignal;
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: unknown) => void;
    }> = [];
    client.testModelConnection = ((
      _model: unknown,
      options: { signal?: AbortSignal } = {}
    ) =>
      new Promise((resolve, reject) => {
        pending.push({
          id: undefined,
          testId: undefined,
          signal: options.signal,
          resolve,
          reject
        });
      })) as unknown as typeof client.testModelConnection;
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    try {
      await commands.executeCommand("svn.configureAIModels");
      await waitFor(() => stub.panel.html.length > 0, 5000, "panel html");
      stub.receive({ command: "ready" });
      await waitFor(
        () => stub.posted.some(m => m.command === "state"),
        5000,
        "state"
      );
      const startTest = (id: string, testId: string) => {
        stub.receive({ command: "testModel", id, testId });
        const request = pending.at(-1)!;
        request.id = id;
        request.testId = testId;
        return request;
      };
      const dsTest = startTest("cm_ds", "t1");
      const glmTest = startTest("cm_glm", "t2");
      await waitFor(
        () => stub.posted.filter(m => m.command === "testStarted").length === 2,
        5000,
        "testStarted"
      );

      // 导入文件只更新 cm_ds（地址变化、无新密钥），cm_glm 不在文件内。
      const importFile = Uri.file(path.join(tempDir, "update.json"));
      fs.writeFileSync(
        importFile.fsPath,
        JSON.stringify({
          kind: AI_CONFIG_EXPORT_KIND,
          version: AI_CONFIG_VERSION,
          models: [
            {
              id: "cm_ds",
              displayName: "DeepSeek Moved",
              type: "openai",
              baseUrl: "https://moved.invalid",
              modelId: "deepseek-chat",
              apiKey: ""
            }
          ]
        }),
        "utf8"
      );
      window.showOpenDialog = (async () => [
        importFile
      ]) as typeof window.showOpenDialog;
      stub.receive({ command: "importPick", requestId: "apply_1" });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importPreview" && m.requestId === "apply_1"
          ),
        5000,
        "preview"
      );
      const preview = stub.posted.find(
        m => m.command === "importPreview" && m.requestId === "apply_1"
      )!;
      const previewBody = preview.preview as {
        rows: Array<{ name: string; key: string }>;
      };
      assert.strictEqual(previewBody.rows[0].name, "DeepSeek Moved");
      assert.strictEqual(previewBody.rows[0].key, "cleared");
      const statesBefore = stub.posted.filter(
        m => m.command === "state"
      ).length;
      stub.receive({
        command: "importApply",
        requestId: "apply_1",
        replace: false
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importResult" && m.requestId === "apply_1"
          ),
        5000,
        "applied"
      );
      const applied = stub.posted.find(
        m => m.command === "importResult" && m.requestId === "apply_1"
      )!;
      assert.strictEqual(applied.ok, true);
      assert.strictEqual(applied.total, 1);
      assert.strictEqual(applied.added, 0);
      assert.strictEqual(applied.updated, 1);
      // 旧 cm_ds 测试被取消；未受影响的 cm_glm 测试继续运行。
      assert.ok(dsTest.signal?.aborted);
      assert.ok(!glmTest.signal?.aborted);
      await waitFor(
        () =>
          stub.posted.filter(m => m.command === "state").length > statesBefore,
        5000,
        "state refresh after import"
      );
      // 被取消请求的迟到结果不得写回面板。
      dsTest.resolve({ output: "stale" });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(
        !stub.posted.some(
          m =>
            m.command === "testResult" &&
            m.testId === "t1" &&
            m.status === "success"
        )
      );
      const restricted = settings["ai.customModels"] as Array<{
        id: string;
        apiKey: string;
      }>;
      assert.strictEqual(
        restricted.find(item => item.id === "cm_ds")!.apiKey,
        ""
      );

      // 全部替换会取消所有旧测试。
      stub.receive({ command: "importPick", requestId: "apply_2" });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importPreview" && m.requestId === "apply_2"
          ),
        5000,
        "preview replace"
      );
      stub.receive({
        command: "importApply",
        requestId: "apply_2",
        replace: true
      });
      await waitFor(
        () =>
          stub.posted.some(
            m => m.command === "importResult" && m.requestId === "apply_2"
          ),
        5000,
        "applied replace"
      );
      const replaced = stub.posted.find(
        m => m.command === "importResult" && m.requestId === "apply_2"
      )!;
      assert.strictEqual(replaced.ok, true);
      assert.strictEqual(replaced.total, 1);
      assert.ok(glmTest.signal?.aborted);
      assert.strictEqual((settings["ai.customModels"] as unknown[]).length, 1);
    } finally {
      client.testModelConnection = originalTest;
      stub.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
