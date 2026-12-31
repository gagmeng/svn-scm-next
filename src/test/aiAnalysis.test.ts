import * as assert from "assert";
import { CancellationError, Uri } from "vscode";
import { JSDOM } from "jsdom";
import { buildRequestBody } from "../ai/customModels";
import {
  decodeDiffBuffer,
  stripBinarySectionsWithReport,
  truncateHeadAndTail
} from "../ai/diffCollector";
import {
  AnalysisContextCollector,
  AnalysisUnavailableError,
  actionLabel,
  prepareAnalysisDiff,
  repoUrlForPath
} from "../ai/analysisContext";
import { getAnalysisStrings, renderAiAnalysisHtml } from "../ai/analysisHtml";
import { IRemoteRepository } from "../remoteRepository";
import { ISvnLogEntry } from "../common/types";
import { iconv } from "../vscodeModules";

/**
 * A stand-in for the SVN read the collector performs. `remote` is the only
 * method the analysis path calls; `diffRange`/`diffRevision` throw so a test
 * that accidentally takes the old `-U0` path fails loudly.
 */
function fakeRepo(
  diffRangeBuffer: IRemoteRepository["diffRangeBuffer"],
  root = "svn://host/repo"
): IRemoteRepository {
  return {
    getRepositoryRoot: () => root,
    diffRangeBuffer,
    diffRange: () => {
      throw new Error("the analysis must not use diffRange");
    },
    diffRevision: () => {
      throw new Error("the analysis must not use diffRevision");
    }
  } as unknown as IRemoteRepository;
}

function entry(overrides: Partial<ISvnLogEntry> = {}): ISvnLogEntry {
  return {
    revision: "1234",
    author: "alice",
    date: "2026-12-01T10:00:00Z",
    msg: "Fix the widget parser\n\nDetails here",
    paths: [
      { _: "/trunk/src/foo.ts", action: "M", kind: "file" },
      { _: "/trunk/src", action: "M", kind: "dir" }
    ],
    ...overrides
  };
}

const LOG_TARGET = Uri.parse("svn://host/repo/trunk");

function patchFor(path: string, body: string): string {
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

function openAnalysisDom() {
  const posted: Array<Record<string, unknown>> = [];
  const html = renderAiAnalysisHtml({
    nonce: "test-nonce",
    cspSource: "vscode-resource:",
    styleUri: "vscode-resource:/ai-analysis.css"
  });
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window: any) {
      window.acquireVsCodeApi = () => ({
        postMessage(message: unknown) {
          posted.push(message as Record<string, unknown>);
        }
      });
    }
  });
  return { window: dom.window as any, posted };
}

async function settle(window: any) {
  await new Promise(resolve => setTimeout(resolve, 20));
  void window;
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    kind: "revision",
    label: "r1234 · alice",
    chips: ["r1234", "alice"],
    diff: patchFor("foo.ts", "-const a = 1;\n+const a = 2;"),
    truncated: false,
    skippedBinary: [],
    meta: {
      revision: "1234",
      author: "alice",
      date: "2026-12-01T10:00:00Z",
      message: "Fix the widget parser"
    },
    modelName: "Test Model",
    busy: false,
    turns: [],
    ...overrides
  };
}

