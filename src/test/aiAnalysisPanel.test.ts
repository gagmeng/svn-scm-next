import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as http from "http";
import { AddressInfo } from "net";
import {
  commands,
  env,
  CancellationTokenSource,
  Uri,
  WebviewPanel,
  window
} from "vscode";
import { AiAnalysisPanel } from "../ai/aiAnalysisPanel";
import { getAnalysisStrings } from "../ai/analysisHtml";
import { IRemoteRepository } from "../remoteRepository";
import { ISvnLogEntry } from "../common/types";

function patch(path: string, body: string): string {
  return [
    `Index: ${path}`,
    "===================================================================",
    `--- ${path}\t(revision 1233)`,
    `+++ ${path}\t(revision 1234)`,
    "@@ -1 +1 @@",
    body,
    ""
  ].join("\n");
}

function fakeRepo(
  diff = patch("src/foo.ts", "-const a = 1;\n+const a = 2;")
): IRemoteRepository {
  return {
    getRepositoryRoot: () => "svn://host/repo",
    diffRangeBuffer: async () => Buffer.from(diff, "utf8")
  } as unknown as IRemoteRepository;
}

function entry(): ISvnLogEntry {
  return {
    revision: "1234",
    author: "alice",
    date: "2026-12-01T10:00:00Z",
    msg: "Fix the widget parser",
    paths: [{ _: "/trunk/src/foo.ts", action: "M", kind: "file" }]
  };
}

const LOG_TARGET = Uri.parse("svn://host/repo/trunk");

interface IPosted {
  command: string;
  state?: any;
  loading?: boolean;
  error?: string;
  index?: number;
  turn?: any;
  [key: string]: unknown;
}

