import * as assert from "assert";
import * as path from "path";
import { JSDOM } from "jsdom";
import { l10n } from "vscode";
import { renderCommitMessageHtml } from "../commitMessageHtml";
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