suite("AI 分析：diff 预处理", () => {
  test("stripBinarySectionsWithReport 整段丢弃二进制文件并报告文件名", () => {
    const diff = [
      patchFor("src/a.ts", "-old\n+new"),
      "Index: assets/logo.png",
      "===================================================================",
      "Cannot display: file marked as a binary type.",
      "svn:mime-type = image/png",
      "",
      patchFor("src/b.ts", "-x\n+y")
    ].join("\n");
    const stripped = stripBinarySectionsWithReport(diff);
    assert.deepStrictEqual(stripped.skipped, ["logo.png"]);
    assert.ok(stripped.diff.includes("Index: src/a.ts"));
    assert.ok(stripped.diff.includes("Index: src/b.ts"));
    assert.ok(!stripped.diff.includes("logo.png"));
    assert.ok(!stripped.diff.includes("Cannot display"));
    assert.ok(!stripped.diff.includes("svn:mime-type"));
  });

  test("只有二进制段时 diff 为空，但报告保留", () => {
    const diff = [
      "Index: bin/a.dat",
      "===================================================================",
      "Cannot display: file marked as a binary type.",
      "svn:mime-type = application/octet-stream",
      ""
    ].join("\n");
    const stripped = stripBinarySectionsWithReport(diff);
    assert.strictEqual(stripped.diff.trim(), "");
    assert.deepStrictEqual(stripped.skipped, ["a.dat"]);
  });

  test("truncateHeadAndTail 保留头尾并显式标记截断", () => {
    const text = "H".repeat(50) + "M".repeat(200) + "T".repeat(50);
    const kept = truncateHeadAndTail(text, 100);
    assert.strictEqual(kept.truncated, true);
    assert.ok(kept.text.startsWith("H".repeat(50)));
    assert.ok(kept.text.includes("\n... (truncated) ...\n"));
    assert.ok(kept.text.endsWith("T".repeat(50)));
    assert.ok(!kept.text.includes("M"));
    const untouched = truncateHeadAndTail("short", 100);
    assert.deepStrictEqual(untouched, { text: "short", truncated: false });
  });

  test("decodeDiffBuffer 逐段解码混合编码并报告二进制", () => {
    const utf8 = Buffer.from(patchFor("src/a.ts", "-旧\n+新"), "utf8");
    const gbk = Buffer.from(
      iconv.encode(patchFor("legacy/b.c", "+// 中文注释"), "gbk")
    );
    const binary = Buffer.from(
      [
        "Index: bin/logo.png",
        "===================================================================",
        "Cannot display: file marked as a binary type.",
        "svn:mime-type = image/png",
        ""
      ].join("\n"),
      "utf8"
    );
    const raw = Buffer.concat([utf8, gbk, binary]);
    const decoded = decodeDiffBuffer(raw);
    assert.deepStrictEqual(decoded.skippedBinary, ["logo.png"]);
    assert.ok(decoded.diff.includes("+新"));
    assert.ok(
      decoded.diff.includes("中文注释"),
      `GBK 段不能乱码，实际：${decoded.diff}`
    );
    assert.ok(!decoded.diff.includes("logo.png"));
  });

  test("prepareAnalysisDiff 组合解码、二进制报告与截断", () => {
    const big = Buffer.from(
      patchFor("src/big.ts", "-x\n+" + "y".repeat(200)),
      "utf8"
    );
    const prepared = prepareAnalysisDiff(big, 80);
    assert.strictEqual(prepared.truncated, true);
    assert.ok(prepared.diff.includes("\n... (truncated) ...\n"));
    assert.deepStrictEqual(prepared.skippedBinary, []);

    const binaryOnly = Buffer.from(
      [
        "Index: bin/x.png",
        "===================================================================",
        "Cannot display: file marked as a binary type.",
        ""
      ].join("\n"),
      "utf8"
    );
    const only = prepareAnalysisDiff(binaryOnly);
    assert.strictEqual(only.diff.trim(), "");
    assert.deepStrictEqual(only.skippedBinary, ["x.png"]);
    assert.strictEqual(only.truncated, false);
  });
});

