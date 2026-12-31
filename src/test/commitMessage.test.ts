import * as assert from "assert";
import * as path from "path";
import { JSDOM } from "jsdom";
import { l10n } from "vscode";
import { renderCommitMessageHtml } from "../commitMessageHtml";
import { getCommitAiStrings } from "../ai/commitMessageAi";
import type { CommitGroup } from "../helpers/commitPaths";

suite("提交窗口", () => {
  const original = "修复记录\n</script><script>bad()</script>";
  const root = path.resolve("repo-A", "wc");
  const groups = [root, path.resolve("repo-B", "wc")].map(folder => ({
    root: folder,
    paths: [path.join(folder, "src", "a&b.ts"), path.join(folder, "<x>.txt")]
  }));
  function open(plan: readonly CommitGroup[] = groups, message = original) {
    const events: Array<{ command: string; message?: string; file?: string }> =
      [];
    const html = renderCommitMessageHtml({
      styleUri: "vscode-resource:/commit-message.css",
      cspSource: "vscode-resource:",
      nonce: "abc",
      message,
      groups: plan
    });
    const { window } = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(w) {
        Object.assign(w, {
          acquireVsCodeApi: () => ({
            postMessage: (event: any) => events.push(event)
          })
        });
      }
    });
    const document = window.document;
    const text = document.querySelector("textarea")!;
    const button = (id: string) =>
      document.querySelector<HTMLButtonElement>(`#${id}`)!;
    const reply = (command: string, message?: string) =>
      window.dispatchEvent(
        new window.MessageEvent("message", { data: { command, message } })
      );
    return { html, window, document, text, events, button, reply };
  }

  test("同名工作副本按完整路径区分，按提交顺序显示，不解释 HTML", () => {
    const { html, window, document, text } = open();
    assert.equal(text.value, original);
    assert.equal(document.querySelectorAll("script").length, 1);
    assert.match(html, /script-src 'nonce-abc'/);
    assert.deepStrictEqual(
      Array.from(
        document.querySelectorAll("summary bdi"),
        item => item.textContent
      ),
      groups.map(g => g.root)
    );
    assert.deepStrictEqual(
      Array.from(document.querySelectorAll("li"), item => item.title),
      groups.flatMap(g => g.paths)
    );
    assert.equal(
      document.querySelectorAll(".change, .reason, input[type=checkbox]")
        .length,
      0
    );
    assert.ok(document.body.textContent?.includes("<x>.txt"));
    assert.equal(document.querySelector("x"), null);
    assert.equal(document.activeElement, text);
    window.close();
  });

  test("空范围不能从按钮、表单或快捷键提交", () => {
    const { window, text, button, events, document } = open([]);
    assert.ok(button("commit").disabled);
    button("commit").click();
    document.querySelector("form")!.requestSubmit();
    text.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true })
    );
    assert.equal(events.length, 0);
    window.close();
  });

  test("过滤空组后只有一个工作副本时，不在根路径旁重复显示总数", () => {
    const { window, document, button } = open([
      { root: groups[1].root, paths: [] },
      groups[0]
    ]);
    const count = l10n.t("{0} paths", groups[0].paths.length);
    assert.equal(document.querySelector("summary")!.textContent?.trim(), root);
    assert.ok(
      document.getElementById("targetsHeading")!.textContent?.includes(count)
    );
    assert.equal(button("commit").textContent, l10n.t("Commit {0}", count));
    assert.equal(document.querySelectorAll(".preview").length, 2);
    window.close();
  });

  test("单个工作副本从十条路径开始显示查找，多个非空组始终可以查找", () => {
    for (const length of [0, 9, 10]) {
      const paths = Array.from({ length }, (_, i) => path.join(root, `${i}`));
      const { window, button } = open([
        { root, paths },
        { root, paths: [] }
      ]);
      assert.equal(Boolean(button("locatePaths")), length >= 10);
      window.close();
    }
    const { window, button } = open();
    assert.ok(button("locatePaths"));
    window.close();
  });

  test("清单查找跨目录和文件名，前后循环，退出后还原折叠、滚动、焦点和草稿", () => {
    const { window, document, text, events, button } = open();
    const list = document.querySelector(".list")!;
    const sections = list.querySelectorAll("details");
    const files = Array.from(list.querySelectorAll("li"));
    const input = document.querySelector<HTMLInputElement>("#pathQuery")!;
    const count = document.getElementById("locCount")!;
    const search = (term: string) => {
      input.value = term;
      input.dispatchEvent(new window.Event("input"));
    };
    const key = (key: string, opts: KeyboardEventInit = {}) =>
      input.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          cancelable: true,
          bubbles: true,
          ...opts
        })
      );
    const active = () => list.querySelector(".current-hit[aria-current=true]");
    sections[1].open = false;
    list.scrollTop = 75;
    text.value = "未提交的草稿";
    button("locatePaths").click();
    assert.equal(document.activeElement, input);
    search("repo-A");
    assert.equal(count.textContent, "0 / 0");
    assert.ok(button("locNext").disabled && button("locPrev").disabled);
    search("SRC\\A&B");
    assert.equal(count.textContent, "1 / 2");
    assert.equal(active(), files[0]);
    assert.equal(files[0].querySelector(".dir mark")!.textContent, "src");
    assert.equal(files[0].querySelector(".name mark")!.textContent, "a&b");
    assert.equal(key("Enter", { shiftKey: true }), false);
    assert.equal(active(), files[2]);
    assert.ok(sections[1].open);
    assert.ok(count.getAttribute("aria-label")!.includes(files[2].title));
    key("Enter");
    assert.equal(active(), files[0]);
    button("locNext").click();
    assert.equal(active(), files[2]);
    search("<x>");
    assert.equal(active(), files[1]);
    assert.equal(list.querySelectorAll(".current-hit").length, 1);
    assert.equal(list.querySelector("x"), null);
    list.scrollTop = 150;
    key("Escape");
    assert.equal(document.activeElement, button("locatePaths"));
    assert.equal(input.value, "");
    assert.equal(list.scrollTop, 75);
    assert.ok(sections[0].open && !sections[1].open);
    assert.ok(!list.querySelector("mark, [aria-current], .current-hit"));
    assert.equal(text.value, "未提交的草稿");
    assert.deepStrictEqual(
      Array.from(list.querySelectorAll(".preview"), p =>
        p.getAttribute("data-file")
      ),
      groups.flatMap(g => g.paths)
    );
    assert.equal(events.length, 0);
    window.close();
  });

  test("查找直接预览当前工作副本的匹配项，返回时保留查找位置和草稿", () => {
    const { window, document, events, text, button, reply } = open();
    button("locatePaths").click();
    const input = document.querySelector<HTMLInputElement>("#pathQuery")!;
    const preview = button("locPreview");
    const list = document.querySelector(".list")!;
    const search = (value: string) => {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    };
    assert.ok(preview?.disabled);
    assert.equal(preview.type, "button");
    assert.equal(
      preview.getAttribute("aria-label"),
      l10n.t("Preview current match")
    );
    search("missing");
    assert.ok(preview.disabled);
    search("a&b");
    input.dispatchEvent(new window.CompositionEvent("compositionstart"));
    preview.click();
    assert.equal(events.length, 0);
    input.dispatchEvent(new window.CompositionEvent("compositionend"));
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    list.scrollTop = 75;
    preview.click();
    preview.click();
    list.querySelector<HTMLButtonElement>(".preview")!.click();
    assert.equal(events.length, 1);
    assert.equal(events[0].command, "previewFile");
    assert.equal(events[0].file, groups[1].paths[0]);
    text.focus();
    reply("restorePreviewFocus");
    assert.equal(document.activeElement, preview);
    assert.equal(list.scrollTop, 75);
    assert.equal(input.value, "a&b");
    assert.equal(document.getElementById("locCount")!.textContent, "2 / 2");
    assert.equal(text.value, original);
    button("locPrev").click();
    preview.click();
    assert.equal(events[1].file, groups[0].paths[0]);
    button("locClose").click();
    reply("restorePreviewFocus");
    assert.equal(document.activeElement, button("locatePaths"));
    assert.equal(events.length, 2);
    window.close();
  });

  test("窄窗口查找避开过高的组标题，退出还原内外滚动位置", () => {
    const { window, document, button } = open();
    const form = document.querySelector("form")!;
    const list = document.querySelector<HTMLElement>(".list")!;
    const row = list.querySelector("li")!;
    const input = document.querySelector<HTMLInputElement>("#pathQuery")!;
    const setBox = (node: HTMLElement, top: number, height: number) => {
      node.getBoundingClientRect = () =>
        new window.DOMRect(0, top, 460, height);
      Object.defineProperty(node, "offsetHeight", { value: height });
    };
    setBox(form, 0, 410);
    setBox(list, 378, 107);
    setBox(list.querySelector("summary")!, 378, 110);
    setBox(row, 413, 38);
    Object.defineProperty(list, "clientHeight", { value: 107 });
    form.scrollTop = 12;
    list.scrollTop = 60;
    button("locatePaths").click();
    input.value = "a&b";
    input.dispatchEvent(new window.Event("input"));
    assert.ok(list.classList.contains("no-sticky-heading"));
    assert.equal(form.scrollTop, 53);
    button("locClose").click();
    assert.equal(form.scrollTop, 12);
    assert.equal(list.scrollTop, 60);
    assert.ok(!list.classList.contains("no-sticky-heading"));
    window.close();
  });

  test("查找框持有焦点时仅明确激活提交按钮才提交一次", () => {
    const { window, document, button, events } = open();
    button("locatePaths").click();
    const input = document.getElementById("pathQuery")!;
    assert.equal(document.activeElement, input);
    document.querySelector("form")!.requestSubmit();
    assert.equal(events.length, 0);
    button("commit").click();
    button("commit").click();
    assert.equal(events.length, 1);
    assert.equal(events[0].command, "commit");
    assert.equal(events[0].message, original);
    window.close();
  });

  test("查找索引复用于收窄、扩大和重新打开，仅清理上次匹配", () => {
    const { window, document, button } = open();
    const list = document.querySelector(".list")!;
    const input = document.querySelector<HTMLInputElement>("#pathQuery")!;
    const search = (value: string) => {
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    };
    const query = list.querySelectorAll.bind(list);
    let builds = 0;
    list.querySelectorAll = ((selector: string) => {
      if (selector === "li") builds++;
      return query(selector);
    }) as typeof list.querySelectorAll;
    button("locatePaths").click();
    assert.equal(builds, 0);
    search("src");
    const mark = list.querySelector("mark");
    search("SRC");
    assert.equal(list.querySelector("mark"), mark);
    search("src/a&b");
    assert.equal(query("mark").length, 4);
    search("missing");
    assert.equal(query("mark").length, 0);
    search(".t");
    assert.equal(query("mark").length, 4);
    button("locClose").click();
    assert.equal(query("mark").length, 0);
    button("locatePaths").click();
    search("<x>");
    assert.equal(query("mark").length, 2);
    assert.equal(builds, 1);
    window.close();
  });

  test("查找输入隔离提交、输入法和历史确认；结束后不再响应", () => {
    const { window, document, events, text, button, reply } = open();
    const input = document.querySelector<HTMLInputElement>("#pathQuery")!;
    const choice = document.getElementById("historyChoice")!;
    const key = (key: string, opts: KeyboardEventInit = {}) =>
      input.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true, ...opts })
      );
    button("locatePaths").click();
    input.value = "src";
    input.dispatchEvent(new window.Event("input"));
    key("Enter", { isComposing: true });
    key("Enter", { ctrlKey: true });
    key("Enter", { metaKey: true });
    document.querySelector("form")!.requestSubmit();
    assert.equal(document.getElementById("locCount")!.textContent, "1 / 2");
    assert.equal(events.length, 0);
    button("pickCommitMessage").click();
    reply("setMessage", "历史说明");
    input.focus();
    key("Escape", { keyCode: 229 });
    assert.ok(!choice.hidden && !document.getElementById("locator")!.hidden);
    key("Escape");
    assert.ok(!choice.hidden && document.getElementById("locator")!.hidden);
    assert.ok(button("commit").disabled);
    button("keepDraft").click();
    assert.equal(text.value, original);
    button("locatePaths").click();
    button("cancel").click();
    input.value = "src";
    input.dispatchEvent(new window.Event("input"));
    assert.ok(input.disabled && button("locNext").disabled);
    assert.ok(!document.querySelector(".current-hit"));
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["pickCommitMessage", "cancel"]
    );
    window.close();
  });

  test("单条暂存路径可见，关联说明和状态按快照转义", () => {
    const file = groups[0].paths[0];
    const { window, document, button } = open([
      {
        root,
        paths: [file],
        staged: true,
        details: new Map([
          [
            file,
            {
              addedParent: true,
              status: { letter: "R", label: "<renamed>" },
              move: { from: path.join(root, "<old>") }
            }
          ]
        ])
      }
    ]);
    assert.equal(document.querySelector(".change")!.textContent, "R");
    assert.equal(
      document.querySelector(".change")!.getAttribute("title"),
      "<renamed>"
    );
    assert.ok(
      document
        .querySelector(".reason")!
        .textContent?.includes(l10n.t("Added parent directory"))
    );
    assert.ok(
      document.querySelector(".reason")!.textContent?.includes("<old>")
    );
    assert.equal(document.querySelector("old"), null);
    assert.ok(
      document
        .querySelector(".targets")!
        .textContent?.includes(l10n.t("Staged changes and required paths"))
    );
    assert.equal(
      button("commit").textContent,
      l10n.t("Commit {0}", l10n.t("1 path"))
    );
    window.close();
  });

  test("100 条路径分组计数；预览显式触发，返回原项且保留滚动位置", () => {
    const plan = groups.map(group => ({
      root: group.root,
      paths: Array.from({ length: 50 }, (_, i) =>
        path.join(group.root, String(i), "same.txt")
      )
    }));
    const { window, document, text, events, reply } = open(plan);
    const previews = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".preview")
    );
    assert.deepStrictEqual(
      previews.map(p => p.dataset.file),
      plan.flatMap(group => group.paths)
    );
    assert.ok(previews.every(p => p.textContent?.includes(l10n.t("Preview"))));
    assert.equal(
      document.querySelectorAll("summary .status")[1].textContent,
      l10n.t("{0} paths", 50)
    );
    assert.ok(
      document
        .getElementById("targetsHeading")!
        .textContent?.includes(l10n.t("{0} paths", 100))
    );
    const list = document.querySelector(".list")!;
    list.scrollTop = 850;
    const origin = previews[84];
    origin.closest("li")!.click();
    assert.equal(events.length, 0);
    origin.click();
    text.focus();
    reply("restorePreviewFocus");
    assert.equal(document.activeElement, origin);
    assert.equal(list.scrollTop, 850);
    assert.equal(events.length, 1);
    assert.equal(events[0].command, "previewFile");
    assert.equal(events[0].file, plan[1].paths[34]);
    text.focus();
    reply("restorePreviewFocus");
    assert.equal(document.activeElement, text);
    window.close();
  });

  for (const modifier of ["ctrlKey", "metaKey"]) {
    test(`${modifier} + Enter 忽略输入法合成与长按，按钮和快捷键只提交一次`, () => {
      const { window, text, events, button } = open();
      const enter = (options: KeyboardEventInit = {}) =>
        text.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key: "Enter",
            [modifier]: true,
            cancelable: true,
            ...options
          })
        );
      enter({ isComposing: true });
      enter({ repeat: true });
      enter({ keyCode: 229 });
      text.dispatchEvent(new window.CompositionEvent("compositionstart"));
      enter();
      button("commit").click();
      text.dispatchEvent(new window.CompositionEvent("compositionend"));
      assert.equal(events.length, 0);
      enter();
      enter();
      button("commit").click();
      assert.equal(events.length, 1);
      assert.equal(events[0].command, "commit");
      assert.equal(events[0].message, original);
      window.close();
    });
  }

  test("取消历史、选择保留或恢复原稿，均不提交或改写正在输入的消息", () => {
    const { window, text, events, button, reply, document } = open();
    const pick = button("pickCommitMessage");
    pick.click();
    pick.click();
    button("commit").click();
    reply("setMessage");
    assert.equal(text.value, original);
    assert.equal(document.activeElement, text);
    assert.ok(!pick.disabled);
    pick.click();
    text.value = "草稿更新";
    reply("setMessage", "<img src=bad>");
    assert.equal(text.value, "草稿更新");
    assert.equal(document.querySelector("img"), null);
    assert.equal(document.activeElement, button("keepDraft"));
    assert.ok(button("commit").disabled);
    button("keepDraft").click();
    assert.equal(text.value, "草稿更新");
    pick.click();
    reply("setMessage", "previous");
    button("replaceDraft").click();
    assert.equal(text.value, "previous");
    button("restoreDraft").click();
    assert.equal(text.value, "草稿更新");
    assert.equal(document.activeElement, text);
    button("cancel").click();
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["pickCommitMessage", "pickCommitMessage", "pickCommitMessage", "cancel"]
    );
    window.close();
  });

  test("对照区区分历史说明和待恢复草稿，保留修改及键盘焦点", () => {
    const { window, text, document, button, reply, events } = open();
    const source = () => document.getElementById("candidateLabel")!.textContent;
    const candidate = document.getElementById("candidate")!;
    const choice = document.getElementById("historyChoice")!;
    button("pickCommitMessage").click();
    reply("setMessage", "历史说明\n第二行");
    assert.equal(source(), l10n.t("Previous commit message"));
    assert.equal(candidate.getAttribute("aria-labelledby"), "candidateLabel");
    assert.equal(text.labels![0].textContent, l10n.t("Current draft"));
    assert.equal(text.value, original);
    button("replaceDraft").click();
    text.value = "历史说明加上新的修改";
    button("restoreDraft").click();
    assert.equal(source(), l10n.t("Earlier draft"));
    assert.equal(candidate.textContent, original);
    assert.equal(candidate.querySelector("script"), null);
    assert.equal(document.activeElement, button("keepDraft"));
    assert.ok(button("commit").disabled);
    button("keepDraft").dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.equal(text.value, "历史说明加上新的修改");
    assert.equal(text.labels![0].textContent, l10n.t("Commit message"));
    assert.ok(choice.hidden);
    assert.equal(document.activeElement, text);
    button("restoreDraft").click();
    button("replaceDraft").click();
    assert.equal(text.value, original);
    button("restoreDraft").click();
    assert.equal(text.value, "历史说明加上新的修改");
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["pickCommitMessage"]
    );
    window.close();
  });

  test("空草稿直接填入历史，关闭后忽略迟到的选择", () => {
    const { window, text, button, reply } = open(groups, "");
    button("pickCommitMessage").click();
    reply("setMessage", "first");
    assert.equal(text.value, "first");
    button("pickCommitMessage").click();
    button("cancel").click();
    reply("setMessage", "late");
    assert.equal(text.value, "first");
    window.close();
  });
});

