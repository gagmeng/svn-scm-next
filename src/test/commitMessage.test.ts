import * as assert from "assert";
import * as path from "path";
import { JSDOM } from "jsdom";
import { renderCommitMessageHtml } from "../commitMessageHtml";

suite("提交窗口", () => {
  const original = "修复记录\n</script><script>bad()</script>";
  const root = path.resolve("repo-A");
  const groups = [root, path.resolve("repo-B")].map(folder => ({
    root: folder,
    paths: [path.join(folder, "src", "a&b.ts"), path.join(folder, "<x>.txt")]
  }));
  function open() {
    const events: Array<{ command: string; message?: string }> = [];
    const html = renderCommitMessageHtml({
      styleUri: "vscode-resource:/commit-message.css",
      cspSource: "vscode-resource:",
      nonce: "abc",
      message: original,
      groups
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
    return { html, window, document, text, events };
  }
  test("保留原文、分组和特殊字符，不将文件名或说明当作 HTML", () => {
    const { html, window, document, text } = open();
    assert.equal(text.value, original);
    assert.equal(document.querySelectorAll("script").length, 1);
    assert.match(html, /script-src 'nonce-abc'/);
    assert.equal(document.querySelectorAll("details").length, 2);
    assert.equal(document.querySelectorAll("li").length, 4);
    assert.ok(document.body.textContent?.includes("<x>.txt"));
    assert.equal(document.querySelector("x"), null);
    assert.equal(document.activeElement, text);
    window.close();
  });
  for (const modifier of ["ctrlKey", "metaKey"]) {
    test(`${modifier} + Enter 仅提交一次，输入法组词时不提交`, () => {
      const { window, text, events, document } = open();
      const enter = (isComposing: boolean) =>
        text.dispatchEvent(
          new window.KeyboardEvent("keydown", {
            key: "Enter",
            [modifier]: true,
            isComposing,
            cancelable: true
          })
        );
      enter(true);
      assert.equal(events.length, 0);
      enter(false);
      enter(false);
      document.getElementById("commit")!.click();
      assert.equal(events.length, 1);
      assert.equal(events[0].command, "commit");
      assert.equal(events[0].message, original);
      window.close();
    });
  }
  test("历史说明回填与取消都不会提交", () => {
    const { window, text, events, document } = open();
    document.getElementById("pickCommitMessage")!.click();
    window.dispatchEvent(
      new window.MessageEvent("message", {
        data: { command: "setMessage", message: "previous" }
      })
    );
    assert.equal(text.value, "previous");
    document.getElementById("cancel")!.click();
    assert.deepStrictEqual(
      events.map(e => e.command),
      ["pickCommitMessage", "cancel"]
    );
    window.close();
  });
});