suite("AI 分析：上下文收集", () => {
  test("revision 用 diffRangeBuffer 取 r-1:r，目录行与已删路径也能分析", async () => {
    const calls: Array<{ from: string; to: string; target: string }> = [];
    const repo = fakeRepo(async (from, to, target) => {
      calls.push({ from, to, target: String(target) });
      return Buffer.from(patchFor("foo.ts", "-a\n+b"), "utf8");
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const context = await collector.collect("revision", entry(), {
      revision: "1234"
    });
    assert.deepStrictEqual(
      calls.map(c => [c.from, c.to]),
      [["1233", "1234"]]
    );
    assert.strictEqual(calls[0].target, LOG_TARGET.toString());
    assert.strictEqual(context.kind, "revision");
    assert.strictEqual(context.label, "r1234 · alice");
    assert.deepStrictEqual(context.chips, ["r1234", "alice"]);
    assert.ok(context.diff.includes("foo.ts"));
    assert.strictEqual(context.meta.author, "alice");
    assert.strictEqual(
      context.meta.message,
      "Fix the widget parser\n\nDetails here"
    );
  });

  test("r1 的上一版本是 r0", async () => {
    const calls: Array<[string, string]> = [];
    const repo = fakeRepo(async (from, to) => {
      calls.push([from, to]);
      return Buffer.from(patchFor("foo.ts", "-a\n+b"), "utf8");
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    await collector.collect("revision", entry({ revision: "1", author: "" }), {
      revision: "1"
    });
    assert.deepStrictEqual(calls, [["0", "1"]]);
  });

  test("没有差异且无二进制段时拒绝，二进制变更仍可分析", async () => {
    const emptyRepo = fakeRepo(async () => Buffer.from("", "utf8"));
    const collector = new AnalysisContextCollector(emptyRepo, LOG_TARGET);
    await assert.rejects(
      collector.collect("revision", entry(), { revision: "1234" }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /no changes to analyze/.test((error as Error).message)
    );

    const binaryRepo = fakeRepo(async () =>
      Buffer.from(
        [
          "Index: bin/logo.png",
          "===================================================================",
          "Cannot display: file marked as a binary type.",
          ""
        ].join("\n"),
        "utf8"
      )
    );
    const binary = await new AnalysisContextCollector(
      binaryRepo,
      LOG_TARGET
    ).collect("revision", entry(), { revision: "1234" });
    assert.strictEqual(binary.diff.trim(), "");
    assert.deepStrictEqual(binary.skippedBinary, ["logo.png"]);
  });

  test("file 用仓库根 + 日志路径作为目标，目录给出与 openDiff 一致的提示", async () => {
    const calls: Array<{ target: string; uri: boolean }> = [];
    const repo = fakeRepo(async (_from, _to, target) => {
      calls.push({
        target: String(target),
        uri: target instanceof Uri
      });
      return Buffer.from(patchFor("foo.ts", "-a\n+b"), "utf8");
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const context = await collector.collect("file", entry(), {
      revision: "1234",
      path: "/trunk/src/foo.ts",
      action: "M"
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].uri, true);
    assert.strictEqual(calls[0].target, "svn://host/repo/trunk/src/foo.ts");
    assert.strictEqual(context.kind, "file");
    assert.strictEqual(context.label, "r1234 · /trunk/src/foo.ts · Modified");
    assert.deepStrictEqual(context.chips, ["r1234", "foo.ts", "Modified"]);
    assert.strictEqual(context.meta.path, "/trunk/src/foo.ts");
    assert.strictEqual(context.meta.action, "M");

    await assert.rejects(
      collector.collect("file", entry(), {
        revision: "1234",
        path: "/trunk/src",
        action: "M"
      }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /is a directory; expand the commit/.test((error as Error).message)
    );
    await assert.rejects(
      collector.collect("file", entry(), {
        revision: "1234",
        path: "/trunk/not-there.ts",
        action: "A"
      }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /is not part of r1234/.test((error as Error).message)
    );
  });

  test("range 归一化先后顺序并复用 compareRevisions 的区间语义", async () => {
    const calls: Array<[string, string]> = [];
    const repo = fakeRepo(async (from, to) => {
      calls.push([from, to]);
      return Buffer.from(patchFor("foo.ts", "-a\n+b"), "utf8");
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const context = await collector.collect(
      "range",
      entry({ revision: "1234" }),
      {
        revision: "1234",
        from: "1300"
      }
    );
    assert.deepStrictEqual(calls, [["1234", "1300"]]);
    assert.strictEqual(context.kind, "range");
    assert.strictEqual(context.label, "r1234..r1300");
    assert.deepStrictEqual(context.chips, ["r1234", "r1300"]);
    assert.strictEqual(context.meta.from, "1234");
    assert.strictEqual(context.meta.to, "1300");

    await assert.rejects(
      collector.collect("range", entry(), { revision: "1234", from: "1234" }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /Pick another revision/.test((error as Error).message)
    );
    await assert.rejects(
      collector.collect("range", entry(), { revision: "1234" }),
      (error: unknown) => error instanceof AnalysisUnavailableError
    );

    const emptyRange = new AnalysisContextCollector(
      fakeRepo(async () => Buffer.from("", "utf8")),
      LOG_TARGET
    );
    await assert.rejects(
      emptyRange.collect("range", entry(), { revision: "1234", from: "1200" }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /have no differences/.test((error as Error).message)
    );
  });

  test("ask 保留问题并带入文件或修订上下文", async () => {
    const repo = fakeRepo(async () =>
      Buffer.from(patchFor("foo.ts", "-a\n+b"), "utf8")
    );
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const fileAsk = await collector.collect("ask", entry(), {
      revision: "1234",
      path: "/trunk/src/foo.ts",
      action: "M",
      question: "  为什么要改这里？  "
    });
    assert.strictEqual(fileAsk.kind, "ask");
    assert.strictEqual(fileAsk.diff, fileAsk.diff); // diff is a string
    assert.ok(fileAsk.diff.includes("foo.ts"));
    assert.strictEqual(fileAsk.meta.question, "为什么要改这里？");
    assert.strictEqual(fileAsk.meta.path, "/trunk/src/foo.ts");

    const revisionAsk = await collector.collect("ask", entry(), {
      revision: "1234",
      question: "这个提交安全吗？"
    });
    assert.strictEqual(revisionAsk.kind, "ask");
    assert.strictEqual(revisionAsk.meta.question, "这个提交安全吗？");

    await assert.rejects(
      collector.collect("ask", entry(), { revision: "1234", question: "   " }),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /Type a question/.test((error as Error).message)
    );
  });

  test("单文件提问遇到无效路径、目录、空差异或读取失败都不扩大到整个修订", async () => {
    const targets: string[] = [];
    const failure = new Error("读取失败");
    const repo = fakeRepo(async (_from, _to, target) => {
      targets.push(String(target));
      if (target === LOG_TARGET)
        return Buffer.from(patchFor("other.ts", "+未选内容"));
      if (targets.length === 1) return Buffer.alloc(0);
      throw failure;
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const ask = (path: string) =>
      collector.collect("ask", entry(), {
        revision: "1234",
        path,
        question: "原因？"
      });
    for (const path of ["", "/trunk/unknown", "/trunk/src"]) {
      await assert.rejects(ask(path), AnalysisUnavailableError);
    }
    assert.deepStrictEqual(targets, []);
    await assert.rejects(ask("/trunk/src/foo.ts"), AnalysisUnavailableError);
    await assert.rejects(ask("/trunk/src/foo.ts"), error => error === failure);
    assert.deepStrictEqual(
      targets,
      Array(2).fill("svn://host/repo/trunk/src/foo.ts")
    );
  });

  test("单文件提问取消后不再发出差异请求，也不使用迟到的结果", async () => {
    const args = {
      revision: "1234",
      path: "/trunk/src/foo.ts",
      question: "原因？"
    };
    const controller = new AbortController();
    let calls = 0;
    const repo = fakeRepo(async (_from, _to, target, signal) => {
      calls++;
      assert.strictEqual(signal, controller.signal);
      assert.notStrictEqual(target, LOG_TARGET);
      controller.abort();
      return Buffer.from(patchFor("foo.ts", "+迟到的结果"));
    });
    const collector = new AnalysisContextCollector(repo, LOG_TARGET);
    const ask = () =>
      collector.collect("ask", entry(), args, controller.signal);
    await assert.rejects(ask(), CancellationError);
    await assert.rejects(ask(), CancellationError);
    assert.strictEqual(calls, 1);

    const cancelled = new CancellationError();
    const interrupted = new AnalysisContextCollector(
      fakeRepo(async () => {
        calls++;
        throw cancelled;
      }),
      LOG_TARGET
    );
    await assert.rejects(
      interrupted.collect("ask", entry(), args),
      error => error === cancelled
    );
    assert.strictEqual(calls, 2);
  });

  test("单文件提问保留日志路径中的字面百分号、井号和中文", async () => {
    const path = "/trunk/新 文件%2F@#.ts";
    const repo = fakeRepo(async (_from, _to, target) => {
      assert.ok(target instanceof Uri);
      assert.strictEqual(target.path, `/repo${path}`);
      assert.strictEqual(target.fragment, "");
      return Buffer.from(patchFor(path, "+修改"));
    });
    await new AnalysisContextCollector(repo, LOG_TARGET).collect(
      "ask",
      entry({ paths: [{ _: path, action: "M", kind: "file" }] }),
      { revision: "1234", path, question: "原因？" }
    );
  });

  test("路径已编码的仓库 URL 原样返回，缺仓库根时报友好错误", () => {
    assert.strictEqual(
      repoUrlForPath(
        fakeRepo(async () => Buffer.alloc(0)),
        "svn+ssh://h/x"
      ),
      "svn+ssh://h/x"
    );
    assert.strictEqual(
      repoUrlForPath(
        fakeRepo(async () => Buffer.alloc(0), "https://h/r/"),
        "/trunk/a.ts"
      ),
      "https://h/r/trunk/a.ts"
    );
    const noRoot = {
      diffRangeBuffer: async () => Buffer.alloc(0)
    } as unknown as IRemoteRepository;
    assert.throws(
      () => repoUrlForPath(noRoot, "/trunk/a.ts"),
      (error: unknown) =>
        error instanceof AnalysisUnavailableError &&
        /Unable to determine the repository root/.test((error as Error).message)
    );
  });

  test("actionLabel 本地化动作字母，未知值原样返回", () => {
    assert.strictEqual(actionLabel("A"), "Added");
    assert.strictEqual(actionLabel("D"), "Deleted");
    assert.strictEqual(actionLabel("M"), "Modified");
    assert.strictEqual(actionLabel("R"), "Replaced");
    assert.strictEqual(actionLabel("X"), "X");
    assert.strictEqual(actionLabel(undefined), "");
  });
});

suite("AI 分析：对话消息请求体", () => {
  const model = (overrides: Record<string, unknown> = {}) => ({
    id: "cm_x",
    createdAt: 1,
    updatedAt: 1,
    displayName: "Chat Model",
    type: "openai" as const,
    baseUrl: "https://api.example.com",
    useFullUrl: false,
    openaiEndpoint: "/v1/responses" as const,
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
  });
  const messages = [
    { role: "user" as const, content: "first" },
    { role: "assistant" as const, content: "answer" },
    { role: "user" as const, content: "follow-up" }
  ];

  test("Responses 端点多轮消息使用字符串 content 与真实角色", () => {
    const body = buildRequestBody(model(), messages, true) as Record<
      string,
      unknown
    >;
    // EasyInputMessage: content 为字符串，assistant 轮不得编码为
    // output_text 分片（严格网关会以 HTTP 400 校验错误拒绝）。
    assert.deepStrictEqual(body.input, [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "follow-up" }
    ]);
    assert.ok(typeof body.instructions === "string");
    assert.ok(body.instructions.length > 0);
  });

  test("Chat Completions 与 Anthropic 原样携带 role/content", () => {
    const chat = buildRequestBody(
      model({ openaiEndpoint: "/v1/chat/completions" }),
      messages,
      true
    );
    assert.deepStrictEqual(chat.messages, messages);
    const anthropic = buildRequestBody(
      model({ type: "anthropic" }),
      messages,
      true
    );
    assert.deepStrictEqual(anthropic.messages, messages);
    // A plain string prompt still becomes one user message.
    const single = buildRequestBody(model(), "hello", false);
    assert.deepStrictEqual(single.input, [{ role: "user", content: "hello" }]);
  });
});

suite("AI 分析：页面脚本", () => {
  test("渲染完整文档、CSP、无 emoji 且内联图标为描边 SVG", () => {
    const html = renderAiAnalysisHtml({
      nonce: "nonce-ai",
      cspSource: "vscode-resource:",
      styleUri: "vscode-resource:/ai-analysis.css"
    });
    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.ok(html.includes("script-src 'nonce-nonce-ai'"));
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes('href="vscode-resource:/ai-analysis.css"'));
    assert.ok(!/unsafe-inline/.test(html));
    assert.ok(!/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html));
    assert.ok(html.includes('id="askPopover"') === false);
    assert.ok(html.includes('id="followUp"'));
    assert.ok(html.includes('id="transcript"'));
  });

  test("脚本文案键都在 getAnalysisStrings 中", () => {
    const html = renderAiAnalysisHtml({
      nonce: "n",
      cspSource: "vscode-resource:",
      styleUri: "vscode-resource:/ai-analysis.css"
    });
    const json = /const analysisTexts = (\{.*?\});\n/.exec(html);
    assert.ok(json, "analysisTexts must be injected");
    const texts = JSON.parse(json![1]) as Record<string, string>;
    const script = html.slice(html.indexOf("(() => {"));
    const keys = new Set<string>();
    const re = /T\("([^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(script))) {
      keys.add(match[1]);
    }
    for (const key of keys) {
      assert.ok(
        key in texts,
        `the page script uses T("${key}") but no such string is injected`
      );
    }
    assert.ok(Object.keys(texts).length > 20);
  });

  test("挂载后先发 ready，收到会话后渲染上下文、模型与提示", async () => {
    const { window, posted } = openAnalysisDom();
    try {
      await settle(window);
      assert.deepStrictEqual({ ...posted[0] }, { command: "ready" });
      const doc = window.document;
      window.postMessage(
        {
          command: "session",
          state: session({
            truncated: true,
            skippedBinary: ["logo.png"],
            notice: "Cancelled."
          }),
          loading: false
        },
        "*"
      );
      await settle(window);
      assert.ok(!doc.getElementById("contextRow").hidden);
      assert.deepStrictEqual(
        Array.from(doc.querySelectorAll("#contextChips .context-chip")).map(
          (n: any) => n.textContent
        ),
        ["r1234", "alice"]
      );
      assert.strictEqual(
        doc.getElementById("contextLabel").textContent,
        "r1234 · alice"
      );
      assert.strictEqual(
        doc.getElementById("modelChip").textContent,
        "Model: Test Model"
      );
      assert.ok(!doc.getElementById("modelChip").hidden);
      const notice = doc.getElementById("notice").textContent;
      assert.ok(notice.includes("only the head and the tail"));
      assert.ok(notice.includes("Binary files were skipped: logo.png"));
      assert.ok(notice.includes("Cancelled."));
      assert.ok(!doc.getElementById("contextPanel").hidden);
      assert.ok(doc.getElementById("contextDiff").hidden);
      doc.getElementById("contextToggle").click();
      assert.ok(!doc.getElementById("contextDiff").hidden);
      assert.ok(
        doc.getElementById("contextDiff").textContent.includes("Index: foo.ts")
      );
      assert.ok(doc.getElementById("errorBanner").hidden);
    } finally {
      window.close();
    }
  });

  test("流式回答先转义 HTML 再渲染 Markdown，追问/停止/复制/导出/设置都走消息", async () => {
    const { window, posted } = openAnalysisDom();
    try {
      await settle(window);
      const doc = window.document;
      const turns: any[] = [];
      window.postMessage(
        {
          command: "session",
          state: session({ busy: true, turns }),
          loading: false
        },
        "*"
      );
      await settle(window);

      const streaming = {
        role: "assistant",
        text: "# Title\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://example.com)\n\n`code` **bold** *em*\n\n- one\n- two\n\n```js\nconst a = 1 < 2;\n```",
        model: "Test Model",
        status: "streaming"
      };
      const turnNode = () =>
        doc.querySelector("#transcript .turn.assistant") as HTMLElement;
      window.postMessage(
        {
          command: "session",
          state: session({ busy: true, turns: [streaming] }),
          loading: false
        },
        "*"
      );
      await settle(window);
      window.postMessage({ command: "turn", index: 0, turn: streaming }, "*");
      await settle(window);
      assert.ok(turnNode());
      const body = turnNode().querySelector(".turn-body") as HTMLElement;
      const markup = body.innerHTML;
      assert.ok(!markup.includes("<script>alert(1)</script>"));
      assert.ok(!markup.includes("<script"));
      assert.ok(markup.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
      assert.ok(!markup.includes("javascript:"));
      assert.ok(markup.includes('href="https://example.com"'));
      assert.ok(markup.includes('rel="noopener noreferrer"'));
      assert.ok(markup.includes("<code>code</code>"));
      assert.ok(markup.includes("<strong>bold</strong>"));
      assert.ok(markup.includes("<em>em</em>"));
      assert.ok(markup.includes("<ul><li>one</li><li>two</li></ul>"));
      assert.ok(markup.includes('<pre class="code"><code data-lang="js">'));
      assert.ok(markup.includes("const a = 1 &lt; 2;"));
      assert.ok(turnNode().classList.contains("status-streaming"));
      assert.ok(turnNode().querySelector(".spinner"));
      assert.ok(!doc.getElementById("stopButton").hidden);
      assert.ok(doc.getElementById("followUp").disabled);

      // Finish the turn: spinner goes away, composer unlocks, copy enabled.
      const done = { ...streaming, status: "done" };
      window.postMessage({ command: "turn", index: 0, turn: done }, "*");
      await settle(window);
      assert.ok(turnNode().classList.contains("status-done"));
      assert.ok(!turnNode().querySelector(".spinner"));
      window.postMessage(
        {
          command: "session",
          state: session({
            busy: false,
            turns: [{ ...streaming, status: "done" }]
          }),
          loading: false
        },
        "*"
      );
      await settle(window);
      assert.ok(doc.getElementById("stopButton").hidden);
      assert.ok(!doc.getElementById("followUp").disabled);
      assert.ok(!doc.getElementById("copyButton").disabled);

      // Follow-up: Enter sends, Shift+Enter does not.
      const input = doc.getElementById("followUp") as HTMLTextAreaElement;
      input.value = "为什么这样改？";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      assert.ok(
        !(doc.getElementById("sendButton") as HTMLButtonElement).disabled
      );
      input.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          shiftKey: true
        })
      );
      assert.ok(
        !posted.some(m => m.command === "ask"),
        "Shift+Enter only inserts a newline"
      );
      input.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true
        })
      );
      const ask = posted.filter(m => m.command === "ask").at(-1);
      assert.deepStrictEqual(
        { ...ask },
        { command: "ask", question: "为什么这样改？" }
      );
      assert.strictEqual(input.value, "");

      // Buttons.
      doc.getElementById("copyButton").click();
      doc.getElementById("exportButton").click();
      doc.getElementById("settingsButton").hidden = false;
      doc.getElementById("settingsButton").click();
      doc.getElementById("stopButton").hidden = false;
      doc.getElementById("stopButton").click();
      assert.deepStrictEqual(
        posted
          .filter(m => m.command !== "ready" && m.command !== "ask")
          .map(m => m.command),
        ["copy", "export", "openSettings", "stop"]
      );

      // Copy/export feedback surfaces in the composer status line.
      window.postMessage({ command: "copyResult", ok: true }, "*");
      await settle(window);
      assert.strictEqual(
        doc.getElementById("composerHint").textContent,
        "Copied"
      );
      window.postMessage(
        { command: "exportResult", ok: true, path: "x.md" },
        "*"
      );
      await settle(window);
      assert.strictEqual(
        doc.getElementById("composerHint").textContent,
        "Exported"
      );
      window.postMessage({ command: "copyResult", ok: false }, "*");
      await settle(window);
      assert.strictEqual(
        doc.getElementById("composerHint").textContent,
        "Copy failed"
      );
    } finally {
      window.close();
    }
  });

  test("模型配置错误在面板内给出打开设置入口，重试按钮只在可重试时出现", async () => {
    const { window, posted } = openAnalysisDom();
    try {
      await settle(window);
      const doc = window.document;
      window.postMessage(
        {
          command: "session",
          state: session({
            modelName: undefined,
            configError: true,
            error: getAnalysisStrings().modelSettingsHint,
            turns: [
              { role: "user", text: "Analyze this revision", status: "done" },
              {
                role: "assistant",
                text: "",
                status: "error",
                configError: true,
                error: "No language model available."
              }
            ]
          }),
          loading: false
        },
        "*"
      );
      await settle(window);
      assert.ok(doc.getElementById("modelChip").hidden);
      assert.ok(!doc.getElementById("settingsButton").hidden);
      assert.ok(!doc.getElementById("errorBanner").hidden);
      assert.strictEqual(
        doc.getElementById("errorText").textContent,
        getAnalysisStrings().modelSettingsHint
      );
      assert.ok(doc.getElementById("errorSettings").hidden === false);
      assert.ok(doc.getElementById("errorRetry").hidden === true);
      assert.ok(doc.querySelector("#transcript .turn-error"));
      const open = doc.querySelector(
        "#transcript .turn-error button"
      ) as HTMLButtonElement;
      assert.ok(open, "the failed turn offers Open AI Model Settings");
      open.click();
      assert.ok(posted.some(m => m.command === "openSettings"));

      // A plain failure (not a model config error) offers Retry instead.
      window.postMessage(
        {
          command: "session",
          state: session({
            turns: [
              { role: "user", text: "Analyze this revision", status: "done" },
              { role: "assistant", text: "", status: "error", error: "boom" }
            ]
          }),
          loading: false
        },
        "*"
      );
      await settle(window);
      assert.ok(doc.getElementById("errorSettings").hidden);
      assert.ok(!doc.getElementById("errorRetry").hidden);
      doc.getElementById("errorRetry").click();
      assert.ok(posted.some(m => m.command === "retry"));

      // Stopped turn: the banner offers Retry, the turn shows its status.
      window.postMessage(
        {
          command: "session",
          state: session({
            busy: false,
            notice: "Cancelled.",
            error: "Cancelled.",
            turns: [
              { role: "user", text: "Analyze this revision", status: "done" },
              { role: "assistant", text: "partial", status: "stopped" }
            ]
          }),
          loading: false
        },
        "*"
      );
      await settle(window);
      assert.ok(!doc.getElementById("errorBanner").hidden);
      assert.strictEqual(
        doc.getElementById("errorText").textContent,
        "Cancelled."
      );
      assert.ok(doc.getElementById("errorSettings").hidden);
      assert.ok(!doc.getElementById("errorRetry").hidden);
      const stopped = doc.querySelector("#transcript .turn.status-stopped");
      assert.ok(stopped);
      assert.ok(stopped.textContent.includes("Stopped by user"));
      assert.ok(stopped.textContent.includes("partial"));
    } finally {
      window.close();
    }
  });

  test("加载新会话时清空旧内容并显示准备提示；空会话状态显示加载错误", async () => {
    const { window } = openAnalysisDom();
    try {
      await settle(window);
      const doc = window.document;
      assert.ok(doc.getElementById("loadingNotice").hidden);
      window.postMessage(
        { command: "session", state: session(), loading: true },
        "*"
      );
      await settle(window);
      // The previous session stays visible while the new context loads.
      assert.ok(!doc.getElementById("contextRow").hidden);
      assert.ok(!doc.getElementById("loadingNotice").hidden);
      assert.ok(doc.getElementById("app").classList.contains("loading"));
      window.postMessage(
        {
          command: "session",
          state: null,
          loading: false,
          error: "Choose another revision."
        },
        "*"
      );
      await settle(window);
      assert.ok(doc.getElementById("contextRow").hidden);
      assert.ok(!doc.getElementById("errorBanner").hidden);
      assert.strictEqual(
        doc.getElementById("errorText").textContent,
        "Choose another revision."
      );
      assert.ok(doc.getElementById("followUp").disabled);
    } finally {
      window.close();
    }
  });
});
