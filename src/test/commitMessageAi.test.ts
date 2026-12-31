import * as assert from "assert";
import * as http from "http";
import * as path from "path";
import { AddressInfo } from "net";
import {
  CancellationToken,
  CancellationTokenSource,
  commands,
  ConfigurationChangeEvent,
  EventEmitter,
  Memento,
  Uri,
  WebviewPanel,
  window
} from "vscode";
import { AIProvider } from "../ai/aiProvider";
import { getCommitAiStrings } from "../ai/commitMessageAi";
import {
  collectHistory,
  generateCommitMessageForGroups
} from "../commands/commitMessageGeneration";
import { dispose as disposeCommitPanel, inputCommitMessage } from "../messages";
import type { PlannedCommit } from "../helpers/commitPaths";
import type { Repository } from "../repository";
import type { ISvnLogEntry } from "../common/types";

suite("提交面板 AI 生成（宿主）", () => {
  const servers: http.Server[] = [];
  const originals = {
    createWebviewPanel: window.createWebviewPanel,
    showWarningMessage: window.showWarningMessage,
    showInformationMessage: window.showInformationMessage,
    executeCommand: commands.executeCommand,
    currentModelLabel: AIProvider.prototype.currentModelLabel
  };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { configuration } =
    require("../helpers/configuration") as typeof import("../helpers/configuration");
  const originalConfig = {
    get: configuration.get,
    update: configuration.update,
    inspect: configuration.inspect
  };
  const settings: Record<string, unknown> = {};

  function stubConfig(values: Record<string, unknown>) {
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, values);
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

  async function startServer(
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

  function sse(res: http.ServerResponse, deltas: string[]) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of deltas) {
      res.write(
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`
      );
    }
    res.write(
      'data: {"type":"response.completed","response":{"usage":{"output_tokens":3}}}\n\n'
    );
    res.end();
  }

  function promptOf(body: string): string {
    return JSON.parse(body).input[0].content as string;
  }

  function patch(file: string, body: string): string {
    return [
      `Index: ${file}`,
      "===================================================================",
      `--- ${file}\t(revision 1)`,
      `+++ ${file}\t(working copy)`,
      "@@ -1 +1 @@",
      body,
      ""
    ].join("\n");
  }

  function binaryPatch(file: string): string {
    return [
      `Index: ${file}`,
      "===================================================================",
      "Cannot display: file marked as a binary type.",
      "svn:mime-type = application/octet-stream",
      ""
    ].join("\n");
  }

  function logEntry(msg: string) {
    return { msg } as unknown as { msg: string };
  }

  function fakeRepo() {
    return {
      patchBuffer: async (_files: string[]) =>
        Buffer.from(patch("src/a.ts", "-const a = 1;\n+const a = 2;"), "utf8"),
      log: async () => [
        logEntry("feat: update widget\n\nmore details"),
        logEntry("   "),
        logEntry("fix: handle empty diff")
      ]
    };
  }

  function memento(shown = true) {
    const state = new Map<string, unknown>(
      shown ? [["svn.ai.disclosureShown", true]] : []
    );
    return {
      state,
      get: <T>(key: string) => state.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        state.set(key, value);
      },
      keys: () => [...state.keys()]
    } as unknown as Memento & { state: Map<string, unknown> };
  }

  function createPanelStub() {
    const posted: Array<Record<string, unknown>> = [];
    let receive: ((message: unknown) => void) | undefined;
    let disposeHandler: (() => void) | undefined;
    const panel = {
      revealed: 0,
      html: "",
      active: false,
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
      onDidChangeViewState() {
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

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(accept => (resolve = accept));
    return { promise, resolve };
  }

  const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
  let configChanges: EventEmitter<ConfigurationChangeEvent> | undefined;

  function stubLivePanel() {
    stubConfig(modelSettings(0));
    // 仅触发本面板订阅的模拟配置事件，不改动工作区或通知其它组件。
    const changes = new EventEmitter<ConfigurationChangeEvent>();
    configChanges = changes;
    Object.defineProperty(configuration, "onDidChange", {
      configurable: true,
      value: changes.event
    });
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    return {
      ...stub,
      enable(enabled: boolean) {
        settings["ai.enabled"] = enabled;
        changes.fire({
          affectsConfiguration: section => section === "svn.ai.enabled"
        });
      }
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

  function planned(
    root: string,
    repo: ReturnType<typeof fakeRepo>
  ): PlannedCommit {
    return {
      root,
      paths: [path.join(root, "src", "a.ts")],
      repository: repo as unknown as PlannedCommit["repository"],
      commit: async () => ""
    };
  }

  function results(stub: ReturnType<typeof createPanelStub>) {
    return stub.posted
      .filter(message => message.command === "aiDone")
      .map(message => message.result as Record<string, unknown>);
  }

  teardown(async () => {
    // A failed assertion can leave the module-level panel open; close it so
    // the retry (and the next test) start from a clean state.
    disposeCommitPanel();
    if (configChanges) {
      Reflect.deleteProperty(configuration, "onDidChange");
      configChanges.dispose();
      configChanges = undefined;
    }
    AIProvider.prototype.currentModelLabel = originals.currentModelLabel;
    window.createWebviewPanel = originals.createWebviewPanel;
    window.showWarningMessage = originals.showWarningMessage;
    window.showInformationMessage = originals.showInformationMessage;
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

  test("按显式路径收集 diff，拼接多工作副本，历史风格与纯二进制清单回退", async () => {
    const requests: string[] = [];
    const deltas = [
      ["feat: ", "update widget"],
      ["feat: add image"],
      ["fix: exact path"]
    ];
    const port = await startServer((_req, res, body) => {
      requests.push(promptOf(body));
      sse(res, deltas[requests.length - 1] ?? ["ok"]);
    });
    stubConfig(modelSettings(port));
    const calls: string[][] = [];
    const logCalls: unknown[][] = [];
    const repoA = {
      patchBuffer: async (files: string[]) => {
        calls.push(files);
        return Buffer.from(
          patch("src/a.ts", "-const a = 1;\n+const a = 2;"),
          "utf8"
        );
      },
      log: async (...args: unknown[]) => {
        logCalls.push(args);
        return [logEntry("feat: update widget"), logEntry("fix: handle empty")];
      }
    };
    const rootA = path.resolve("wc", "A");
    const rootB = path.resolve("wc", "B");
    const source = new CancellationTokenSource();
    const chunks: string[] = [];
    const generated = await generateCommitMessageForGroups(
      [
        {
          root: rootA,
          paths: [path.join(rootA, "src", "a.ts")],
          repository: repoA as unknown as Pick<
            Repository,
            "patchBuffer" | "log"
          >
        }
      ],
      source.token,
      { report() {} },
      text => chunks.push(text)
    );
    source.dispose();
    assert.equal(generated.message, "feat: update widget");
    assert.equal(generated.modelName, "Local Test Model");
    assert.equal(generated.truncated, false);
    assert.deepStrictEqual(generated.skippedBinary, []);
    assert.deepStrictEqual(calls, [[path.join(rootA, "src", "a.ts")]]);
    assert.deepStrictEqual(logCalls[0].slice(0, 3), ["HEAD", "0", 10]);
    assert.ok(chunks.length >= 1);
    assert.ok(requests[0].includes("+const a = 2;"));
    assert.ok(requests[0].includes("feat: update widget"));
    assert.ok(requests[0].includes("fix: handle empty"));

    // 多工作副本：两个 diff 都带上，路径带工作副本根区分
    const repoB = {
      patchBuffer: async () =>
        Buffer.from(patch("src/b.ts", "-x\n+y\n"), "utf8"),
      log: async () => []
    };
    const multi = await generateCommitMessageForGroups(
      [
        {
          root: rootA,
          paths: [path.join(rootA, "src", "a.ts")],
          repository: repoA as unknown as Pick<
            Repository,
            "patchBuffer" | "log"
          >
        },
        {
          root: rootB,
          paths: [path.join(rootB, "src", "b.ts")],
          repository: repoB as unknown as Pick<
            Repository,
            "patchBuffer" | "log"
          >
        }
      ],
      new CancellationTokenSource().token,
      { report() {} }
    );
    assert.equal(multi.message, "feat: add image");
    assert.ok(requests[1].includes(`Working copy: ${rootA}`));
    assert.ok(requests[1].includes(`Working copy: ${rootB}`));
    assert.ok(requests[1].includes("+const a = 2;"));
    assert.ok(requests[1].includes("+y"));

    // 仅二进制的提交：没有文本 diff 时用文件清单生成
    const binary = await generateCommitMessageForGroups(
      [
        {
          root: rootA,
          paths: [path.join(rootA, "assets", "logo.png")],
          repository: {
            patchBuffer: async () =>
              Buffer.from(binaryPatch("assets/logo.png"), "utf8"),
            log: async () => []
          }
        }
      ],
      new CancellationTokenSource().token,
      { report() {} }
    );
    assert.equal(binary.message, "fix: exact path");
    assert.deepStrictEqual(binary.skippedBinary, ["logo.png"]);
    assert.ok(requests[2].includes("binary"));
    assert.ok(requests[2].includes("assets/logo.png"));

    await assert.rejects(
      () =>
        generateCommitMessageForGroups(
          [{ root: rootA, paths: [] }],
          new CancellationTokenSource().token,
          { report() {} }
        ),
      /No staged changes to generate commit message from\./
    );
  });

  test("历史风格可关闭，读取失败降级为空，只取首行非空消息", async () => {
    const port = await startServer((_req, res) => sse(res, ["ok"]));
    stubConfig(modelSettings(port, { "ai.useHistoryStyle": false }));
    const disabled: unknown[] = [];
    await collectHistory({
      log: async (...args: unknown[]) => {
        disabled.push(args);
        return [];
      }
    });
    assert.equal(disabled.length, 0);

    stubConfig(modelSettings(port, { "ai.historyCount": 0 }));
    assert.deepStrictEqual(
      await collectHistory({
        log: async () => [logEntry("x")] as unknown as ISvnLogEntry[]
      }),
      []
    );

    stubConfig(modelSettings(port));
    assert.deepStrictEqual(
      await collectHistory({
        log: async () => {
          throw new Error("offline");
        }
      }),
      []
    );
    assert.deepStrictEqual(
      await collectHistory({
        log: async () =>
          [
            logEntry("  one\nsecond line  "),
            logEntry("   "),
            logEntry("two")
          ] as unknown as ISvnLogEntry[]
      }),
      ["one", "two"]
    );
  });

  test("多工作副本中夹带空组时仍按多工作副本标注，历史只取一次", async () => {
    const requests: string[] = [];
    const port = await startServer((_req, res, body) => {
      requests.push(promptOf(body));
      sse(res, ["ok"]);
    });
    stubConfig(modelSettings(port));
    const rootA = path.resolve("wc", "A");
    const rootB = path.resolve("wc", "B");
    const rootEmpty = path.resolve("wc", "Empty");
    const logCounts: number[] = [];
    const repoA = {
      patchBuffer: async () =>
        Buffer.from(patch("src/a.ts", "-a\n+b\n"), "utf8"),
      log: async () => {
        logCounts.push(1);
        return [logEntry("feat: style")] as unknown as ISvnLogEntry[];
      }
    };
    const repoB = {
      patchBuffer: async () =>
        Buffer.from(patch("src/b.ts", "-x\n+y\n"), "utf8"),
      log: async () => {
        logCounts.push(2);
        return [logEntry("fix: other")] as unknown as ISvnLogEntry[];
      }
    };
    await generateCommitMessageForGroups(
      [
        { root: rootEmpty, paths: [], repository: undefined },
        {
          root: rootA,
          paths: [path.join(rootA, "src", "a.ts")],
          repository: repoA as unknown as Pick<
            Repository,
            "patchBuffer" | "log"
          >
        },
        {
          root: rootB,
          paths: [path.join(rootB, "src", "b.ts")],
          repository: repoB as unknown as Pick<
            Repository,
            "patchBuffer" | "log"
          >
        }
      ],
      new CancellationTokenSource().token,
      { report() {} }
    );
    assert.ok(requests[0].includes(`Working copy: ${rootA}`));
    assert.ok(requests[0].includes(`Working copy: ${rootB}`));
    assert.ok(requests[0].includes("+b"));
    assert.ok(requests[0].includes("+y"));
    assert.ok(!requests[0].includes(rootEmpty));
    assert.deepStrictEqual(logCounts, [1]);

    // 纯二进制清单回退时，多工作副本路径同样带根前缀区分
    await generateCommitMessageForGroups(
      [
        { root: rootEmpty, paths: [], repository: undefined },
        {
          root: rootA,
          paths: [path.join(rootA, "assets", "a.png")],
          repository: {
            patchBuffer: async () =>
              Buffer.from(binaryPatch("assets/a.png"), "utf8"),
            log: async () => []
          }
        },
        {
          root: rootB,
          paths: [path.join(rootB, "assets", "b.png")],
          repository: {
            patchBuffer: async () =>
              Buffer.from(binaryPatch("assets/b.png"), "utf8"),
            log: async () => []
          }
        }
      ],
      new CancellationTokenSource().token,
      { report() {} }
    );
    assert.ok(requests[1].includes(`${rootA}: assets/a.png`));
    assert.ok(requests[1].includes(`${rootB}: assets/b.png`));
    assert.ok(!requests[1].includes(rootEmpty));
  });

  test("关闭立即取消令牌，旧生成器未退出也可重启，旧回调不能释放新一轮", async () => {
    const stub = stubLivePanel();
    const calls: Array<{
      token: CancellationToken;
      chunk?: (value: string) => void;
      finish: (message: string) => void;
    }> = [];
    const pending = inputCommitMessage(
      "手写草稿",
      true,
      [planned("wc", fakeRepo())],
      {
        memento: memento(),
        generate: (_groups, token, _progress, chunk) =>
          new Promise(resolve => {
            calls.push({
              token,
              chunk,
              finish: message =>
                resolve({ message, truncated: false, skippedBinary: [] })
            });
          })
      }
    );
    await nextTurn();
    stub.receive({ command: "generateAiCommitMessage", requestId: 1 });
    await nextTurn();
    assert.equal(calls.length, 1);
    calls[0].chunk?.("首轮分片");
    assert.deepStrictEqual(stub.posted.at(-1), {
      command: "aiChunk",
      requestId: 1,
      text: "首轮分片"
    });
    let cancelled = false;
    calls[0].token.onCancellationRequested(() => {
      cancelled = true;
      calls[0].chunk?.("取消时的分片");
    });
    stub.enable(false);
    assert.ok(cancelled && calls[0].token.isCancellationRequested);
    assert.equal(stub.posted.at(-1)?.enabled, false);
    stub.enable(true);
    assert.equal(stub.posted.at(-1)?.enabled, true);
    stub.receive({ command: "generateAiCommitMessage", requestId: 2 });
    await nextTurn();
    assert.equal(calls.length, 2);
    const before = stub.posted.length;
    stub.receive({ command: "stopAiCommitMessage", requestId: 1 });
    calls[0].chunk?.("旧分片");
    calls[0].finish("旧结果");
    await nextTurn();
    calls[0].chunk?.("已结束的分片");
    assert.equal(stub.posted.length, before);
    assert.equal(results(stub).length, 0);
    assert.ok(!calls[1].token.isCancellationRequested);
    stub.receive({ command: "generateAiCommitMessage", requestId: 3 });
    await nextTurn();
    assert.equal(calls.length, 2);
    calls[1].chunk?.("新分片");
    calls[1].finish("新结果");
    await nextTurn();
    assert.deepStrictEqual(
      stub.posted
        .filter(m => m.command === "aiChunk")
        .map(m => [m.requestId, m.text]),
      [
        [1, "首轮分片"],
        [2, "新分片"]
      ]
    );
    assert.deepStrictEqual(
      stub.posted.filter(m => m.command === "aiDone").map(m => m.requestId),
      [2]
    );
    assert.equal(results(stub)[0].text, "新结果");
    stub.receive({ command: "commit", message: "手写草稿" });
    assert.equal(await pending, "手写草稿");
  });

  test("初始和刷新中的模型查询迟到，不得重新开启 AI 或回写旧状态", async () => {
    const stub = stubLivePanel();
    const initial = deferred<string>();
    const stale = deferred<string>();
    const latest = deferred<string>();
    const labels = [initial, stale, latest];
    AIProvider.prototype.currentModelLabel = () => labels.shift()!.promise;
    const pending = inputCommitMessage("草稿", true, [
      planned("wc", fakeRepo())
    ]);
    await nextTurn();
    stub.enable(false);
    assert.ok(stub.panel.html.includes('"enabled":false'));
    const html = stub.panel.html;
    initial.resolve("旧初始模型");
    await nextTurn();
    assert.equal(stub.panel.html, html);
    assert.equal(stub.posted.length, 0);
    stub.enable(true);
    assert.equal(stub.posted.at(-1)?.enabled, true);
    stub.enable(false);
    const disabled = stub.posted.at(-1)!;
    assert.equal(disabled.enabled, false);
    stub.enable(true);
    latest.resolve("当前模型");
    await nextTurn();
    const current = stub.posted.at(-1)!;
    assert.equal(current.modelName, "当前模型");
    assert.ok(Number(current.version) > Number(disabled.version));
    stale.resolve("旧刷新模型");
    await nextTurn();
    assert.strictEqual(stub.posted.at(-1), current);
    assert.equal(stub.panel.html, html);
    stub.receive({ command: "cancel" });
    assert.equal(await pending, undefined);
  });

  test("披露等待中关闭并重启，旧同意不能授权或启动生成，旧拒绝不能结束新请求", async () => {
    const stub = stubLivePanel();
    const consent = memento(false);
    const dismissed = deferred<string | undefined>();
    const accepted = deferred<string | undefined>();
    const current = deferred<string | undefined>();
    const prompts = [dismissed, accepted, current];
    window.showWarningMessage = (() =>
      prompts.shift()!.promise) as typeof window.showWarningMessage;
    let runs = 0;
    const pending = inputCommitMessage(
      "草稿",
      true,
      [planned("wc", fakeRepo())],
      {
        memento: consent,
        generate: async () => {
          runs++;
          return { message: "新结果", truncated: false, skippedBinary: [] };
        }
      }
    );
    await nextTurn();
    for (const requestId of [1, 2, 3]) {
      if (requestId > 1) {
        stub.enable(false);
        stub.enable(true);
      }
      stub.receive({ command: "generateAiCommitMessage", requestId });
      await nextTurn();
    }
    assert.equal(prompts.length, 0);
    dismissed.resolve(undefined);
    accepted.resolve("Continue");
    await nextTurn();
    assert.ok(!consent.state.has("svn.ai.disclosureShown"));
    assert.equal(runs, 0);
    assert.equal(results(stub).length, 0);
    current.resolve("Continue");
    await nextTurn();
    assert.equal(consent.state.get("svn.ai.disclosureShown"), true);
    assert.equal(runs, 1);
    assert.equal(results(stub).length, 1);
    assert.equal(stub.posted.find(m => m.command === "aiDone")!.requestId, 3);
    assert.equal(results(stub)[0].text, "新结果");
    stub.receive({ command: "cancel" });
    assert.equal(await pending, undefined);
  });

  test("面板协议：模型状态、流式生成、打开设置，取消不提交", async () => {
    const port = await startServer((_req, res) =>
      sse(res, ["chore: ", "panel flow"])
    );
    stubConfig(modelSettings(port));
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    const executed: string[] = [];
    commands.executeCommand = (async (command: string) => {
      executed.push(command);
      return undefined;
    }) as typeof commands.executeCommand;
    const root = path.resolve("wc", "A");
    const pending = inputCommitMessage("", true, [planned(root, fakeRepo())], {
      memento: memento(),
      generate: generateCommitMessageForGroups
    });
    await waitFor(() => stub.panel.html.length > 0, 5000, "panel html");
    assert.ok(stub.panel.html.includes(getCommitAiStrings().generate));
    stub.receive({ command: "ready" });
    await waitFor(
      () => stub.posted.some(m => m.command === "aiState"),
      5000,
      "aiState"
    );
    const state = stub.posted.find(m => m.command === "aiState")!;
    assert.equal(state.enabled, true);
    assert.equal(state.modelName, "Local Test Model");

    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 1, 5000, "aiDone");
    assert.ok(stub.posted.some(m => m.command === "aiChunk"));
    const done = results(stub)[0];
    assert.equal(done.status, "done");
    assert.equal(done.text, "chore: panel flow");
    assert.equal(done.modelName, "Local Test Model");
    assert.equal(done.truncated, false);
    assert.deepStrictEqual(done.skippedBinary, []);

    stub.receive({ command: "openAiSettings" });
    await waitFor(
      () => executed.includes("svn.configureAIModels"),
      2000,
      "settings"
    );
    stub.receive({ command: "cancel" });
    assert.equal(await pending, undefined);
  });

  test("未同意披露时拒绝发送；同意后发送；停止靠取消令牌；空文本与禁用报错", async () => {
    const requests: string[] = [];
    const port = await startServer((_req, res, body) => {
      const prompt = promptOf(body);
      requests.push(prompt);
      if (prompt.includes("STOP_ME")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'
        );
        setTimeout(() => res.end(), 3000);
        return;
      }
      if (prompt.includes("EMPTY")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"response.completed","response":{}}\n\n');
        res.end();
        return;
      }
      sse(res, ["ok"]);
    });
    stubConfig(modelSettings(port));
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    const dismissals: string[] = [];
    window.showWarningMessage = (async (message: string) => {
      dismissals.push(message);
      return undefined;
    }) as typeof window.showWarningMessage;
    const root = path.resolve("wc", "A");
    const denied = memento(false);
    const pending = inputCommitMessage("", true, [planned(root, fakeRepo())], {
      memento: denied,
      generate: generateCommitMessageForGroups
    });
    await waitFor(() => stub.panel.html.length > 0, 5000, "panel html");
    assert.ok(stub.panel.html.includes(getCommitAiStrings().generate));
    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 1, 5000, "denied done");
    assert.equal(dismissals.length, 1);
    assert.equal(requests.length, 0);
    assert.deepStrictEqual(results(stub)[0], { status: "stopped" });
    assert.ok(!denied.state.get("svn.ai.disclosureShown"));
    stub.receive({ command: "cancel" });
    assert.equal(await pending, undefined);
  });

  test("生成中停止、空文本、禁用后直接报错、模型缺失后恢复", async () => {
    const requests: string[] = [];
    const port = await startServer((_req, res, body) => {
      const prompt = promptOf(body);
      requests.push(prompt);
      if (prompt.includes("STOP_ME")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'
        );
        setTimeout(() => res.end(), 3000);
        return;
      }
      if (prompt.includes("EMPTY")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"response.completed","response":{}}\n\n');
        res.end();
        return;
      }
      sse(res, ["fix: recovered"]);
    });
    stubConfig({
      "ai.enabled": true,
      "ai.model": "custom:missing",
      "ai.customModels": []
    });
    const stub = createPanelStub();
    window.createWebviewPanel = (() =>
      stub.panel) as typeof window.createWebviewPanel;
    const root = path.resolve("wc", "A");
    const pending = inputCommitMessage("", true, [planned(root, fakeRepo())], {
      memento: memento(),
      generate: generateCommitMessageForGroups
    });
    await waitFor(() => stub.panel.html.length > 0, 5000, "panel html");
    assert.ok(!stub.panel.html.includes("Local Test Model"));

    // 模型缺失：配置错误指向 AI 模型设置，不发送请求
    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 1, 5000, "config error done");
    const failed = results(stub)[0] as {
      status: string;
      configError?: boolean;
      error?: string;
    };
    assert.equal(failed.status, "error");
    assert.equal(failed.configError, true);
    assert.equal(failed.error, getCommitAiStrings().modelSettingsHint);
    assert.equal(requests.length, 0);

    // 模型恢复后生成成功
    stubConfig(modelSettings(port));
    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 2, 5000, "recovered done");
    const done = results(stub)[1] as {
      status: string;
      text?: string;
      modelName?: string;
    };
    assert.equal(done.status, "done");
    assert.equal(done.text, "fix: recovered");
    assert.equal(done.modelName, "Local Test Model");

    // 生成中停止靠取消令牌
    settings["ai.prompt"] = "STOP_ME {diff}";
    stub.receive({ command: "generateAiCommitMessage" });
    // 恢复模型已经发送过一次请求，等停止用例的分片实际抵达再取消。
    await waitFor(
      () =>
        stub.posted.some(m => m.command === "aiChunk" && m.text === "partial"),
      5000,
      "stream started"
    );
    assert.equal(requests.length, 2);
    assert.ok(requests[1].includes("STOP_ME"));
    stub.receive({ command: "stopAiCommitMessage" });
    await waitFor(() => results(stub).length === 3, 5000, "stopped done");
    assert.deepStrictEqual(results(stub)[2], { status: "stopped" });

    // 空文本报错
    settings["ai.prompt"] = "EMPTY {diff}";
    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 4, 5000, "empty done");
    const empty = results(stub)[3] as { status: string; error?: string };
    assert.equal(empty.status, "error");
    assert.equal(empty.error, getCommitAiStrings().noText);

    // 禁用后直接报错，不发送
    settings["ai.enabled"] = false;
    stub.receive({ command: "generateAiCommitMessage" });
    await waitFor(() => results(stub).length === 5, 5000, "disabled done");
    const disabled = results(stub)[4] as { status: string; error?: string };
    assert.equal(disabled.status, "error");
    assert.ok(disabled.error?.includes("svn.ai.enabled"));
    assert.equal(requests.length, 3);
    assert.ok(requests[2].includes("EMPTY"));

    // 提交按钮回的文本直接resolve，取消不提交
    stub.receive({ command: "commit", message: done.text });
    assert.equal(await pending, "fix: recovered");
  });
});