suite("提交窗口 AI 生成", () => {
  const root = path.resolve("repo-A", "wc");
  const plan: CommitGroup[] = [
    {
      root,
      paths: [path.join(root, "src", "a.ts"), path.join(root, "src", "b.ts")]
    }
  ];
  const texts = getCommitAiStrings();

  function openAi(options: {
    message?: string;
    plan?: readonly CommitGroup[];
    aiEnabled?: boolean;
    modelName?: string;
  }) {
    const events: Array<{
      command: string;
      message?: string;
      file?: string;
      requestId?: number;
    }> = [];
    const html = renderCommitMessageHtml({
      styleUri: "vscode-resource:/commit-message.css",
      cspSource: "vscode-resource:",
      nonce: "abc",
      message: options.message ?? "",
      groups: options.plan ?? plan,
      aiEnabled: options.aiEnabled ?? true,
      modelName: options.modelName
    });
    const { window } = new JSDOM(html, {
      runScripts: "dangerously",
      beforeParse(w) {
        Object.assign(w, {
          acquireVsCodeApi: () => ({
            postMessage: (event: any) => events.push(event)
          })
        });
      }
    });
    const document = window.document;
    const text = document.querySelector("textarea")!;
    const button = (id: string) =>
      document.querySelector<HTMLButtonElement>(`#${id}`)!;
    const node = (id: string) => document.getElementById(id)!;
    const post = (data: Record<string, unknown>) =>
      window.dispatchEvent(new window.MessageEvent("message", { data }));
    const reply = (command: string, message?: string) =>
      post({ command, message });
    const aiState = (enabled: boolean, modelName?: string, version?: number) =>
      post({ command: "aiState", enabled, modelName, version });
    const lastRequestId = () =>
      events.filter(e => e.command === "generateAiCommitMessage").at(-1)
        ?.requestId;
    const aiChunk = (value: string, requestId = lastRequestId()) =>
      post({ command: "aiChunk", text: value, requestId });
    const aiDone = (
      result: Record<string, unknown>,
      requestId = lastRequestId()
    ) => post({ command: "aiDone", result, requestId });
    const type = (value: string) => {
      text.value = value;
      text.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const commands = () => events.map(event => event.command);
    return {
      html,
      window,
      document,
      text,
      events,
      button,
      node,
      reply,
      aiState,
      aiChunk,
      aiDone,
      type,
      commands
    };
  }

  test("AI 关闭或没有路径时隐藏或禁用生成按钮，开启后恢复", () => {
    const off = openAi({ aiEnabled: false });
    assert.ok(off.button("aiGenerate").hidden);
    assert.ok(off.node("aiStatus").hidden);
    off.button("aiGenerate").click();
    assert.equal(off.events.length, 0);
    off.aiState(true, "Model A");
    assert.ok(!off.button("aiGenerate").hidden);
    assert.equal(off.button("aiGenerateLabel").textContent, texts.generate);
    off.button("aiGenerate").click();
    assert.equal(off.events.length, 1);
    assert.equal(off.events[0].command, "generateAiCommitMessage");
    off.window.close();

    const empty = openAi({ plan: [] });
    assert.ok(empty.button("aiGenerate").hidden);
    assert.ok(empty.button("commit").disabled);

    const on = openAi({ modelName: "Local Model" });
    assert.ok(!on.button("aiGenerate").hidden);
    assert.equal(on.node("aiStatus").hidden, true);
    assert.equal(
      on.button("aiGenerate").getAttribute("title"),
      texts.generateTitle
    );
    on.window.close();
  });

  test("空草稿生成：流式写入编辑器，用户输入后不再覆盖，结束后显示模型和提示", () => {
    const { window, text, button, node, events, aiChunk, aiDone, type } =
      openAi({
        plan: [{ root, paths: [plan[0].paths[0]] }],
        modelName: "Local Model"
      });
    button("aiGenerate").click();
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["generateAiCommitMessage"]
    );
    assert.equal(button("aiGenerate").disabled, true);
    assert.equal(button("aiGenerateLabel").textContent, texts.regenerate);
    assert.ok(!node("aiStatus").hidden);
    assert.equal(node("aiStatus").dataset.kind, "generating");
    assert.ok(!node("aiSpinner").hidden);
    assert.ok(!node("aiStop").hidden);
    assert.equal(
      node("aiStatusText").textContent,
      texts.generatingWith.replace("{0}", "Local Model")
    );
    assert.ok(button("commit").disabled);

    aiChunk("feat: add ");
    assert.equal(text.value, "feat: add ");
    aiChunk("feat: add widget");
    assert.equal(text.value, "feat: add widget");
    type("feat: add widget\n\nUser edit");
    aiChunk("feat: add widget and more");
    assert.equal(text.value, "feat: add widget\n\nUser edit");

    aiDone({
      status: "done",
      text: "feat: add widget and more",
      modelName: "Model B",
      truncated: true,
      skippedBinary: ["logo.png"]
    });
    // 用户已改动，生成结果不再覆盖编辑器
    assert.equal(text.value, "feat: add widget\n\nUser edit");
    assert.equal(button("aiGenerateLabel").textContent, texts.regenerate);
    assert.equal(
      node("aiStatusText").textContent,
      texts.aiGenerated + " · Model B"
    );
    const notice = node("aiNotice").textContent!;
    assert.ok(notice.includes(texts.truncated));
    assert.ok(notice.includes(texts.binarySkipped.replace("{0}", "logo.png")));
    assert.ok(node("aiSpinner").hidden);
    assert.ok(node("aiStop").hidden);
    assert.ok(node("aiRetry").hidden);
    assert.ok(node("aiSettings").hidden);
    window.close();
  });

  test("流式结束后最终文本写入空编辑器，光标保留在末尾；已有草稿时提供比较区", () => {
    const empty = openAi({ message: "" });
    empty.button("aiGenerate").click();
    empty.aiChunk("feat: one");
    empty.aiDone({ status: "done", text: "feat: one\nbody", modelName: "M" });
    assert.equal(empty.text.value, "feat: one\nbody");
    assert.equal(
      empty.node("aiStatusText").textContent,
      texts.aiGenerated + " · M"
    );
    assert.ok(empty.node("historyChoice").hidden);
    empty.window.close();

    const draft = openAi({ message: "手写草稿" });
    draft.button("aiGenerate").click();
    assert.ok(draft.node("historyChoice").hidden);
    draft.aiChunk("feat: AI");
    assert.equal(draft.text.value, "手写草稿");
    draft.aiDone({ status: "done", text: "feat: AI generated" });
    assert.ok(draft.button("commit").disabled);
    assert.equal(draft.text.value, "手写草稿");
    assert.ok(!draft.node("historyChoice").hidden);
    assert.equal(draft.node("candidateLabel").textContent, texts.aiCandidate);
    assert.equal(draft.node("candidate").textContent, "feat: AI generated");
    assert.equal(draft.node("question").textContent, texts.replaceQuestion);
    assert.equal(draft.button("replaceDraft").textContent, texts.replaceAi);
    assert.equal(draft.document.activeElement, draft.button("replaceDraft"));
    assert.ok(draft.button("commit").disabled);
    assert.equal(draft.node("aiStatusText").textContent, texts.aiGenerated);

    draft.window.close();
  });

  test("已有草稿：保留草稿清除 AI 状态，替换后可恢复原草稿，Escape 关闭比较区", () => {
    const { window, text, button, node, aiChunk, aiDone, document } = openAi({
      message: "手写草稿",
      modelName: "Local Model"
    });
    button("aiGenerate").click();
    aiChunk("ignore");
    aiDone({
      status: "done",
      text: "feat: AI generated",
      modelName: "Local Model"
    });
    assert.ok(!node("historyChoice").hidden);
    button("keepDraft").click();
    assert.ok(node("historyChoice").hidden);
    assert.ok(node("aiStatus").hidden);
    assert.equal(text.value, "手写草稿");
    assert.equal(document.activeElement, text);

    button("aiGenerate").click();
    aiChunk("ignore");
    aiDone({
      status: "done",
      text: "feat: AI generated",
      modelName: "Local Model"
    });
    button("replaceDraft").click();
    assert.equal(text.value, "feat: AI generated");
    assert.ok(node("historyChoice").hidden);
    assert.ok(!button("restoreDraft").hidden);
    assert.equal(
      node("aiStatusText").textContent,
      texts.aiGenerated + " · Local Model"
    );
    button("restoreDraft").click();
    assert.equal(text.value, "手写草稿");
    assert.ok(button("restoreDraft").hidden);

    button("aiGenerate").click();
    aiDone({ status: "done", text: "feat: AI generated" });
    const keep = button("keepDraft");
    keep.focus();
    const escape = new window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true
    });
    keep.dispatchEvent(escape);
    assert.ok(escape.defaultPrevented);
    assert.ok(node("historyChoice").hidden);
    assert.equal(text.value, "手写草稿");
    window.close();
  });

  test("停止、重试与 Escape：生成中可停止或重试，配置错误打开 AI 模型设置", () => {
    const { window, button, node, events, aiDone, aiState, text } = openAi({
      message: "draft",
      modelName: "Local Model"
    });
    button("aiGenerate").click();
    button("aiStop").click();
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["generateAiCommitMessage", "stopAiCommitMessage"]
    );
    assert.strictEqual(events[1].requestId, events[0].requestId);
    aiDone({ status: "stopped" });
    assert.equal(node("aiStatusText").textContent, texts.stopped);
    assert.ok(!node("aiRetry").hidden);
    assert.ok(node("aiSettings").hidden);
    assert.equal(text.value, "draft");

    button("aiRetry").click();
    assert.equal(events.at(-1)!.command, "generateAiCommitMessage");
    button("aiStop").click();
    aiDone({ status: "stopped" });

    button("aiGenerate").click();
    const escape = new window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true
    });
    text.dispatchEvent(escape);
    assert.ok(escape.defaultPrevented);
    assert.equal(events.at(-1)!.command, "stopAiCommitMessage");
    assert.strictEqual(events.at(-1)!.requestId, events.at(-2)!.requestId);
    aiDone({ status: "stopped" });

    button("aiRetry").click();
    aiDone({
      status: "error",
      configError: true,
      error: texts.modelSettingsHint
    });
    assert.equal(node("aiStatusText").textContent, texts.modelSettingsHint);
    assert.ok(!node("aiSettings").hidden);
    assert.ok(node("aiRetry").hidden);
    button("aiSettings").click();
    assert.equal(events.at(-1)!.command, "openAiSettings");

    // 配置变更后禁用 AI：生成中回 idle 并隐藏按钮，迟到的结果被忽略
    button("aiRetry").click();
    aiState(false);
    assert.ok(button("aiGenerate").hidden);
    aiDone({ status: "done", text: "late" });
    assert.equal(text.value, "draft");
    assert.ok(node("aiStatusText").hidden);
    window.close();
  });

  test("关闭后立即重启，旧分片、结果和配置都不能影响新一轮", () => {
    const { window, button, text, node, events, aiChunk, aiDone, aiState } =
      openAi({ modelName: "旧模型" });
    button("aiGenerate").click();
    const first = events.at(-1)!.requestId;
    assert.ok(Number.isSafeInteger(first));
    aiState(false, undefined, 2);
    aiState(true, "旧模型", 1);
    assert.ok(button("aiGenerate").hidden && node("aiStatus").hidden);
    assert.ok(!button("commit").disabled);
    aiState(true, "新模型", 3);
    button("aiGenerate").click();
    const second = events.at(-1)!.requestId;
    assert.ok(Number.isSafeInteger(second));
    assert.notStrictEqual(first, second);

    aiChunk("旧分片", first);
    assert.equal(text.value, "");
    aiChunk("新分片", second);
    aiState(false, undefined, 2);
    aiDone({ status: "done", text: "旧结果", modelName: "旧模型" }, first);
    aiDone({ status: "stopped" }, first);
    aiDone({ status: "error", error: "旧错误" }, first);
    assert.equal(text.value, "新分片");
    assert.equal(node("aiStatus").dataset.kind, "generating");
    assert.equal(
      node("aiStatusText").textContent,
      texts.generatingWith.replace("{0}", "新模型")
    );
    assert.ok(button("commit").disabled && node("historyChoice").hidden);
    aiDone({ status: "done", text: "新结果" }, second);
    assert.equal(text.value, "新结果");
    assert.ok(!button("commit").disabled);
    window.close();
  });

  test("关闭保留已写入的分片，重新生成也尊重用户清空草稿的操作", () => {
    const { window, button, text, node, aiChunk, aiDone, aiState, type } =
      openAi({});
    button("aiGenerate").click();
    aiChunk("已写入的部分");
    aiState(false);
    aiChunk("迟到分片");
    assert.equal(text.value, "已写入的部分");
    aiState(true);
    button("aiGenerate").click();
    aiChunk("新分片");
    assert.equal(text.value, "已写入的部分");
    type("");
    aiDone({ status: "done", text: "新结果" });
    assert.equal(text.value, "");
    assert.ok(!node("historyChoice").hidden);
    assert.equal(node("candidate").textContent, "新结果");
    button("keepDraft").click();
    assert.equal(text.value, "");
    window.close();
  });

  test("没有进行中生成时的迟到 aiDone 被忽略；改过后重生成改为比较区", () => {
    const { window, text, button, node, aiDone, type } = openAi({
      message: ""
    });
    // 没有进行中的生成，迟到的结果不影响状态
    aiDone({ status: "done", text: "late" });
    assert.equal(text.value, "");
    assert.ok(node("aiStatus").hidden);

    button("aiGenerate").click();
    aiDone({ status: "done", text: "feat: first", modelName: "M" });
    assert.equal(text.value, "feat: first");
    assert.ok(node("historyChoice").hidden);

    // 原样保留 AI 文本改标题后重生成：新结果放到比较区而不是覆盖
    type("feat: first\n\nedited by user");
    button("aiGenerate").click();
    aiDone({ status: "done", text: "feat: second", modelName: "M" });
    assert.equal(text.value, "feat: first\n\nedited by user");
    assert.ok(!node("historyChoice").hidden);
    assert.equal(node("candidate").textContent, "feat: second");
    window.close();
  });

  test("空结果按错误展示；普通错误可重试且不提交", () => {
    const { window, button, node, aiDone, commands, text } = openAi({
      message: ""
    });
    button("aiGenerate").click();
    aiDone({ status: "done", text: "   " });
    assert.equal(node("aiStatusText").textContent, texts.noText);
    assert.equal(node("aiStatus").dataset.kind, "error");
    assert.ok(!button("aiGenerate").disabled);
    assert.equal(text.value, "");
    button("aiGenerate").click();
    aiDone({ status: "error", error: "boom" });
    assert.equal(node("aiStatusText").textContent, "boom");
    assert.ok(!node("aiRetry").hidden);
    assert.ok(node("aiSettings").hidden);
    assert.ok(!button("commit").disabled);
    node("aiRetry").click();
    assert.deepStrictEqual(commands(), [
      "generateAiCommitMessage",
      "generateAiCommitMessage",
      "generateAiCommitMessage"
    ]);
    assert.ok(!commands().includes("commit"));
    window.close();
  });

  test("普通错误缺省显示请求失败文案；截断与二进制提示只在完成时出现", () => {
    const { window, node, button, aiDone } = openAi({
      message: "",
      modelName: "Local Model"
    });
    button("aiGenerate").click();
    aiDone({ status: "error" });
    assert.equal(node("aiStatusText").textContent, texts.requestFailed);
    button("aiGenerate").click();
    aiDone({
      status: "done",
      text: "feat: long diff",
      truncated: true,
      skippedBinary: []
    });
    assert.equal(node("aiNotice").textContent, texts.truncated);
    button("aiGenerate").click();
    aiDone({
      status: "done",
      text: "feat: two binaries",
      skippedBinary: ["a.png", "b.png"]
    });
    assert.equal(
      node("aiNotice").textContent,
      texts.binarySkipped.replace("{0}", "a.png, b.png")
    );
    window.close();
  });
});