function createPanelStub() {
  const posted: IPosted[] = [];
  let receive: ((message: unknown) => void) | undefined;
  let disposeHandler: (() => void) | undefined;
  const panel = {
    revealed: 0,
    html: "",
    iconPath: undefined as unknown,
    reveal() {
      panel.revealed++;
    },
    webview: {
      cspSource: "vscode-resource:",
      asWebviewUri: (uri: Uri) => uri,
      postMessage: async (message: IPosted) => {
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

suite("AI 分析面板（宿主）", () => {
  const servers: http.Server[] = [];
  const originals = {
    createWebviewPanel: window.createWebviewPanel,
    withProgress: window.withProgress,
    showErrorMessage: window.showErrorMessage,
    showWarningMessage: window.showWarningMessage,
    showInformationMessage: window.showInformationMessage,
    showSaveDialog: window.showSaveDialog,
    executeCommand: commands.executeCommand
  };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { configuration } =
    require("../helpers/configuration") as typeof import("../helpers/configuration");
  const originalConfig = {
    get: configuration.get,
    update: configuration.update,
    inspect: configuration.inspect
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
    (configuration as unknown as Record<string, unknown>).inspect = () => ({
      workspaceValue: undefined
    });
  }

  function modelSettings(
    port: number,
    overrides: Record<string, unknown> = {}
  ) {
    return {
      "ai.enabled": true,
      "ai.model": "custom:cm_test",
      "ai.customModels": [
        {
          id: "cm_test",
          createdAt: 1,
          updatedAt: 1,
          displayName: "Local Test Model",
          type: "openai",
          baseUrl: `http://127.0.0.1:${port}`,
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
          fallbackModelId: null
        }
      ],
      ...overrides
    };
  }

  async function startSse(
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      body: string
    ) => void
  ): Promise<number> {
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
        servers.push(server);
        resolve(port);
      });
    });
  }

  function stopServer(server: http.Server): Promise<void> {
    return new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  teardown(async () => {
    AiAnalysisPanel.current?.dispose();
    window.createWebviewPanel = originals.createWebviewPanel;
    window.withProgress = originals.withProgress;
    window.showErrorMessage = originals.showErrorMessage;
    window.showWarningMessage = originals.showWarningMessage;
    window.showInformationMessage = originals.showInformationMessage;
    window.showSaveDialog = originals.showSaveDialog;
    commands.executeCommand = originals.executeCommand;
    (configuration as unknown as Record<string, unknown>).get =
      originalConfig.get;
    (configuration as unknown as Record<string, unknown>).update =
      originalConfig.update;
    (configuration as unknown as Record<string, unknown>).inspect =
      originalConfig.inspect;
    while (servers.length) {
      await stopServer(servers.pop()!);
    }
  });

  function stubProgress() {
    const states: string[] = [];
    window.withProgress = ((
      _options: unknown,
      task: (
        progress: { report(value: unknown): void },
        token: any
      ) => Thenable<unknown>
    ) => {
      const source = new CancellationTokenSource();
      states.push("started");
      return Promise.resolve(task({ report() {} }, source.token)).finally(
        () => {
          states.push("finished");
          source.dispose();
        }
      );
    }) as typeof window.withProgress;
    return states;
  }

  function stubPanel() {
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    return stub;
  }

  test("分析修订：取 r1233:r1234 的 diff，流式回发并记录模型名，追问携带完整对话", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const port = await startSse((_req, res, body) => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const turn = requests.length;
      res.write(
        `data: {"type":"response.output_text.delta","delta":"Part-${turn}-A "}\n\n`
      );
      setTimeout(() => {
        res.write(
          `data: {"type":"response.output_text.delta","delta":"Part-${turn}-B"}\n\n`
        );
        res.write(
          'data: {"type":"response.completed","response":{"usage":{"output_tokens":3}}}\n\n'
        );
        res.end();
      }, 30);
    });
    stubConfig(modelSettings(port));
    const progress = stubProgress();
    const stub = stubPanel();
    const targets: Array<{ from: string; to: string; target: string }> = [];
    const repo = {
      getRepositoryRoot: () => "svn://host/repo",
      diffRangeBuffer: async (from: string, to: string, target: Uri) => {
        targets.push({ from, to, target: target.toString() });
        return Buffer.from(
          patch("src/foo.ts", "-const a = 1;\n+const a = 2;"),
          "utf8"
        );
      }
    } as unknown as IRemoteRepository;

    const panel = AiAnalysisPanel.open({
      repo,
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      preset: "analyze",
      args: { revision: "1234" }
    })!;

    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "done",
      5000,
      "first answer"
    );
    assert.strictEqual(stub.panel.revealed, 0);
    assert.ok(stub.panel.html.includes("SVN: AI"));
    assert.ok(stub.panel.html.includes("script-src 'nonce-"));
    assert.deepStrictEqual(targets, [
      { from: "1233", to: "1234", target: "svn://host/repo/trunk" }
    ]);
    assert.deepStrictEqual(progress, ["started", "finished"]);

    const busyState = stub.posted.find(
      m => m.command === "session" && m.state && m.state.busy === true
    );
    assert.ok(busyState, "a busy session state is posted while streaming");
    assert.strictEqual(busyState!.state.modelName, "Local Test Model");
    assert.strictEqual(busyState!.state.label, "r1234 · alice");
    assert.deepStrictEqual(busyState!.state.chips, ["r1234", "alice"]);

    // Streaming turn messages carry partial text before the final state.
    const turns = stub.posted.filter(m => m.command === "turn");
    assert.ok(
      turns.length >= 1,
      "at least one streaming turn update is posted"
    );

    const state = panel.currentStateForTest()!;
    assert.strictEqual(state.turns.length, 2);
    assert.strictEqual(state.turns[0].role, "user");
    assert.strictEqual(state.turns[0].text, "Analyze this revision");
    assert.strictEqual(state.turns[1].role, "assistant");
    assert.strictEqual(state.turns[1].text, "Part-1-A Part-1-B");
    assert.strictEqual(state.turns[1].model, "Local Test Model");
    assert.strictEqual(state.busy, false);
    assert.strictEqual(state.error, undefined);

    // First request: Responses input with a string-content user message.
    const first = requests[0] as any;
    assert.strictEqual(first.model, "gpt-test");
    assert.strictEqual(first.stream, true);
    assert.strictEqual(first.input.length, 1);
    assert.strictEqual(first.input[0].role, "user");
    assert.strictEqual(typeof first.input[0].content, "string");
    const prompt = first.input[0].content as string;
    assert.ok(prompt.includes("r1234"));
    assert.ok(prompt.includes("+const a = 2;"));
    assert.ok(prompt.includes("Fix the widget parser"));
    assert.ok(prompt.includes("alice"));

    // Follow-up: the second request replays user/assistant turns with plain
    // string content — no `output_text` parts for the assistant answer.
    await panel.ask("为什么这样改？");
    await waitFor(
      () =>
        panel.currentStateForTest()?.turns.at(-1)?.status === "done" &&
        panel.currentStateForTest()?.turns.length === 4,
      5000,
      "follow-up"
    );
    assert.strictEqual(requests.length, 2);
    const second = requests[1] as any;
    assert.strictEqual(second.input.length, 3);
    assert.deepStrictEqual(second.input[0], { role: "user", content: prompt });
    assert.deepStrictEqual(second.input[1], {
      role: "assistant",
      content: "Part-1-A Part-1-B"
    });
    assert.deepStrictEqual(second.input[2], {
      role: "user",
      content: "为什么这样改？"
    });
    const after = panel.currentStateForTest()!;
    assert.strictEqual(after.turns[2].text, "为什么这样改？");
    assert.strictEqual(after.turns[3].text, "Part-2-A Part-2-B");

    // Transcript markdown includes context, turns and the model.
    const transcript = panel.transcriptMarkdown();
    assert.ok(
      transcript.startsWith(`# ${getAnalysisStrings().title} — r1234 · alice`)
    );
    assert.ok(transcript.includes("为什么这样改？"));
    assert.ok(transcript.includes("Part-2-B"));
    assert.ok(transcript.includes("(Local Test Model)"));

    // The same panel is reused when another analysis opens: reveal + load.
    const secondRequest = stub.posted.length;
    AiAnalysisPanel.open({
      repo,
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      preset: "review",
      args: { revision: "1234" }
    });
    assert.strictEqual(stub.panel.revealed, 1);
    assert.strictEqual(AiAnalysisPanel.current, panel);
    await waitFor(
      () =>
        panel.currentStateForTest()?.turns[0]?.text === "Review this change" &&
        panel.currentStateForTest()?.turns.at(-1)?.status === "done",
      5000,
      "second analysis"
    );
    assert.ok(stub.posted.length > secondRequest);
    assert.strictEqual(requests.length, 3);
    const third = requests[2] as any;
    assert.ok(
      (third.input[0].content as string).includes("Review this SVN change"),
      "the review preset selects its own instruction"
    );
    panel.dispose();
    assert.strictEqual(AiAnalysisPanel.current, undefined);
  });

  test("停止取消请求并保留已输出的部分文本；重试从同一用户回合重新开始", async () => {
    let hold = true;
    let calls = 0;
    const port = await startSse((_req, res) => {
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: {"type":"response.output_text.delta","delta":"partial-${calls} "}\n\n`
      );
      if (hold) {
        // Keep the stream open until the client aborts.
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer);
          }
        }, 1000);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.write(
        `data: {"type":"response.output_text.delta","delta":"rest-${calls}"}\n\n`
      );
      res.write(
        'data: {"type":"response.completed","response":{"usage":{"output_tokens":2}}}\n\n'
      );
      res.end();
    });
    stubConfig(modelSettings(port));
    stubProgress();
    const stub = stubPanel();
    const panel = AiAnalysisPanel.open({
      repo: fakeRepo(),
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      preset: "analyze",
      args: { revision: "1234" }
    })!;
    await waitFor(
      () => panel.currentStateForTest()?.busy === true,
      5000,
      "busy"
    );
    await waitFor(
      () =>
        (panel.currentStateForTest()?.turns.at(-1)?.text || "").includes(
          "partial"
        ),
      5000,
      "first chunk"
    );
    panel.stop();
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "stopped",
      5000,
      "stopped"
    );
    let state = panel.currentStateForTest()!;
    assert.strictEqual(state.busy, false);
    assert.strictEqual(state.notice, getAnalysisStrings().cancelledNotice);
    assert.ok(
      state.turns.at(-1)!.text.includes("partial"),
      `the partial answer is kept: ${JSON.stringify(state.turns.at(-1)!.text)}`
    );
    assert.ok(
      state.error,
      "the state offers a retry banner for a stopped turn"
    );

    // Retry re-runs the same user turn; the server now finishes.
    hold = false;
    await panel.retry();
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "done",
      5000,
      "retried answer"
    );
    state = panel.currentStateForTest()!;
    assert.strictEqual(
      state.turns.length,
      2,
      "retry replaces the stopped turn"
    );
    assert.strictEqual(state.turns[0].text, "Analyze this revision");
    assert.ok(
      /partial-2\s*rest-2/.test(state.turns[1].text),
      `the retried answer completes: ${JSON.stringify(state.turns[1].text)}`
    );
    assert.strictEqual(state.notice, undefined);
    assert.strictEqual(stub.posted.at(-1)?.command, "session");
    panel.dispose();
  });

  test("模型未配置或失效时面板内给出配置错误与打开设置入口", async () => {
    stubConfig({
      "ai.enabled": true,
      "ai.model": "custom:cm_missing",
      "ai.customModels": []
    });
    stubProgress();
    const stub = stubPanel();
    const opened: string[] = [];
    commands.executeCommand = (async (command: string, ...args: unknown[]) => {
      opened.push(command);
      void args;
      return undefined;
    }) as typeof commands.executeCommand;
    const panel = AiAnalysisPanel.open({
      repo: fakeRepo(),
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      preset: "analyze",
      args: { revision: "1234" }
    })!;
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "error",
      5000,
      "model error"
    );
    const state = panel.currentStateForTest()!;
    assert.strictEqual(state.configError, true);
    assert.strictEqual(state.error, getAnalysisStrings().modelSettingsHint);
    assert.strictEqual(state.modelName, undefined);
    const failed = state.turns.at(-1)!;
    assert.strictEqual(failed.configError, true);
    assert.ok(/no longer exists/i.test(failed.error || ""));

    stub.receive({ command: "openSettings" });
    await waitFor(
      () => opened.includes("svn.configureAIModels"),
      2000,
      "settings command"
    );

    // A config failure is not retried from the banner.
    await panel.retry();
    assert.strictEqual(panel.currentStateForTest()!.turns.length, 2);
    panel.dispose();
  });

  test("模型普通失败可重试，重试后恢复；ai.enabled=false 时不打开面板", async () => {
    let fail = true;
    const port = await startSse((_req, res) => {
      if (fail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom from server" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"type":"response.output_text.delta","delta":"recovered"}\n\n'
      );
      res.write(
        'data: {"type":"response.completed","response":{"usage":{"output_tokens":1}}}\n\n'
      );
      res.end();
    });
    stubConfig(modelSettings(port));
    stubProgress();
    stubPanel();
    const panel = AiAnalysisPanel.open({
      repo: fakeRepo(),
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      preset: "analyze",
      args: { revision: "1234" }
    })!;
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "error",
      5000,
      "server error"
    );
    let state = panel.currentStateForTest()!;
    assert.strictEqual(state.configError, false);
    assert.ok(state.error);
    assert.ok(/500|boom/i.test(state.turns.at(-1)!.error || ""));
    fail = false;
    await panel.retry();
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "done",
      5000,
      "recovered"
    );
    state = panel.currentStateForTest()!;
    assert.strictEqual(state.turns.at(-1)!.text, "recovered");
    assert.strictEqual(state.error, undefined);
    panel.dispose();

    // Disabled in settings: no panel is created and the user is told why.
    const errors: string[] = [];
    window.showErrorMessage = (async (message: string) => {
      errors.push(message);
      return undefined;
    }) as typeof window.showErrorMessage;
    stubConfig({ "ai.enabled": false });
    let panels = 0;
    window.createWebviewPanel = (() => {
      panels++;
      return createPanelStub().panel;
    }) as typeof window.createWebviewPanel;
    AiAnalysisPanel.open({
      repo: fakeRepo(),
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "revision",
      args: { revision: "1234" }
    });
    assert.strictEqual(panels, 0);
    assert.ok(errors.some(message => /svn\.ai\.enabled/.test(message)));
  });

  test("披露未同意时不加载上下文；文件与提问上下文进入提示词；复制与导出写入剪贴板与文件", async () => {
    const bodies: any[] = [];
    const port = await startSse((_req, res, body) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"type":"response.output_text.delta","delta":"answer"}\n\n'
      );
      res.write(
        'data: {"type":"response.completed","response":{"usage":{"output_tokens":1}}}\n\n'
      );
      res.end();
    });
    stubConfig(modelSettings(port));
    stubProgress();
    const stub = stubPanel();

    // 披露被拒绝：不收集上下文、不创建会话。
    const warnings: string[] = [];
    window.showWarningMessage = (async (message: string) => {
      warnings.push(message);
      return undefined;
    }) as typeof window.showWarningMessage;
    let diffCalls = 0;
    const countedRepo = {
      getRepositoryRoot: () => "svn://host/repo",
      diffRangeBuffer: async () => {
        diffCalls++;
        return Buffer.from(patch("src/foo.ts", "-a\n+b"), "utf8");
      }
    } as unknown as IRemoteRepository;
    const refused = AiAnalysisPanel.open({
      repo: countedRepo,
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "file",
      preset: "analyze",
      args: { revision: "1234", path: "/trunk/src/foo.ts", action: "M" },
      memento: {
        get: () => undefined,
        update: async () => undefined,
        keys: () => []
      } as any
    });
    await waitFor(() => warnings.length > 0, 5000, "disclosure dialog");
    assert.ok(warnings[0].includes("Continue"));
    assert.strictEqual(diffCalls, 0);
    assert.strictEqual(refused!.currentStateForTest(), undefined);
    refused!.dispose();

    // 已同意：文件分析把仓库 URL 与动作放进上下文。
    const memento = {
      get: () => true,
      update: async () => undefined,
      keys: () => []
    } as any;
    const panel = AiAnalysisPanel.open({
      repo: countedRepo,
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "file",
      preset: "analyze",
      args: { revision: "1234", path: "/trunk/src/foo.ts", action: "M" },
      memento
    })!;
    await waitFor(
      () => panel.currentStateForTest()?.turns.at(-1)?.status === "done",
      5000,
      "file analysis"
    );
    assert.strictEqual(diffCalls, 1);
    const fileState = panel.currentStateForTest()!;
    assert.strictEqual(fileState.kind, "file");
    assert.strictEqual(fileState.label, "r1234 · /trunk/src/foo.ts · Modified");
    assert.ok(
      (bodies[0].input[0].content as string).includes("File: /trunk/src/foo.ts")
    );

    // 自定义提问：问题进入提示词与元数据。
    await AiAnalysisPanel.open({
      repo: countedRepo,
      logTarget: LOG_TARGET,
      entry: entry(),
      kind: "ask",
      preset: "analyze",
      args: { revision: "1234", question: "这段代码有并发问题吗？" },
      memento
    });
    await waitFor(
      () =>
        panel.currentStateForTest()?.turns.at(-1)?.status === "done" &&
        panel.currentStateForTest()?.kind === "ask",
      5000,
      "ask analysis"
    );
    const askState = panel.currentStateForTest()!;
    assert.strictEqual(askState.kind, "ask");
    assert.strictEqual(askState.meta.question, "这段代码有并发问题吗？");
    assert.ok(
      (bodies[1].input[0].content as string).includes(
        "Question: 这段代码有并发问题吗？"
      )
    );

    // 复制：写入剪贴板并回发结果。
    const copied: string[] = [];
    Object.defineProperty(env, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
        readText: async () => copied.at(-1) || ""
      }
    });
    stub.receive({ command: "copy" });
    await waitFor(
      () => stub.posted.some(m => m.command === "copyResult"),
      2000,
      "copy result"
    );
    assert.strictEqual(copied.length, 1);
    assert.ok(copied[0].includes("这段代码有并发问题吗？"));
    assert.deepStrictEqual(
      stub.posted.find(m => m.command === "copyResult"),
      {
        command: "copyResult",
        ok: true
      }
    );

    // 导出：取消时只回发 cancelled；确认后写入目标文件。
    window.showSaveDialog = (async () =>
      undefined) as typeof window.showSaveDialog;
    await panel.dispatchForTest({ command: "export" });
    assert.strictEqual(
      stub.posted.filter(m => m.command === "exportResult").at(-1)!.cancelled,
      true
    );
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-export-"));
    try {
      const target = Uri.file(path.join(tempDir, "svn-ai-analysis-test.md"));
      window.showSaveDialog = (async () =>
        target) as typeof window.showSaveDialog;
      await panel.dispatchForTest({ command: "export" });
      const result = stub.posted
        .filter(m => m.command === "exportResult")
        .at(-1)!;
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.path, target.fsPath);
      const saved = fs.readFileSync(target.fsPath, "utf8");
      assert.ok(saved.includes("这段代码有并发问题吗？"));
      assert.ok(saved.includes("answer"));

      // 写入失败：通知用户并回发失败（目标是一个已存在的目录）。
      const exportErrors: string[] = [];
      window.showErrorMessage = (async (message: string) => {
        exportErrors.push(message);
        return undefined;
      }) as typeof window.showErrorMessage;
      window.showSaveDialog = (async () =>
        Uri.file(tempDir)) as typeof window.showSaveDialog;
      await panel.dispatchForTest({ command: "export" });
      const failed = stub.posted
        .filter(m => m.command === "exportResult")
        .at(-1)!;
      assert.strictEqual(failed.ok, false);
      assert.equal(exportErrors.length, 1);
      assert.ok(exportErrors[0].startsWith("Export failed: "));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    // 面板消息：ready 重发当前状态；stop/retry 在空闲时无副作用。
    const before = stub.posted.length;
    await panel.dispatchForTest({ command: "ready" });
    assert.ok(stub.posted.length > before);
    assert.strictEqual(stub.posted.at(-1)!.command, "session");
    await panel.dispatchForTest({ command: "ask", question: "   " });
    await panel.dispatchForTest({ command: "unknown" });
    await panel.dispatchForTest({ command: "retry" });
    panel.dispose();
  });
});
