import { readFileSync } from "fs";
import * as path from "path";
import * as assert from "assert";
import {
  getLogTableStrings,
  renderLogTableHtml
} from "../historyView/logTableHtml";
import {
  logTableScript,
  logTableScriptPath
} from "../historyView/logTableScript";

/**
 * The table view splits into three parts: a pure HTML renderer (here), a
 * message protocol (the panel), and the webview script (needs a live DOM).
 *
 * The renderer is the part that can silently become unsafe — commit messages
 * are repository content — so it is tested directly: anything interpolated
 * from data must be escaped, and the document must be buildable repeatedly
 * from a single state message because the panel rebuilds it on reload.
 */
suite("Log table view", () => {
  const strings = getLogTableStrings();

  function render(): string {
    return renderLogTableHtml({
      nonce: "nonce123",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "vscode-resource:",
      strings
    });
  }

  test("renders a complete document with the nonce on style and script", () => {
    const html = render();

    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.ok(html.trim().endsWith("</html>"));

    const scriptTags = html.match(/<script[^>]*>/g) ?? [];
    assert.equal(scriptTags.length, 1);
    assert.ok(scriptTags[0]?.includes('nonce="nonce123"'));
    assert.ok(
      html.includes(
        '<link rel="stylesheet" href="vscode-resource:/log-table.css">'
      )
    );
    assert.ok(!html.includes("<style"));
    assert.ok(!html.includes("unsafe-inline"));
    assert.match(
      html,
      /Content-Security-Policy[^>]*script-src 'nonce-nonce123'/
    );
  });

  test("declares the four columns in Revision, Message, Date, Author order", () => {
    const html = render();

    for (const column of [
      strings.revision,
      strings.author,
      strings.date,
      strings.message
    ]) {
      assert.ok(
        html.includes(`>${column}<`) || html.includes(`>${column}`),
        `missing column header: ${column}`
      );
    }

    // Order matters: the message sits beside the revision, so a log entry is
    // readable without scanning past three metadata columns first. Read the
    // order from the header row itself: the style block also mentions
    // `data-sort` in its selectors, so searching the whole document would
    // report the CSS's order instead.
    const thead = /<thead>[\s\S]*?<\/thead>/.exec(html)?.[0];
    assert.ok(thead, "no thead in the document");
    const order = Array.from(
      thead.matchAll(/data-sort="([^"]+)"/g),
      match => match[1]
    );
    assert.deepStrictEqual(order, ["revision", "message", "date", "author"]);

    // The lower pane: the changed files of the selected commit.
    assert.ok(html.includes(`id="filesBody"`));
  });

  test("sizes columns from their content, capped per column", () => {
    const css = readFileSync(
      path.resolve(__dirname, "../../css/log-table.css"),
      "utf8"
    );
    assert.ok(css.includes("table-layout:auto"));
    const block = (selector: string) =>
      css.split(selector + "{")[1]?.split("}")[0] ?? "";
    assert.ok(block(".clamp-message").includes("text-overflow:ellipsis"));
    assert.ok(!block(".clamp-message").includes("max-width"));
    assert.ok(block(".clamp-author").includes("max-width:24ch"));
    assert.ok(block("tbody td.cell-date").includes("white-space:nowrap"));
    assert.ok(block("tbody td.cell-author").includes("width:1%"));
    assert.ok(css.includes("grid-template-areas"));
  });

  test("escapes the strings it interpolates into markup", () => {
    const hostile = {
      ...strings,
      title: '"><img src=x onerror="alert(1)">',
      message: "</style><script>alert(1)</script>"
    };

    const html = renderLogTableHtml({
      nonce: "n",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "csp:",
      strings: hostile
    });

    assert.ok(!html.includes(`<img src=x`), "title was not escaped");
    assert.ok(
      !html.includes(`<script>alert(1)</script>`),
      "message not escaped"
    );
    assert.ok(html.includes("&lt;img"));
  });

  test("escapes the state JSON so a commit message cannot close the script", () => {
    const hostile = {
      ...strings,
      blankMessage: "</script><script>alert(1)</script>"
    };

    const html = renderLogTableHtml({
      nonce: "n",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "csp:",
      strings: hostile
    });

    // Exactly the one real closing tag at the end of the inline script.
    assert.equal((html.match(/<\/script>/g) ?? []).length, 1);
  });

  test("is deterministic, so a reload rebuilds the same document", () => {
    assert.equal(render(), render());
  });

  test("loads no external resources", () => {
    const html = render();

    // No remote stylesheet, script, or font: the panel is offline-capable and
    // the CSP forbids it anyway.
    assert.ok(!/src="https?:/i.test(html));
    assert.ok(!/href="https?:/i.test(html));
    assert.ok(!/url\(\s*['"]?https?:/i.test(html));
  });
});

/**
 * The webview script, exercised in a real DOM.
 *
 * A renderer test proves the document is well formed; it says nothing about
 * whether the table actually draws rows, sorts them, or lists a commit's
 * files. That logic is the inline script, which the panel hands to a webview
 * and never sees again — so it is run here against `jsdom`, with the same
 * `acquireVsCodeApi` postMessage channel a webview gives it.
 */
suite("Log table view script", () => {
  const strings = getLogTableStrings();
  // `jsdom` has no types shipped for the bits used here; require it lazily so
  // the security tests above do not depend on a DOM implementation.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { JSDOM } = require("jsdom") as {
    JSDOM: new (
      html: string,
      options: Record<string, unknown>
    ) => { window: any };
  };

  /**
   * Deliver a state message and wait for the page to have acted on it.
   *
   * `window.postMessage` is a *task*, not a synchronous call: the listener
   * runs on a later turn, so every assertion right after posting would read
   * a DOM that has not been redrawn yet.
   */
  async function postState(window: any, state: unknown) {
    window.postMessage({ command: "state", state }, "*");
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  function openDom(prepare: (window: any) => void = () => undefined): {
    window: any;
    posted: any[];
  } {
    const html = renderLogTableHtml({
      nonce: "test-nonce",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "vscode-webview-resource:",
      strings: getLogTableStrings()
    });

    const posted: any[] = [];
    const dom = new JSDOM(html, {
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window: any) {
        window.acquireVsCodeApi = () => ({
          postMessage(message: unknown) {
            posted.push(message);
          }
        });
        prepare(window);
      }
    });

    return { window: dom.window, posted };
  }

  function state(overrides: Record<string, unknown> = {}) {
    return {
      sources: [{ key: "svn://host/repo/trunk", userAdded: false, loaded: 3 }],
      activeKey: "svn://host/repo/trunk",
      entries: [
        {
          revision: "12",
          author: "alice",
          // 中午 UTC：任何常见时区下本地日历日都不变，日期过滤的断言才稳定。
          date: "2026-12-10T12:00:00Z",
          message: "Fix the widget\nsecond line"
        },
        {
          revision: "11",
          author: "bob",
          date: "2026-11-02T12:00:00Z",
          message: "Add the widget"
        },
        {
          revision: "9",
          author: "carol",
          date: "2026-10-01T12:00:00Z",
          message: ""
        }
      ],
      paths: {
        "12": [{ path: "/trunk/src/widget.ts", action: "M" }],
        "11": [
          { path: "/trunk/src/widget.ts", action: "A" },
          { path: "/trunk/src/index.ts", action: "M" }
        ],
        "9": [{ path: "/trunk/old/cache.ts", action: "D" }]
      },
      baseRevision: 10,
      isComplete: true,
      loading: false,
      error: undefined,
      ...overrides
    };
  }

  function rows(window: any): any[] {
    return Array.from(
      window.document.querySelectorAll("#commitsBody tr[data-revision]")
    );
  }

  function revisions(window: any): string[] {
    return rows(window).map((r: any) => r.dataset.revision);
  }

  test("the page script is one file, with its strings substituted exactly once", () => {
    // 脚本原先内联在 HTML 模板字符串里，约 1000 行 UI 代码只能当字符串读。
    // 现在它是一份真正的 media/log-table.js。拆出后有三个风险要守住：
    // 文件没随扩展打包（页面空白）、占位符漏替换（页面会拿不到任何文案），
    // 以及渲染结果里出现两份脚本（旧模板没删干净）。
    assert.ok(
      path.basename(logTableScriptPath()) === "log-table.js",
      "the script must come from media/log-table.js"
    );

    const script = logTableScript(JSON.stringify({ title: "T" }));

    assert.ok(
      !script.includes("__SVN_LOG_TABLE_STRINGS__"),
      "the placeholder must be gone"
    );
    assert.ok(
      script.includes('const S = {"title":"T"};'),
      "the strings must land in the page verbatim"
    );

    const other = logTableScript(JSON.stringify({ title: "另一面板" }));
    assert.ok(other.includes('const S = {"title":"另一面板"};'));
    assert.ok(!other.includes('const S = {"title":"T"};'));
    const html = renderLogTableHtml({
      nonce: "nonce123",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "vscode-resource:",
      strings
    });
    assert.equal(
      html.split("<script").length - 1,
      1,
      "the document must carry exactly one script"
    );
    assert.ok(
      !html.includes("__SVN_LOG_TABLE_STRINGS__"),
      "and no unresolved placeholder"
    );
    assert.ok(
      html.includes("const S = {"),
      "the strings reach the page through the renderer"
    );
  });

  test("posts ready immediately and draws nothing until state arrives", () => {
    const { window, posted } = openDom();

    assert.ok(
      posted.some(m => m.command === "ready"),
      "the page must announce itself so the panel posts state"
    );
    assert.equal(rows(window).length, 0);
  });

  test("renders revision, message, date and author, newest first", async () => {
    const { window } = openDom();
    await postState(window, state());

    const headers = Array.from(
      window.document.querySelectorAll("thead th")
    ).map((th: any) => th.textContent.replace(/[▲▼]/g, "").trim());
    assert.deepStrictEqual(headers, ["Revision", "Message", "Date", "Author"]);

    assert.deepStrictEqual(revisions(window), ["12", "11", "9"]);

    const cells = Array.from(rows(window)[0].children) as any[];
    assert.equal(cells[0].textContent, "r12");
    assert.equal(cells[1].textContent, "Fix the widget");
    const doc = window.document;
    assert.ok(doc.getElementById("details").hidden);
    doc.getElementById("messageButton").click();
    assert.ok(!doc.getElementById("details").hidden);
    assert.equal(
      doc.getElementById("messageText").textContent,
      state().entries[0].message
    );
    assert.match(
      doc.getElementById("metadata").textContent,
      /r12.*alice.*2026/
    );
    assert.match(cells[2].textContent, /2026/);
    assert.equal(cells[3].textContent, "alice");

    assert.equal(rows(window)[2].children[1].textContent, "<blank>");
  });

  test("places the BASE marker just above the first entry at or below it", async () => {
    const { window } = openDom();
    await postState(window, state());

    const body = Array.from(
      window.document.querySelectorAll("#commitsBody tr")
    ) as any[];
    const marker = body.findIndex(r => r.className === "base-marker");
    const firstBelow = body.findIndex((r: any) => r.dataset.revision === "9");

    assert.ok(marker > 0, "the marker should be drawn");
    assert.equal(marker, firstBelow - 1);
    assert.ok(body[marker].textContent.includes("r10"));
  });

  test("紧凑布局只合并实际存在的 BASE，保留比较标记、分页和宽表分界", async () => {
    let resize: () => void;
    const mq = {
      matches: true,
      addEventListener: (_: string, fn: () => void) => {
        resize = fn;
      }
    };
    const { window } = openDom(w => {
      w.matchMedia = () => mq;
    });
    const doc = window.document;
    const entries = state().entries;
    const page = (count: number) =>
      state({ entries: entries.slice(0, count), baseRevision: 11 });
    await postState(window, page(1));
    assert.ok(doc.querySelector(".base-marker").textContent.includes("r11"));
    await postState(window, page(3));
    const check = () => {
      assert.equal(doc.querySelectorAll(".base-label").length, 1);
      assert.equal(
        doc.querySelector(".base-label").closest("tr").dataset.revision,
        "11"
      );
      assert.equal(
        doc.querySelector(".base-label").textContent,
        strings.baseMarker
      );
      assert.equal(
        doc.querySelector(".base-label").title,
        strings.baseMarkerHint
      );
      assert.ok(!doc.querySelector(".base-marker"));
    };
    check();
    rows(window)[1].click();
    doc.getElementById("compare").click();
    assert.ok(doc.querySelector(".compare-from .base-label"));
    doc.getElementById("compareBarClear").click();
    check();
    mq.matches = false;
    resize!();
    assert.ok(!doc.querySelector(".base-label"));
    assert.equal(
      doc.querySelector(".base-marker").nextElementSibling.dataset.revision,
      "11"
    );
    mq.matches = true;
    resize!();
    check();
    await postState(
      window,
      state({ entries: [entries[0], entries[2]], baseRevision: 11 })
    );
    assert.ok(!doc.querySelector(".base-label"));
    assert.ok(doc.querySelector(".base-marker").textContent.includes("r11"));
    window.close();
  });

  test("只在正文独有命中时显示单行片段，保留完整说明和筛选语义", async () => {
    const { window } = openDom();
    const doc = window.document;
    const data = state();
    data.entries[0].message =
      "Fix the widget\r\n" +
      "İ".repeat(30) +
      "说明".repeat(60) +
      "Second <img>\nMore";
    await postState(window, data);
    const filter = (text: string) => {
      const input = doc.getElementById("filter");
      input.value = text;
      input.dispatchEvent(new window.Event("input"));
      return rows(window)[0].querySelector(".clamp-message");
    };
    assert.equal(
      filter("author:alice widget 12").textContent,
      "Fix the widget"
    );
    const match = filter("path:widget alice SECOND 12");
    assert.deepStrictEqual(revisions(window), ["12"]);
    assert.match(match.textContent, /^…[^\r\n]{0,20}Second <img>/);
    assert.ok(!match.querySelector("img"));
    assert.equal(match.title, data.entries[0].message);
    assert.equal(doc.getElementById("messageText").textContent, match.title);
    // 模拟宿主发送的新快照，避免在 jsdom 中连上次接收的对象一起改掉。
    const updated = state();
    updated.entries[0].message = "Fix the widget\nSecond updated";
    await postState(window, updated);
    assert.match(rows(window)[0].textContent, /Second updated/);
    assert.equal(filter("").textContent, "Fix the widget");
    window.close();
  });

  test("刷新已完成的缓存页时显示加载状态，保留行和原分页行为", async () => {
    const { window } = openDom();
    const doc = window.document;
    await postState(window, state());
    const first = rows(window)[0];
    const hint = doc.getElementById("loadMoreHint");
    const footer = doc.getElementById("footer");
    await postState(window, state({ loading: true }));
    assert.equal(
      doc.getElementById("commitsTable").getAttribute("aria-busy"),
      "true"
    );
    assert.equal(hint.textContent, strings.loading);
    assert.ok(!footer.classList.contains("finished"));
    assert.ok(doc.getElementById("loadSentinel").hidden);
    assert.strictEqual(rows(window)[0], first);
    await postState(window, state({ error: "未连接" }));
    assert.equal(hint.textContent, "未连接");
    assert.ok(!doc.getElementById("retry").hidden);
    await postState(window, state());
    assert.equal(hint.textContent, strings.allLoaded);
    assert.ok(footer.classList.contains("finished"));
    window.close();
  });

  test("selecting a commit lists its changed files", async () => {
    const { window } = openDom();
    await postState(window, state());

    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );

    const files = Array.from(
      window.document.querySelectorAll("#filesBody .file-row")
    ) as any[];
    assert.equal(files.length, 1);
    assert.ok(
      window.document.getElementById("filesHeader").textContent.includes("r12")
    );
    assert.ok(files[0].textContent.includes("widget.ts"));
    assert.equal(files[0].querySelector(".action").textContent, "M");
  });

  test("路径词可以分布在不同行；定位只改变选中项，切换修订或来源清除旧命中", async () => {
    const { window, posted } = openDom();
    const doc = window.document;
    const filter = (value: string) => {
      const input = doc.getElementById("filter");
      input.value = value;
      input.dispatchEvent(new window.Event("input"));
    };
    const paths = ["/İ/src/WidGet.ts", "/doc/note", "/test/<img>.ts"];
    await postState(
      window,
      state({
        paths: {
          ...state().paths,
          "12": paths.map(path => ({ path, action: "M" }))
        }
      })
    );
    const files = doc.getElementById("filesBody");
    const jump = doc.getElementById("jumpMatch");
    const before = posted.length;
    filter("path:/src/wid path:widget path:<img>");
    assert.deepStrictEqual(revisions(window), ["12"]);
    assert.deepStrictEqual(
      Array.from(files.children, (row: any) => row.dataset.path),
      paths
    );
    assert.equal(files.querySelectorAll(".path-match").length, 2);
    assert.equal(files.querySelector(".dir mark").textContent, "src");
    assert.equal(files.querySelector(".name mark").textContent, "WidGet");
    assert.equal(files.querySelectorAll("mark").length, 3);
    assert.ok(!files.querySelector("img"));
    assert.equal(jump.hidden, false);
    assert.ok(jump.textContent.includes("2"));
    for (const index of [0, 2, 0]) {
      jump.click();
      assert.equal(doc.activeElement, files);
      assert.equal(
        files.getAttribute("aria-activedescendant"),
        `path-${index}`
      );
      assert.equal(files.querySelector(".selected").title, paths[index]);
    }
    assert.equal(posted.length, before);
    filter("path:src");
    rows(window)[1].click();
    assert.equal(files.querySelectorAll(".path-match").length, 2);
    filter("widget");
    assert.ok(jump.hidden && !files.querySelector("mark"));
    filter("path:src");
    doc.getElementById("source").dispatchEvent(new window.Event("change"));
    assert.ok(jump.hidden && !files.querySelector(".path-match"));
    await postState(window, state({ activeKey: "other", paths: {} }));
    assert.ok(jump.hidden && !doc.getElementById("coverage"));
    window.close();
  });

  test("进入多文件列表时定位首个命中，手动选择、返回和异步统计不被覆盖", async () => {
    const { window, posted } = openDom(w => {
      w.matchMedia = () => ({ matches: true, addEventListener() {} });
    });
    const doc = window.document;
    const key = (key: string) =>
      doc.activeElement.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true })
      );
    const paths = Array.from({ length: 100 }, (_, i) => ({
      path: `/trunk/${i >= 87 ? "match" : "other"}/${i}.ts`,
      action: "M"
    }));
    const data = state({ paths: { "12": paths } });
    await postState(window, data);
    const filter = doc.getElementById("filter");
    filter.value = "path:match";
    filter.dispatchEvent(new window.Event("input"));
    const files = doc.getElementById("filesBody");
    const selected = () => files.getAttribute("aria-activedescendant");
    const scrolled: string[] = [];
    window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      if (this.classList.contains("file-row")) scrolled.push(this.id);
    };
    rows(window)[0].click();
    assert.equal(selected(), null);
    key("Enter");
    assert.equal(doc.activeElement, files);
    assert.equal(selected(), "path-87");
    assert.deepStrictEqual(scrolled, ["path-87"]);
    key("ArrowUp");
    assert.equal(selected(), "path-86");
    key("Escape");
    await postState(window, { ...data, stats: { "12": {} } });
    assert.equal(doc.activeElement, doc.getElementById("commitsTable"));
    key("Enter");
    assert.equal(selected(), "path-86");
    key("Escape");
    const row = rows(window)[0];
    row.click();
    row.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
    assert.equal(doc.activeElement, files);
    assert.equal(selected(), "path-86");
    assert.deepStrictEqual(scrolled, ["path-87", "path-86"]);
    assert.ok(!posted.some(m => m.command === "runCommand"));
    window.close();
  });

  test("定位长路径时只在目录字段内显示被裁剪的命中，切走后恢复", async () => {
    const { window } = openDom();
    const doc = window.document;
    await postState(window, state());
    const filter = doc.getElementById("filter");
    filter.value = "path:src";
    filter.dispatchEvent(new window.Event("input"));
    rows(window)[1].click();
    const dir = doc.querySelector(".path-match .dir");
    Object.defineProperties(dir, {
      clientWidth: { value: 100 },
      scrollWidth: { value: 400 }
    });
    dir.getBoundingClientRect = () => new window.DOMRect(200, 0, 100, 22);
    dir.querySelector("mark").getBoundingClientRect = () =>
      new window.DOMRect(390, 0, 20, 22);
    const next = doc.getElementById("jumpMatch");
    next.click();
    assert.equal(dir.scrollLeft, 150);
    assert.equal(dir.textContent, "/trunk/src");
    next.click();
    assert.equal(dir.scrollLeft, 0);
    window.close();
  });

  test("切源等待期间输入筛选词或收到旧统计不会恢复旧路径", async () => {
    const { window, posted } = openDom();
    const doc = window.document;
    const sources = [{ key: "A" }, { key: "B" }];
    const a = state({ sources, activeKey: "A" });
    await postState(window, a);
    const source = doc.getElementById("source");
    source.value = "B";
    source.dispatchEvent(new window.Event("change"));
    const filter = doc.getElementById("filter");
    filter.value = "path:src";
    filter.dispatchEvent(new window.Event("input"));
    assert.equal(rows(window).length, 0);
    await postState(window, a);
    assert.equal(source.value, "B");
    assert.ok(!doc.querySelector(".file-row, #coverage"));
    assert.equal(posted.at(-1).command, "selectSource");
    await postState(window, state({ sources, activeKey: "B" }));
    assert.equal(filter.value, "path:src");
    assert.equal(doc.querySelectorAll(".path-match").length, 1);
    assert.equal(posted.at(-1).key, "B");
    assert.equal(posted.at(-1).command, "selectRevision");
    window.close();
  });

  test("the page reports the selected revision so the host can count its lines", async () => {
    const { window, posted } = openDom();
    await postState(window, state());

    const selection = posted.filter(m => m.command === "selectRevision").at(-1);
    assert.ok(selection, "selecting a row must post selectRevision");
    assert.equal(selection.revision, "12");
    assert.equal(selection.key, "svn://host/repo/trunk");

    // A redraw of the same selection does not repeat the message.
    const before = posted.filter(m => m.command === "selectRevision").length;
    await postState(window, state());
    assert.equal(
      posted.filter(m => m.command === "selectRevision").length,
      before
    );
  });

  test("renders per-file line counts and the commit total once available", async () => {
    const { window } = openDom();
    await postState(
      window,
      state({
        stats: {
          "12": {
            "trunk/src/widget.ts": { added: 12, deleted: 3, modified: 5 }
          }
        }
      })
    );

    const file = window.document.querySelector("#filesBody .file-row") as any;
    const stats = file.querySelector(".stats");
    assert.ok(stats, "the file row carries a stats column");
    assert.equal(stats.querySelector(".stat-add").textContent, "+12");
    assert.equal(stats.querySelector(".stat-del").textContent, "−3");
    assert.equal(stats.querySelector(".stat-mod").textContent, "~5");
    assert.ok(stats.title.includes(strings.statsAdded.replace("{0}", "12")));
    assert.ok(
      file
        .getAttribute("aria-label")
        .includes(strings.statsModified.replace("{0}", "5"))
    );

    const total = window.document.querySelector("#filesTotal .stats");
    assert.ok(total, "the header carries the selected commit's total");
    assert.equal(total.querySelector(".stat-add").textContent, "+12");
    assert.equal(total.querySelector(".stat-del").textContent, "−3");
    assert.equal(total.querySelector(".stat-mod").textContent, "~5");
  });

  test("统计中和没有统计时只在文件行保留占位符，表头给出说明", async () => {
    const { window } = openDom();
    await postState(window, state());

    let file = window.document.querySelector("#filesBody .file-row") as any;
    assert.ok(file.querySelector(".stats-pending"), "pending placeholder");
    assert.equal(file.querySelector(".stats-pending").textContent, "…");
    const total = window.document.getElementById("filesTotal");
    assert.equal(total.textContent, strings.statsPending);
    assert.equal(total.getAttribute("aria-label"), strings.statsPending);

    await postState(window, state({ stats: { "12": null } }));
    file = window.document.querySelector("#filesBody .file-row") as any;
    const stats = file.querySelector(".stats");
    assert.ok(stats.classList.contains("stats-empty"));
    assert.equal(stats.textContent, "—");
    assert.equal(stats.title, strings.statsUnavailable);
    assert.equal(total.textContent, strings.statsUnavailable);
    assert.equal(total.title, strings.statsUnavailable);
    assert.equal(total.getAttribute("aria-label"), total.title);
    window.close();
  });

  test("统计范围只计算当前修订清单，含零行统计，切换后不残留旧口径", async () => {
    const { window } = openDom();
    const doc = window.document;
    const zero = { added: 0, deleted: 0, modified: 0 };
    const stats = {
      "trunk/src/widget.ts": zero,
      "other/hidden": { ...zero, added: 99 }
    };
    await postState(window, state({ stats: { "11": stats, "12": {} } }));
    const total = doc.getElementById("filesTotal");
    assert.equal(total.textContent, strings.statsUnavailable);
    rows(window)[1].click();
    const partial = (template: string) =>
      template.replace("{0}", "1").replace("{1}", "2");
    assert.equal(
      doc.getElementById("coverage").textContent,
      partial(strings.statsCoverage)
    );
    assert.equal(total.querySelector(".stat-add").textContent, "+0");
    assert.ok(total.title.startsWith(partial(strings.statsScope)));
    assert.ok(total.title.includes(strings.statsAdded.replace("{0}", "0")));
    assert.equal(total.getAttribute("aria-label"), total.title);
    await postState(
      window,
      state({
        stats: {
          "11": { ...stats, "trunk/src/index.ts": { ...zero, added: 7 } }
        }
      })
    );
    assert.ok(!doc.getElementById("coverage"));
    assert.equal(total.querySelector(".stat-add").textContent, "+7");
    assert.ok(total.title.startsWith(strings.statsAdded.replace("{0}", "7")));
    assert.equal(total.getAttribute("aria-label"), total.title);
    await postState(window, state({ paths: {} }));
    assert.equal(total.textContent, "");
    assert.ok(!total.hasAttribute("aria-label") && !total.title);
    window.close();
  });

  test("a click keeps the row nodes, so a double click can still fire", async () => {
    // A browser fires "dblclick" only when both clicks land on the same
    // element. Rebuilding the list on the first click replaced the node under
    // the pointer, so a double click on a file row never fired in a real
    // window — while its context menu, which needs no such pairing, worked.
    // `jsdom` does not synthesise "dblclick" from two clicks at all, so the
    // invariant asserted here is that the nodes survive a selection.
    const { window } = openDom();
    await postState(window, state());

    const commitRow = rows(window)[0];
    commitRow.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(rows(window)[0], commitRow, "the commit rows were rebuilt");
    assert.ok(commitRow.classList.contains("selected"));

    const file = window.document.querySelector("#filesBody .file-row");
    file.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(
      window.document.querySelector("#filesBody .file-row"),
      file,
      "the file rows were rebuilt"
    );
    assert.ok(file.classList.contains("selected"));

    // Clicking another commit still moves both highlights.
    rows(window)[1].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    assert.ok(!commitRow.classList.contains("selected"));
    assert.ok(rows(window)[1].classList.contains("selected"));
  });

  test("the filter narrows by revision, author and message", async () => {
    const { window } = openDom();
    await postState(window, state());

    const filter = window.document.getElementById("filter");

    filter.value = "bob";
    filter.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.deepStrictEqual(revisions(window), ["11"]);

    filter.value = "old/cache";
    filter.dispatchEvent(new window.Event("input", { bubbles: true }));
    // Paths are not part of the filter; the message/author/revision are.
    assert.deepStrictEqual(revisions(window), []);

    filter.value = "12";
    filter.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.deepStrictEqual(revisions(window), ["12"]);
  });

  test("clicking a header sorts by that column and again reverses it", async () => {
    const { window } = openDom();
    await postState(window, state());

    const header = (column: string) =>
      Array.from(window.document.querySelectorAll("thead th")).find(
        (th: any) => th.dataset.sort === column
      ) as any;

    header("message").dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    assert.deepStrictEqual(revisions(window), ["9", "11", "12"]);

    header("message").dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    assert.deepStrictEqual(revisions(window), ["12", "11", "9"]);

    header("revision").dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    assert.deepStrictEqual(revisions(window), ["12", "11", "9"]);

    header("revision").dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    assert.deepStrictEqual(revisions(window), ["9", "11", "12"]);
  });

  test("renders a hostile message and author as text, never as markup", async () => {
    const { window } = openDom();
    await postState(
      window,
      state({
        entries: [
          {
            revision: "30",
            author: "<img src=x onerror=alert(1)>",
            date: "",
            message: "<script>window.__pwned=1</script>"
          }
        ],
        paths: { "30": [{ path: "/trunk/<b>x</b>.ts", action: "M" }] },
        baseRevision: undefined
      })
    );

    const row = window.document.querySelector(
      '#commitsBody tr[data-revision="30"]'
    );
    assert.ok(row, "the row should still be drawn");

    // Column order: Revision, Message, Date, Author.
    assert.equal(
      row.children[1].textContent,
      "<script>window.__pwned=1</script>"
    );
    assert.equal(row.children[3].textContent, "<img src=x onerror=alert(1)>");
    assert.equal(row.children[3].querySelector("img"), null);
    assert.equal(window.document.querySelector("#commitsBody script"), null);
    assert.equal(window.__pwned, undefined);
  });

  test("a state with no source shows the hint instead of an empty table", async () => {
    const { window } = openDom();
    await postState(
      window,
      state({
        sources: [],
        activeKey: undefined,
        entries: [],
        paths: {}
      })
    );

    const placeholder = window.document.getElementById("commitsPlaceholder");
    assert.equal(placeholder.hidden, false);
    assert.ok(placeholder.textContent.length > 0);
    assert.equal(window.document.getElementById("commitsTable").hidden, true);
  });

  test("renders a message cell whose block fills the column", async () => {
    const { window } = openDom();
    await postState(window, state());

    const messageCell = rows(window)[0].querySelector("td.cell-message");
    assert.ok(messageCell, "the message cell is marked for wrapping");
    assert.ok(
      messageCell.querySelector(".clamp-message"),
      "the wrapping block sits inside the cell"
    );

    // Four cells, one per column. There used to be a fifth "filler" cell that
    // collected width past the message's 70ch cap; with the cap gone the
    // message column takes the leftover itself and the filler is dead weight.
    assert.equal(rows(window)[0].children.length, 4);
  });

  test("double-clicking a file sends a runCommand carrying its action", async () => {
    // The regression this guards: the action used to travel in the message's
    // own `command` field, overwrote "runCommand", and the host dropped it —
    // so double-clicking a changed file opened nothing at all.
    const { window, posted } = openDom();
    await postState(window, state());

    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );

    const file = window.document.querySelector("#filesBody .file-row");
    file.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));

    const open = posted.filter(m => m.command === "runCommand").at(-1);
    assert.ok(open, "no runCommand was posted");
    assert.equal(open.action, "openDiff");
    // Copied into this realm first: the page builds `args` with its own
    // prototypes, and `deepStrictEqual` rejects an object whose prototype
    // differs from this realm's `Object.prototype`.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(open.args)), {
      revision: "12",
      path: "/trunk/src/widget.ts",
      action: "M"
    });
  });

  test("Ctrl-clicking one row then another compares the two revisions", async () => {
    // 日志窗口直接比较两个选中版本：Ctrl/Cmd 点击钉住一端，普通点击另一端
    // 发出比较请求。范围 diff 用较旧的一端在前，因为 `svn diff -r A:B` 要求。
    const { window, posted } = openDom();
    await postState(window, state());

    const clickRow = (revision: string, init: { ctrlKey?: boolean } = {}) =>
      rows(window)
        .find((r: any) => r.dataset.revision === revision)
        .dispatchEvent(
          new window.MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            ...init
          })
        );

    clickRow("11", { ctrlKey: true });

    assert.equal(
      window.document.querySelectorAll("tr.compare-from").length,
      1,
      "the anchor row is marked"
    );
    assert.equal(
      window.document
        .querySelector("tr.compare-from")
        .querySelector(".cell-revision").textContent,
      "r11 ⇄",
      "the anchor shows the comparison marker"
    );
    assert.equal(
      posted.filter(m => m.command === "runCommand").length,
      0,
      "pinning alone starts no diff"
    );

    // A plain click on the older revision completes the pair; the host gets
    // the range with the older end first regardless of click order.
    clickRow("9");

    const compare = posted.filter(m => m.command === "runCommand").at(-1);
    assert.ok(compare, "no runCommand was posted");
    assert.equal(compare.action, "compareRevisions");
    assert.deepStrictEqual(JSON.parse(JSON.stringify(compare.args)), {
      revision: "11",
      from: "9"
    });
    assert.equal(
      window.document.querySelectorAll("tr.compare-from").length,
      0,
      "the anchor clears once the comparison has been asked for"
    );
  });

  test("键盘和鼠标比较同一对修订只发一次有序请求，双击不再打开单文件", async () => {
    for (const keyboard of [true, false]) {
      const { window, posted } = openDom();
      await postState(window, state());
      const doc = window.document;
      doc.getElementById("compare").click();
      assert.ok(!doc.getElementById("compareBar").hidden);
      if (keyboard) {
        for (const key of ["End", "Enter"]) {
          doc.activeElement.dispatchEvent(
            new window.KeyboardEvent("keydown", { key, bubbles: true })
          );
        }
      } else {
        const row = rows(window)[2];
        for (const [type, detail] of [
          ["click", 1],
          ["click", 2],
          ["dblclick", 2]
        ]) {
          row.dispatchEvent(
            new window.MouseEvent(type, { detail, bubbles: true })
          );
        }
      }
      const actions = posted.filter(m => m.command === "runCommand");
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].action, "compareRevisions");
      assert.deepStrictEqual(
        { ...actions[0].args },
        { from: "9", revision: "12" }
      );
      assert.ok(doc.getElementById("compareBar").hidden);
      window.close();
    }
  });

  test("极矮侧栏展开详情、跨滚动容器和异步统计都保留定位", async () => {
    let resize = () => {};
    const short = {
      matches: true,
      addEventListener: (_: string, fn: () => void) => {
        resize = fn;
      }
    };
    const { window } = openDom(w => {
      w.matchMedia = (q: string) =>
        q.includes("185px") ? short : { matches: true, addEventListener() {} };
    });
    const doc = window.document;
    const files = doc.getElementById("files");
    const body = doc.getElementById("filesBody");
    await postState(window, state());
    doc.getElementById("switchPane").click();
    files.scrollTop = 900;
    const details = doc.getElementById("details");
    details.scrollIntoView = () => {
      files.scrollTop = 23;
    };
    const toggle = doc.getElementById("messageButton");
    toggle.click();
    assert.equal(files.scrollTop, 23);
    toggle.click();
    assert.equal(files.scrollTop, 900);
    const selected = body.querySelector(".selected");
    selected.scrollIntoView = () => {
      body.scrollTop = 700;
    };
    short.matches = false;
    resize();
    assert.equal(body.scrollTop, 700);
    body.getBoundingClientRect = () => ({ top: 0, bottom: 100 });
    selected.getBoundingClientRect = () => ({
      top: 60,
      bottom: 100,
      height: 40
    });
    window.HTMLElement.prototype.getBoundingClientRect = () => ({
      top: 200,
      bottom: 250,
      height: 50
    });
    await postState(window, state({ stats: { "12": {} } }));
    assert.equal(body.scrollTop, 850);
    body.scrollTop = 200;
    await postState(window, state());
    assert.equal(body.scrollTop, 200, "用户手动滚开后不拉回选中行");
    window.close();
  });

  test("离开文件页再进入时，Chromium 隐藏归零后恢复极矮侧栏的滚动位置", async () => {
    const short = { matches: true, addEventListener() {} };
    const { window } = openDom(w => {
      w.matchMedia = (q: string) =>
        q.includes("185px") ? short : { matches: true, addEventListener() {} };
    });
    const doc = window.document;
    const files = doc.getElementById("files");
    const body = doc.getElementById("filesBody");
    // 真实 Chromium 在 #files 失去 show-files 布局（或 hidden）时立即把
    // scrollTop 夹小；jsdom 不会重新布局，这里在移除 show-files 时同步归零。
    const toggle = window.DOMTokenList.prototype.toggle;
    window.DOMTokenList.prototype.toggle = function (
      this: any,
      token: string,
      force?: boolean
    ) {
      const result = toggle.call(this, token, force);
      if (
        token === "show-files" &&
        !this.contains("show-files") &&
        short.matches
      ) {
        files.scrollTop = 0;
      }
      return result;
    };
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const paths = Array.from({ length: 100 }, (_, i) => ({
      path: `/trunk/${i >= 87 ? "match" : "other"}/${i}.ts`,
      action: "M"
    }));
    await postState(window, state({ paths: { "12": paths } }));
    const filter = doc.getElementById("filter");
    filter.value = "path:match";
    filter.dispatchEvent(new window.Event("input"));
    rows(window)[0].click();
    doc.activeElement.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    assert.strictEqual(body.getAttribute("aria-activedescendant"), "path-87");
    // 极矮侧栏里 #files 是滚动容器。真实 Chromium 在 display:none 后
    // 会把 scrollTop 归零，jsdom 不会，这里显式模拟该行为。
    files.scrollTop = 4233;
    doc.getElementById("switchPane").click();
    assert.ok(files.hidden);
    files.scrollTop = 0;
    doc.getElementById("switchPane").click();
    assert.ok(!files.hidden);
    assert.strictEqual(files.scrollTop, 4233);
    assert.strictEqual(body.getAttribute("aria-activedescendant"), "path-87");
    // 手动滚开后再次离开，记录新的位置。
    files.scrollTop = 1200;
    doc.getElementById("switchPane").click();
    files.scrollTop = 0;
    doc.getElementById("switchPane").click();
    assert.strictEqual(files.scrollTop, 1200);
    // 隐藏期间换了修订，选中路径不同，不恢复旧修订的位置。
    doc.getElementById("switchPane").click();
    files.scrollTop = 0;
    filter.value = "";
    filter.dispatchEvent(new window.Event("input"));
    rows(window)
      .find((r: any) => r.dataset.revision === "11")
      .click();
    doc.getElementById("switchPane").click();
    assert.strictEqual(files.scrollTop, 0);
    window.close();
  });

  test("离开文件页再进入时恢复普通高度侧栏的文件列表滚动位置", async () => {
    const { window } = openDom(w => {
      w.matchMedia = (q: string) =>
        q.includes("185px")
          ? { matches: false, addEventListener() {} }
          : { matches: true, addEventListener() {} };
    });
    const doc = window.document;
    const files = doc.getElementById("files");
    const body = doc.getElementById("filesBody");
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await postState(
      window,
      state({
        paths: {
          "12": [
            { path: "/trunk/a.ts", action: "M" },
            { path: "/trunk/b.ts", action: "M" }
          ]
        }
      })
    );
    rows(window)[0].click();
    doc.activeElement.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    assert.strictEqual(body.getAttribute("aria-activedescendant"), "path-0");
    body.scrollTop = 700;
    doc.getElementById("switchPane").click();
    assert.ok(files.hidden);
    // display:none 把内部滚动容器 filesBody 的位置归零。
    body.scrollTop = 0;
    doc.getElementById("switchPane").click();
    assert.ok(!files.hidden);
    assert.strictEqual(body.scrollTop, 700);
    assert.strictEqual(files.scrollTop, 0);
    window.close();
  });

  test("窄侧栏从多文件详情返回原修订和滚动位置，Esc 先关闭菜单和正文", async () => {
    const { window, posted } = openDom(w => {
      w.matchMedia = () => ({ matches: true, addEventListener() {} });
    });
    await postState(window, state());
    const doc = window.document;
    const byId = (id: string) => doc.getElementById(id);
    const key = (key: string) =>
      doc.activeElement.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true })
      );
    assert.ok(byId("files").hidden);
    rows(window)[1].click();
    byId("commits").scrollTop = 87;
    key("Enter");
    assert.ok(!byId("files").hidden);
    assert.strictEqual(doc.activeElement, byId("filesBody"));
    key("ArrowDown");
    byId("messageButton").click();
    assert.strictEqual(byId("fullPath").textContent, "/trunk/src/index.ts");
    key("ContextMenu");
    assert.ok(byId("menu").classList.contains("open"));
    key("Escape");
    assert.ok(!byId("details").hidden);
    key("Escape");
    assert.ok(byId("details").hidden);
    byId("commits").scrollTop = 0;
    key("Escape");
    assert.strictEqual(doc.activeElement, byId("commitsTable"));
    assert.ok(byId("files").hidden);
    assert.strictEqual(byId("commits").scrollTop, 87);
    assert.ok(rows(window)[1].classList.contains("selected"));
    assert.ok(!posted.some(m => m.command === "runCommand"));
    window.close();
  });

  test("比较基准被筛掉仍可见，收起筛选不清空条件，切换来源清除基准", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    const byId = (id: string) => doc.getElementById(id);
    byId("compare").click();
    byId("compareFind").click();
    byId("filter").value = "author:bob";
    byId("filter").dispatchEvent(new window.Event("input"));
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" })
    );
    assert.deepStrictEqual(revisions(window), ["11"]);
    assert.ok(!byId("filtered").hidden);
    const label = byId("compareBarLabel").textContent;
    assert.ok(
      label.includes("r12") && label.includes(strings.compareAnchorFiltered)
    );
    await postState(
      window,
      state({
        activeKey: "other",
        sources: [{ key: "other", userAdded: false }]
      })
    );
    assert.ok(byId("compareBar").hidden);
    assert.ok(!doc.querySelector("tr.compare-from"));
    window.close();
  });

  test("窄侧栏从菜单启动查找时收起菜单，收起查找后保留命中数和条件", async () => {
    const { window } = openDom(w => {
      w.matchMedia = () => ({ matches: true, addEventListener() {} });
    });
    await postState(window, state());
    const doc = window.document;
    const byId = (id: string) => doc.getElementById(id);
    byId("more").click();
    assert.ok(byId("menu").classList.contains("open"));
    doc.activeElement.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true
      })
    );
    assert.ok(!byId("menu").classList.contains("open"));
    assert.strictEqual(doc.activeElement, byId("filter"));
    byId("filter").value = "author:bob";
    byId("filter").dispatchEvent(new window.Event("input"));
    doc.activeElement.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.strictEqual(doc.activeElement, byId("commitsTable"));
    assert.strictEqual(byId("filtered").textContent, "1");
    assert.ok(byId("find").getAttribute("aria-label").includes("author:bob"));
    assert.ok(byId("find").title.includes(byId("status").textContent));
    byId("find").click();
    assert.strictEqual(byId("filter").value, "author:bob");
    window.close();
  });

  test("窄侧栏查找与比较入口同步显示命中数、零结果和清空状态", async () => {
    const { window } = openDom(w => {
      w.matchMedia = () => ({ matches: true, addEventListener() {} });
    });
    await postState(window, state());
    const doc = window.document;
    const byId = (id: string) => doc.getElementById(id);
    const filter = byId("filter");
    const check = (count: string, expanded: boolean) => {
      for (const button of [byId("find"), byId("compareFind")]) {
        assert.strictEqual(
          button.getAttribute("aria-expanded"),
          String(expanded)
        );
        assert.strictEqual(button.classList.contains("filtered"), !!count);
        const badge = button.querySelector(".filter-count");
        assert.strictEqual(badge.hidden, !count);
        assert.strictEqual(badge.textContent, count);
        assert.strictEqual(badge.getAttribute("aria-hidden"), "true");
        assert.strictEqual(button.title, button.getAttribute("aria-label"));
        if (count) assert.ok(button.title.includes(byId("status").textContent));
      }
    };
    byId("compare").click();
    byId("compareFind").click();
    for (const [query, count] of [
      ["author:bob", "1"],
      ["author:nobody", "0"]
    ]) {
      filter.value = query;
      filter.dispatchEvent(new window.Event("input"));
      check(count, true);
      filter.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
      check(count, false);
      assert.ok(!byId("compareBar").hidden);
      byId("compareFind").click();
    }
    filter.value = " ";
    filter.dispatchEvent(new window.Event("input"));
    check("", true);
    assert.strictEqual(byId("compareFind").title, strings.filter);
    window.close();
  });

  test("表头获取焦点时保留修订，文件导航跟随当前选中项", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    const table = doc.getElementById("commitsTable");
    const files = doc.getElementById("filesBody");
    const selected = (list: HTMLElement) =>
      doc.getElementById(list.getAttribute("aria-activedescendant"));
    rows(window)[1].click();
    const header = doc.querySelector('th[data-sort="author"]');
    header.focus();
    assert.strictEqual(doc.activeElement, header);
    assert.strictEqual(selected(table).dataset.revision, "11");
    files.focus();
    assert.strictEqual(selected(files).dataset.path, "/trunk/src/widget.ts");
    files.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    assert.strictEqual(selected(files).dataset.path, "/trunk/src/index.ts");
    assert.strictEqual(selected(files).getAttribute("aria-selected"), "true");
    assert.strictEqual(doc.activeElement, files);
    window.close();
  });

  test("筛选恢复和重新排序后，比较基准仍有可见标记与读屏说明", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    doc.getElementById("compare").click();
    const filter = doc.getElementById("filter");
    for (const value of ["author:bob", ""]) {
      filter.value = value;
      filter.dispatchEvent(new window.Event("input"));
    }
    const checkAnchor = () => {
      const anchor = doc.querySelector("tr.compare-from");
      assert.strictEqual(anchor?.dataset.revision, "12");
      assert.strictEqual(
        anchor.getAttribute("aria-describedby"),
        "compareBarLabel"
      );
      assert.strictEqual(
        doc.querySelector("tr.selected").dataset.revision,
        "11"
      );
    };
    checkAnchor();
    doc.querySelector('th[data-sort="author"]').click();
    checkAnchor();
    doc.getElementById("compareBarClear").click();
    assert.ok(!doc.querySelector("tr.compare-from, tr[aria-describedby]"));
    window.close();
  });

  test("同一修订更新说明时同步刷新摘要和详情", async () => {
    const { window } = openDom();
    await postState(window, state());
    const next = state();
    next.entries[0].message = "调整后的首行\n新正文";
    await postState(window, next);
    assert.strictEqual(
      rows(window)[0].querySelector(".clamp-message").textContent,
      "调整后的首行"
    );
    assert.strictEqual(
      window.document.getElementById("messageText").textContent,
      next.entries[0].message
    );
    window.close();
  });

  test("分隔条支持键盘调整与边界，文件区可以收起再展开", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    const divider = doc.getElementById("divider");
    for (const [key, value] of [
      ["ArrowUp", 45],
      ["Home", 20],
      ["End", 70],
      ["ArrowUp", 70]
    ]) {
      divider.dispatchEvent(new window.KeyboardEvent("keydown", { key }));
      assert.strictEqual(divider.getAttribute("aria-valuenow"), String(value));
      assert.strictEqual(
        doc.getElementById("files").style.flexBasis,
        `${value}%`
      );
    }
    doc.getElementById("switchPane").click();
    assert.ok(divider.hidden && doc.getElementById("files").hidden);
    doc.getElementById("switchPane").click();
    assert.ok(!divider.hidden && !doc.getElementById("files").hidden);
    window.close();
  });

  test("日志详情保留正文和路径中的空白，不把模板缩进显示为空行", () => {
    const { window } = openDom();
    try {
      const doc = window.document;
      const style = doc.createElement("style");
      style.textContent = readFileSync(
        path.resolve(__dirname, "../../css/log-table.css"),
        "utf8"
      );
      doc.head.appendChild(style);
      const whiteSpace = (id: string) =>
        window.getComputedStyle(doc.getElementById(id)).whiteSpace;
      assert.doesNotMatch(whiteSpace("details"), /pre|break-spaces/);
      assert.strictEqual(whiteSpace("messageText"), "pre-wrap");
      assert.strictEqual(whiteSpace("fullPath"), "pre-wrap");
    } finally {
      window.close();
    }
  });

  test("a plain click clears nothing when no row is pinned", async () => {
    const { window, posted } = openDom();
    await postState(window, state());

    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );

    assert.equal(
      posted.filter(m => m.command === "runCommand").length,
      0,
      "a plain click only selects"
    );
    assert.equal(
      window.document.querySelector("tr.selected").dataset.revision,
      "12"
    );
  });

  test("the anchored row's context menu offers the comparison", async () => {
    const { window } = openDom();
    await postState(window, state());

    const row = (revision: string) =>
      rows(window).find((r: any) => r.dataset.revision === revision);

    row("9").dispatchEvent(
      new window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true
      })
    );
    row("12").dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );

    const labels = Array.from(
      window.document.querySelectorAll("#menu button")
    ).map((b: any) => b.textContent);
    assert.ok(
      labels.some((l: string) => l.includes("r9")),
      `the menu should offer the comparison, got: ${labels.join(", ")}`
    );
    assert.ok(
      !labels.some((l: string) => l.includes(strings.updateTo)),
      "the pair menu replaces the single-row actions"
    );
  });

  test("右键菜单按操作对象标识，边缘反向展开，缩放后归还键盘焦点", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");
    menu.getBoundingClientRect = () => ({ width: 200, height: 180 });
    const context = (row: Element) =>
      row.dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          clientX: window.innerWidth - 10,
          clientY: window.innerHeight - 14
        })
      );
    context(rows(window)[1]);
    assert.equal(menu.querySelector(".menu-object").textContent, "r11");
    assert.match(menu.getAttribute("aria-label"), /r11/);
    assert.equal(menu.style.left, `${window.innerWidth - 210}px`);
    assert.equal(menu.style.top, `${window.innerHeight - 194}px`);
    assert.equal(doc.activeElement, menu.querySelector("button"));
    const lastItem = menu.querySelector("button:last-child");
    lastItem.dispatchEvent(
      new window.MouseEvent("pointermove", { bubbles: true })
    );
    assert.equal(doc.activeElement, lastItem);
    window.dispatchEvent(new window.Event("resize"));
    assert.ok(!menu.classList.contains("open"));
    assert.equal(doc.activeElement, doc.getElementById("commitsTable"));
    const files = doc.getElementById("filesBody");
    files.focus();
    files.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        bubbles: true,
        key: "F10",
        shiftKey: true
      })
    );
    const heading = menu.querySelector(".menu-object");
    assert.equal(heading.getAttribute("role"), "presentation");
    assert.equal(heading.querySelector("strong").textContent, "r11");
    assert.equal(heading.querySelector("span").textContent, "src/widget.ts");
    assert.equal(heading.title, "/trunk/src/widget.ts");
    assert.ok(menu.getAttribute("aria-label").includes(heading.title));
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" })
    );
    assert.equal(doc.activeElement, files);
    doc.getElementById("more").click();
    assert.ok(!menu.querySelector(".menu-object"));
    assert.equal(menu.getAttribute("aria-label"), strings.more);
    window.close();
  });

  test("键盘打开文件和修订菜单时，VS Code 不再弹出第二个菜单", async () => {
    const { window } = openDom();
    const doc = window.document;
    const menu = doc.getElementById("menu");
    let hostMenus = 0;
    window.addEventListener("contextmenu", (event: MouseEvent) => {
      if (!event.defaultPrevented) hostMenus++;
    });
    const checkMenu = (id: string, key: string) => {
      const list = doc.getElementById(id);
      list.focus();
      list.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          shiftKey: key === "F10",
          bubbles: true,
          cancelable: true
        })
      );
      assert.ok(menu.classList.contains("open"));
      // 菜单键松开还会向当前焦点按钮派发原生事件。
      doc.activeElement.dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true
        })
      );
      assert.equal(hostMenus, 0);
      window.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape" })
      );
      assert.ok(!menu.classList.contains("open"));
      assert.equal(doc.activeElement, list);
    };

    await postState(window, state());
    checkMenu("filesBody", "F10");
    checkMenu("commitsTable", "ContextMenu");

    const entry = state().entries[0];
    const entries = Array.from({ length: 2040 }, (_, i) => ({
      ...entry,
      revision: String(2040 - i)
    }));
    // 新页仍包含已选中的 r12，菜单应定位到它并复用原有文件行。
    await postState(window, state({ entries }));
    assert.ok(rows(window).length < entries.length);
    const file = doc.querySelector(".file-row");
    assert.equal(file?.dataset.path, "/trunk/src/widget.ts");
    checkMenu("commitsTable", "F10");
    assert.equal(doc.querySelector(".file-row"), file, "菜单不重建当前文件行");
    window.close();
  });

  test("a file's context menu uses the same action field", async () => {
    const { window, posted } = openDom();
    await postState(window, state());

    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    const file = window.document.querySelector("#filesBody .file-row");
    file.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );

    const showChanges = Array.from(
      window.document.querySelectorAll("#menu .item")
    ).find((item: any) => item.textContent === "Show changes") as any;
    assert.ok(showChanges, "the menu should offer Show changes");
    showChanges.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );

    const open = posted.filter(m => m.command === "runCommand").at(-1);
    assert.equal(open.action, "openDiff");
    assert.equal(open.args.path, "/trunk/src/widget.ts");
  });

  test("提交行右键菜单给出 AI 分组：固定分析收入子菜单，区间分析与自定义提问在一级", async () => {
    const { window, posted } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");

    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );

    const group = menu.querySelector(".menu-group");
    assert.ok(group, "the AI group heading is present");
    assert.equal(group.textContent, strings.aiGroup);
    assert.ok(
      group.querySelector("svg"),
      "the group heading carries a sparkle icon"
    );

    // The first level holds only Ask AI… and the AI submenu trigger.
    const topLevel = Array.from(
      menu.querySelectorAll(
        ":scope > button.item, :scope > .menu-sub > .sub-trigger"
      )
    ) as any[];
    const ask = topLevel.find(b => b.textContent === strings.askAi) as any;
    assert.ok(ask, "Ask AI… sits at the top level");
    assert.ok(ask.querySelector(".item-icon svg"), "Ask AI… has a chat icon");
    const trigger = topLevel.find(b =>
      b.classList.contains("sub-trigger")
    ) as any;
    assert.ok(trigger, "fixed analyses live in an AI submenu");
    assert.equal(trigger.textContent, strings.aiGroup);
    assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.ok(trigger.querySelector(".item-icon svg"));
    assert.equal(
      topLevel.filter(b => b.textContent === strings.analyzeRevision).length,
      0,
      "Analyze this revision must not sit at the top level"
    );

    // The submenu opens lazily on click and lists the four fixed actions.
    const wrap = trigger.parentElement;
    const sub = wrap.querySelector(".menu-submenu") as HTMLElement;
    assert.ok(sub.hidden);
    assert.equal(
      sub.querySelectorAll("button").length,
      0,
      "lazy: nothing before opening"
    );
    trigger.click();
    assert.ok(!sub.hidden);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.deepStrictEqual(
      Array.from(sub.querySelectorAll("button.item")).map(
        (b: any) => b.textContent
      ),
      [
        strings.analyzeRevision,
        strings.reviewRevision,
        strings.purposeRevision,
        strings.testsRevision
      ]
    );
    for (const item of Array.from(
      sub.querySelectorAll("button.item")
    ) as any[]) {
      assert.ok(
        item.querySelector(".item-icon svg"),
        `${item.textContent} has an icon`
      );
    }

    // Each item sends its own action with the row's args.
    for (const [label, action] of [
      [strings.analyzeRevision, "analyzeRevision"],
      [strings.reviewRevision, "reviewRevision"],
      [strings.purposeRevision, "purposeRevision"],
      [strings.testsRevision, "testsRevision"]
    ] as const) {
      rows(window)[0].dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10
        })
      );
      menu.querySelector(".sub-trigger").click();
      const item = Array.from(
        menu.querySelectorAll(".menu-submenu button.item")
      ).find((b: any) => b.textContent === label) as any;
      item.click();
      const sent = posted.filter(m => m.command === "runCommand").at(-1);
      assert.equal(sent.action, action);
      assert.deepEqual(
        {
          revision: sent.args.revision,
          path: sent.args.path,
          action: sent.args.action
        },
        { revision: "12", path: undefined, action: undefined }
      );
    }

    // The submenu also opens from the keyboard and closes back to its trigger.
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    const again = menu.querySelector(".sub-trigger") as any;
    again.focus();
    again.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true
      })
    );
    const sub2 = menu.querySelector(".menu-submenu") as HTMLElement;
    assert.ok(!sub2.hidden);
    assert.equal(doc.activeElement, sub2.querySelector("button"));
    doc.activeElement.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true
      })
    );
    assert.ok(sub2.hidden);
    assert.equal(doc.activeElement, again);

    // No emoji anywhere in the menu.
    assert.ok(
      !/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(menu.textContent || "")
    );
    window.close();
  });

  test("钉住的锚点在提交行菜单里提供区间分析，文件行菜单提供文件分析与提问", async () => {
    const { window, posted } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");
    const contextAt = (row: Element) =>
      row.dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10
        })
      );
    const list = rows(window);
    list[2].dispatchEvent(
      new window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true
      })
    );
    contextAt(list[0]);
    // 文件行：Analyze this file change + Ask AI…
    doc.querySelector("#filesBody .file-row").dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    const fileAnalyze = Array.from(menu.querySelectorAll("button.item")).find(
      (b: any) => b.textContent === strings.analyzeFile
    ) as any;
    assert.ok(fileAnalyze, "the file row offers Analyze this file change");
    fileAnalyze.click();
    let sent = posted.filter(m => m.command === "runCommand").at(-1);
    assert.equal(sent.action, "analyzeFile");
    assert.equal(sent.args.revision, "12");
    assert.equal(sent.args.path, "/trunk/src/widget.ts");
    assert.equal(sent.args.action, "M");

    // 锚点：r9 钉住后右键 r12 → AI 子菜单首项 Analyze r9..r12
    contextAt(list[0]);
    menu.querySelector(".sub-trigger").click();
    const range = Array.from(
      menu.querySelectorAll(".menu-submenu button.item")
    ).find(
      (b: any) =>
        b.textContent ===
        strings.analyzeRange.replace("{0}", "9").replace("{1}", "12")
    ) as any;
    assert.ok(range, "the anchored pair offers Analyze r9..r12");
    assert.equal(
      menu.querySelector(".menu-submenu button.item"),
      range,
      "range analysis is first in the submenu"
    );
    range.click();
    sent = posted.filter(m => m.command === "runCommand").at(-1);
    assert.equal(sent.action, "analyzeRange");
    assert.equal(sent.args.revision, "12");
    assert.equal(sent.args.from, "9");
    window.close();
  });

  test("ai.enabled 关闭或宿主未下发开关时，AI 分组随开关显示，更多菜单始终没有 AI 项", async () => {
    const { window } = openDom();
    await postState(
      window,
      state({ aiEnabled: false, aiModelName: undefined })
    );
    const doc = window.document;
    const menu = doc.getElementById("menu");
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    assert.ok(!menu.querySelector(".menu-group"));
    assert.ok(!menu.querySelector(".sub-trigger"));
    assert.ok(!menu.textContent.includes(strings.askAi));
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    doc.querySelector("#filesBody .file-row").dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    assert.ok(!menu.querySelector(".menu-group"));
    assert.ok(!menu.textContent.includes(strings.askAi));
    assert.ok(!menu.textContent.includes(strings.analyzeFile));

    // 未带 aiEnabled 的旧宿主状态按开启处理，菜单仍然出现 AI 分组。
    await postState(window, state());
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    assert.ok(menu.querySelector(".menu-group"));

    // More 菜单从不包含 AI 项。
    doc.getElementById("more").click();
    assert.ok(!menu.textContent.includes(strings.aiGroup));
    assert.ok(!menu.textContent.includes(strings.askAi));
    window.close();
  });

  test("向 AI 提问浮层：上下文与建议 chips、Enter 发送、Shift+Enter 换行、Esc 取消并归还焦点", async () => {
    const { window, posted } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");
    const popover = doc.getElementById("askPopover");
    const input = doc.getElementById("askInput") as HTMLTextAreaElement;
    const send = doc.getElementById("askSend") as HTMLButtonElement;
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("click", { bubbles: true })
    );
    const fileRow = doc.querySelector("#filesBody .file-row");
    fileRow.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    const ask = Array.from(menu.querySelectorAll("button.item")).find(
      (b: any) => b.textContent === strings.askAi
    ) as any;
    assert.ok(ask, "the file menu offers Ask AI…");
    ask.click();
    assert.ok(popover.hidden === false);
    assert.ok(
      menu.classList.contains("open") === false,
      "the menu closes when the popover opens"
    );
    assert.equal(doc.activeElement, input);
    assert.equal(doc.getElementById("askTitle").textContent, strings.askTitle);
    assert.equal(input.placeholder, strings.askPlaceholder);
    assert.deepStrictEqual(
      Array.from(doc.querySelectorAll("#askContext .ask-chip")).map(
        (c: any) => c.textContent
      ),
      ["r12", "widget.ts", strings.actions.M]
    );
    assert.deepStrictEqual(
      Array.from(doc.querySelectorAll("#askSuggest .ask-suggest-chip")).map(
        (c: any) => c.textContent
      ),
      [
        strings.askSuggestReview,
        strings.askSuggestRisks,
        strings.askSuggestTests,
        strings.askSuggestSimplify
      ]
    );
    assert.equal(send.disabled, true);

    // 建议 chip 填入输入框并启用发送。
    (
      doc.querySelectorAll(
        "#askSuggest .ask-suggest-chip"
      )[1] as HTMLButtonElement
    ).click();
    assert.equal(input.value, strings.askSuggestRisks);
    assert.equal(send.disabled, false);
    // Shift+Enter 不发送；Enter 发送并关闭浮层。
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
        cancelable: true
      })
    );
    assert.equal(posted.filter(m => m.action === "askFile").length, 0);
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true
      })
    );
    assert.ok(popover.hidden);
    let sent = posted.filter(m => m.command === "runCommand").at(-1);
    assert.equal(sent.action, "askFile");
    assert.equal(sent.args.revision, "12");
    assert.equal(sent.args.path, "/trunk/src/widget.ts");
    assert.equal(sent.args.action, "M");
    assert.equal(sent.args.question, strings.askSuggestRisks);

    // 修订行提问：上下文是 r12 + 作者；Esc 关闭并归还焦点到表格。
    const row = rows(window)[0];
    row.focus();
    row.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    (
      Array.from(menu.querySelectorAll("button.item")).find(
        (b: any) => b.textContent === strings.askAi
      ) as HTMLButtonElement
    ).click();
    assert.deepStrictEqual(
      Array.from(doc.querySelectorAll("#askContext .ask-chip")).map(
        (c: any) => c.textContent
      ),
      ["r12", "alice"]
    );
    assert.equal(input.value, "");
    // 空问题不发送。
    send.click();
    assert.ok(!popover.hidden);
    input.value = "   ";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(send.disabled, true);
    input.value = "这次提交安全吗？";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(send.disabled, false);
    // Esc 留在 textarea：只关闭浮层并归还焦点到菜单打开前的焦点元素
    // （右键行会把焦点移到修订表，与既有菜单行为一致）。
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true
      })
    );
    assert.ok(popover.hidden);
    assert.equal(doc.activeElement, doc.getElementById("commitsTable"));
    // 发送后从新浮层取消同样归还焦点，且不发命令。
    row.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    (
      Array.from(menu.querySelectorAll("button.item")).find(
        (b: any) => b.textContent === strings.askAi
      ) as HTMLButtonElement
    ).click();
    input.value = "还没有发送";
    doc.getElementById("askCancel").click();
    assert.ok(popover.hidden);
    assert.equal(posted.filter(m => m.action === "askRevision").length, 0);
    assert.equal(doc.activeElement, doc.getElementById("commitsTable"));

    // 修订行提问发送 askRevision。
    row.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    (
      Array.from(menu.querySelectorAll("button.item")).find(
        (b: any) => b.textContent === strings.askAi
      ) as HTMLButtonElement
    ).click();
    input.value = "解释一下第 3 个 hunk";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    send.click();
    sent = posted.filter(m => m.command === "runCommand").at(-1);
    assert.equal(sent.action, "askRevision");
    assert.equal(sent.args.revision, "12");
    assert.equal(sent.args.question, "解释一下第 3 个 hunk");

    // 点击浮层外部关闭且不发送。
    row.dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    (
      Array.from(menu.querySelectorAll("button.item")).find(
        (b: any) => b.textContent === strings.askAi
      ) as HTMLButtonElement
    ).click();
    doc.body.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.ok(popover.hidden);
    window.close();
  });

  test("webview 失焦或隐藏时收起右键菜单和 AI 提问浮层，且不把焦点抢回", async () => {
    const { window, posted } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");
    const popover = doc.getElementById("askPopover");
    const context = (row: Element) =>
      row.dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10
        })
      );
    const openAskFromRevisionMenu = () => {
      context(rows(window)[0]);
      const ask = Array.from(menu.querySelectorAll("button.item")).find(
        (b: any) => b.textContent === strings.askAi
      ) as HTMLButtonElement;
      ask.click();
    };

    // 焦点丢给编辑器、其他视图或别的窗口时 webview 收不到 document click：
    // 菜单必须随 blur 收起，并且不能像 Escape/resize 那样把焦点归还到表格
    // （那会把焦点从用户刚点的地方抢回来）。
    context(rows(window)[0]);
    assert.ok(menu.classList.contains("open"));
    assert.equal(doc.activeElement, menu.querySelector("button"));
    window.dispatchEvent(new window.Event("blur"));
    assert.ok(!menu.classList.contains("open"), "blur 后菜单应关闭");
    assert.equal(menu.textContent, "");
    assert.equal(
      doc.getElementById("more").getAttribute("aria-expanded"),
      "false"
    );
    assert.equal(doc.activeElement, doc.body, "失焦关闭不应把焦点抢回 webview");
    assert.equal(
      posted.filter(m => m.command === "runCommand").length,
      0,
      "失焦本身不触发任何命令"
    );

    // 提问浮层同样随失焦收起，草稿清空且不发送。
    openAskFromRevisionMenu();
    assert.equal(popover.hidden, false);
    assert.equal(doc.activeElement, doc.getElementById("askInput"));
    window.dispatchEvent(new window.Event("blur"));
    assert.ok(popover.hidden, "blur 后提问浮层应关闭");
    assert.equal(
      (doc.getElementById("askInput") as HTMLTextAreaElement).value,
      ""
    );
    assert.equal(doc.activeElement, doc.body);
    assert.equal(posted.filter(m => m.command === "runCommand").length, 0);

    // 窗口被隐藏（切到别的标签、最小化）时同样收起；仍可见时保持原状。
    context(rows(window)[0]);
    assert.ok(menu.classList.contains("open"));
    Object.defineProperty(doc, "hidden", {
      configurable: true,
      get: () => false
    });
    doc.dispatchEvent(new window.Event("visibilitychange"));
    assert.ok(menu.classList.contains("open"), "可见状态下不应关闭");
    Object.defineProperty(doc, "hidden", {
      configurable: true,
      get: () => true
    });
    doc.dispatchEvent(new window.Event("visibilitychange"));
    assert.ok(!menu.classList.contains("open"), "隐藏后菜单应关闭");
    assert.equal(doc.activeElement, doc.body);

    openAskFromRevisionMenu();
    assert.equal(popover.hidden, false);
    doc.dispatchEvent(new window.Event("visibilitychange"));
    assert.ok(popover.hidden, "隐藏后提问浮层应关闭");
    window.close();
  });

  test("AI 子菜单打开时按触发器与视口定位：右侧放不下就翻到左侧并夹在视口内", async () => {
    // 回归：.menu 是 overflow: hidden auto 的滚动容器，原先 absolute 定位的
    // 子菜单被裁切在菜单边界里，点 AI 右侧箭头看起来毫无反应。子菜单必须
    // 用 fixed 定位按触发器的视口矩形摆放，不依赖任何滚动容器的裁剪。
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    const menu = doc.getElementById("menu");
    const triggerBox = { left: 100, right: 280, top: 120, bottom: 146 };
    const subBox = { width: 200, height: 120 };
    window.innerWidth = 1000;
    window.innerHeight = 600;
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    const trigger = menu.querySelector(".sub-trigger") as HTMLElement;
    trigger.getBoundingClientRect = () => triggerBox as DOMRect;

    // 首次打开时子菜单还没有尺寸（jsdom 无布局），量出尺寸后再开一次才定位。
    trigger.click();
    const sub = menu.querySelector(".menu-submenu") as HTMLElement;
    assert.ok(!sub.hidden);
    sub.getBoundingClientRect = () =>
      ({
        ...subBox,
        left: Number.parseFloat(sub.style.left) || 0,
        top: Number.parseFloat(sub.style.top) || 0,
        right: (Number.parseFloat(sub.style.left) || 0) + subBox.width,
        bottom: (Number.parseFloat(sub.style.top) || 0) + subBox.height
      }) as DOMRect;

    // 宽视口：右侧放得下 → 子菜单在触发器右侧、与触发器顶部对齐，不翻转。
    trigger.click();
    assert.equal(sub.style.left, `${triggerBox.right + 2}px`);
    assert.equal(sub.style.top, `${triggerBox.top - 4}px`);
    assert.ok(!sub.classList.contains("flip"));
    // 再点一次仍落在同一位置（闭合态下重新计算不会漂移）。
    trigger.click();
    assert.equal(sub.style.left, `${triggerBox.right + 2}px`);
    assert.equal(sub.style.top, `${triggerBox.top - 4}px`);

    // 窄视口：右侧放不下、左侧放得下 → 翻到触发器左侧。
    window.innerWidth = 420;
    triggerBox.left = 230;
    triggerBox.right = 300;
    trigger.click();
    assert.ok(sub.classList.contains("flip"));
    assert.equal(sub.style.left, `${230 - 2 - subBox.width}px`);
    assert.equal(sub.style.top, `${triggerBox.top - 4}px`);

    // 两侧都放不下：夹在视口内（不越过左缘也不越过右缘），底部不越过视口。
    window.innerWidth = 300;
    window.innerHeight = 200;
    triggerBox.left = 150;
    triggerBox.right = 280;
    triggerBox.top = 170;
    triggerBox.bottom = 196;
    trigger.click();
    // 窄到两侧都不够时按空间较大的一侧翻转，再由视口夹紧；量一次后位置稳定。
    trigger.click();
    const left = Number.parseFloat(sub.style.left);
    const top = Number.parseFloat(sub.style.top);
    assert.ok(left >= 4, `submenu left ${left} must stay inside the viewport`);
    assert.ok(
      left + subBox.width <= 300 - 4,
      `submenu right ${left + subBox.width} must stay inside the viewport`
    );
    assert.ok(top >= 4, `submenu top ${top} must stay inside the viewport`);
    assert.ok(
      top + subBox.height <= 200 - 4,
      `submenu bottom ${top + subBox.height} must stay inside the viewport`
    );
    window.close();
  });

  test("菜单项图标全部是 16px 描边内联 SVG，AI 分组不含 emoji", async () => {
    const { window } = openDom();
    await postState(window, state());
    const doc = window.document;
    doc.getElementById("menu").innerHTML = "";
    rows(window)[0].dispatchEvent(
      new window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10
      })
    );
    const menu = doc.getElementById("menu");
    const icons = Array.from(
      menu.querySelectorAll(".item-icon svg, .menu-group svg")
    ) as SVGElement[];
    assert.ok(icons.length >= 3);
    for (const svg of icons) {
      assert.equal(svg.getAttribute("width"), "16");
      assert.equal(svg.getAttribute("height"), "16");
      assert.equal(svg.getAttribute("fill"), "none");
      assert.equal(svg.getAttribute("stroke"), "currentColor");
    }
    assert.ok(!/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(menu.innerHTML));
    window.close();
  });

  suite("paging", () => {
    /**
     * An observer the test can fire by hand.
     *
     * `jsdom` has no layout, so a real IntersectionObserver would never call
     * back; what these tests check is the page's own wiring — what it does when
     * the sentinel comes into view — so the observer is replaced with one
     * whose trigger the test controls. It is installed on the page's own
     * `window`, which is where the inline script looks for it.
     */
    interface IFakeObserver {
      callback: (entries: { isIntersecting: boolean }[]) => void;
      observed: any[];
    }

    function openObserved(): {
      window: any;
      posted: any[];
      observers: IFakeObserver[];
    } {
      const observers: IFakeObserver[] = [];
      const dom = openDom((window: any) => {
        window.IntersectionObserver = class {
          public readonly callback: (
            entries: {
              isIntersecting: boolean;
            }[]
          ) => void;
          public readonly observed: any[] = [];
          constructor(
            callback: (entries: { isIntersecting: boolean }[]) => void,
            _options?: unknown
          ) {
            this.callback = callback;
            observers.push(this as unknown as IFakeObserver);
          }
          observe(target: any) {
            this.observed.push(target);
          }
          disconnect() {}
          unobserve() {}
        };
      });
      return { ...dom, observers };
    }

    function fire(observer: IFakeObserver) {
      observer.callback([{ isIntersecting: true }]);
    }

    function loadsIn(posted: any[]) {
      return posted.filter(m => m.command === "loadMore").length;
    }

    test("翻页失败保留旧记录，禁止自动加载，点击重试只重复失败的操作", async () => {
      const { window, posted, observers } = openObserved();
      for (const retryAction of ["refreshSource", "loadMore", "loadAll"]) {
        await postState(
          window,
          state({
            error: "offline",
            isComplete: retryAction === "refreshSource",
            retryAction
          })
        );
        const before = posted.length;
        assert.equal(revisions(window).length, 3);
        assert.equal(
          window.document.querySelector("#loadMoreHint").textContent,
          "offline"
        );
        fire(observers[0]);
        assert.equal(posted.length, before);
        const retry = window.document.querySelector("#retry");
        assert.equal(retry.hidden, false);
        retry.click();
        retry.click();
        assert.equal(posted.length, before + 1);
        assert.equal(posted.at(-1).command, retryAction);
      }
      await postState(window, state());
      assert.equal(window.document.querySelector("#retry").hidden, true);
      window.close();
    });

    test("无匹配时不自动翻页，可清空筛选或手动继续；加载全部时取消按钮常驻", async () => {
      const { window, posted, observers } = openObserved();
      const byId = (id: string) => window.document.getElementById(id);
      await postState(window, state({ isComplete: false }));
      byId("filter").value = "missing";
      byId("filter").dispatchEvent(new window.Event("input"));
      fire(observers[0]);
      assert.strictEqual(loadsIn(posted), 0);
      assert.ok(!byId("emptyAction").hidden && !byId("loadMore").hidden);
      assert.strictEqual(byId("emptyAction").textContent, strings.clearFilter);
      byId("emptyAction").click();
      assert.strictEqual(revisions(window).length, 3);
      assert.strictEqual(byId("footer").parentElement, byId("commits"));
      byId("loadAll").click();
      await postState(
        window,
        state({ isComplete: false, loading: true, loadingAll: true })
      );
      assert.strictEqual(byId("footer").parentElement, window.document.body);
      assert.strictEqual(byId("loadAll").textContent, strings.cancelLoading);
      byId("loadAll").click();
      assert.strictEqual(posted.at(-1).command, "cancelLoadAll");
      window.close();
    });

    test("a sentinel near the list's end asks for the next page", async () => {
      const { window, posted, observers } = openObserved();
      await postState(window, state({ isComplete: false }));

      assert.equal(observers.length, 1, "the page must observe one sentinel");
      const observer = observers[0];
      assert.equal(observer.observed.length, 1);

      assert.equal(loadsIn(posted), 0);

      fire(observer);
      assert.equal(loadsIn(posted), 1, "scrolling to the end loads one page");
    });

    test("a load in flight is not requested twice", async () => {
      const { window, posted, observers } = openObserved();
      await postState(window, state({ isComplete: false }));

      const observer = observers[0];
      fire(observer);
      // A burst of intersection callbacks is exactly what a fast scroll
      // produces; each must not become another "svn log" call.
      fire(observer);
      fire(observer);

      assert.equal(
        loadsIn(posted),
        1,
        "the second callback must wait for the first page"
      );

      // Once the page has landed, the next crossing loads the next page.
      await postState(window, state({ isComplete: false, loading: false }));
      fire(observer);
      assert.equal(loadsIn(posted), 2);
    });

    test("a complete log never asks for more", async () => {
      const { window, posted, observers } = openObserved();
      await postState(window, state({ isComplete: true }));

      fire(observers[0]);

      assert.equal(
        loadsIn(posted),
        0,
        "the last page must not start another query"
      );
    });

    test("the footer states what loading means and how to get more", async () => {
      const { window } = openObserved();
      await postState(window, state({ isComplete: false }));

      const button = window.document.getElementById("loadMore");
      const loadAll = window.document.getElementById("loadAll");
      const hint = window.document.getElementById("loadMoreHint");
      assert.equal(button.hidden, false, "the manual button stays available");
      assert.equal(button.textContent, strings.loadMore);
      assert.equal(loadAll.hidden, false, "Load all sits beside it");
      assert.equal(loadAll.textContent, strings.loadAll);
      assert.equal(
        hint.textContent,
        "",
        "the footer carries no standing instructions"
      );

      await postState(window, state({ isComplete: false, loading: true }));
      assert.equal(button.disabled, true);
      assert.equal(button.textContent, strings.loadingMore);
      assert.equal(
        loadAll.hidden,
        true,
        "Load all is the same request, so it hides while one runs"
      );

      await postState(window, state({ isComplete: true }));
      assert.equal(button.hidden, true);
      assert.equal(loadAll.hidden, true);
      assert.equal(hint.textContent, strings.allLoaded);
    });

    test("Load all sends its own request, once, and only while there is more", async () => {
      const { window, posted } = openObserved();
      await postState(window, state({ isComplete: false }));

      const loadAll = window.document.getElementById("loadAll");
      loadAll.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      // A second press while the walk runs is not a second walk.
      loadAll.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

      const loadsAll = () => posted.filter(m => m.command === "loadAll").length;
      assert.equal(loadsAll(), 1);
      assert.equal(
        posted.filter(m => m.command === "loadMore").length,
        0,
        "Load all must not page one batch at a time through the UI"
      );

      // Nothing left to load: the button is gone and a press does nothing.
      await postState(window, state({ isComplete: true }));
      assert.equal(loadAll.hidden, true);
      loadAll.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      assert.equal(loadsAll(), 1);
    });

    test("appending a page keeps the list where it was read", async () => {
      const { window } = openObserved();
      await postState(window, state({ isComplete: false }));

      // jsdom has no layout: set the scroll offset by hand, the way a user
      // scrolled halfway down the loaded list.
      const commits = window.document.getElementById("commits");
      commits.scrollTop = 120;

      await postState(
        window,
        state({
          isComplete: false,
          entries: [
            ...state().entries,
            {
              revision: "8",
              author: "dave",
              date: "2026-09-01T00:00:00Z",
              message: "An older commit"
            }
          ]
        })
      );

      assert.equal(
        commits.scrollTop,
        120,
        "an appended page must not scroll the list back to the top"
      );

      // A redraw that replaces the list (a new source, a refresh) does belong
      // at the top.
      await postState(
        window,
        state({
          entries: [
            {
              revision: "30",
              author: "eve",
              date: "2026-12-12T00:00:00Z",
              message: "A commit from another source"
            }
          ]
        })
      );
      assert.equal(commits.scrollTop, 0);
    });

    test("an appended page reuses the rows already drawn", async () => {
      // Rebuilding the body on every page boundary is O(loaded) DOM work and
      // is what made "Load all" on a large history stall: 40 pages of 500
      // rebuilt ~410k rows in total. Appending must add one row per new entry
      // and keep the existing nodes — identity is what proves no rebuild.
      const { window } = openObserved();
      await postState(window, state({ isComplete: false }));

      const before = rows(window);
      assert.equal(before.length, 3);
      const firstNode = before[0];
      const lastNode = before.at(-1);

      await postState(
        window,
        state({
          isComplete: false,
          entries: [
            ...state().entries,
            {
              revision: "8",
              author: "dave",
              date: "2026-09-01T00:00:00Z",
              message: "An older commit"
            }
          ]
        })
      );

      const after = rows(window);
      assert.deepStrictEqual(
        after.map((r: any) => r.dataset.revision),
        ["12", "11", "9", "8"]
      );
      assert.strictEqual(
        after[0],
        firstNode,
        "the first row must be the same node, not a rebuilt copy"
      );
      assert.strictEqual(
        after[2],
        lastNode,
        "the previously drawn last row must survive the append"
      );
    });

    test("a new source or a filter still rebuilds the body", async () => {
      const { window } = openObserved();
      await postState(window, state({ isComplete: false }));
      const firstNode = rows(window)[0];

      // A filter narrows the list: the shape changed, so the body is rebuilt
      // and the selection falls back to the first visible row.
      const filter = window.document.getElementById("filter");
      filter.value = "widget";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));
      const filtered = rows(window);
      assert.deepStrictEqual(
        filtered.map((r: any) => r.dataset.revision),
        ["12", "11"],
        "only the messages mentioning the widget remain"
      );
      assert.notStrictEqual(
        filtered[0],
        firstNode,
        "a filtered list is a new body, not the old one truncated"
      );

      filter.value = "";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));
      assert.equal(rows(window).length, 3, "clearing the filter restores all");
    });

    test("the BASE marker survives an appended page", async () => {
      // BASE sits between r9 and r8 in the example state (baseRevision 10).
      const { window } = openObserved();
      await postState(window, state({ isComplete: false }));

      const markerText = () =>
        window.document.querySelector(".base-marker")?.textContent;
      const beforeMarker = markerText();
      assert.ok(beforeMarker, "the first page draws the BASE marker");

      await postState(
        window,
        state({
          isComplete: false,
          entries: [
            ...state().entries,
            {
              revision: "8",
              author: "dave",
              date: "2026-09-01T00:00:00Z",
              message: "An older commit"
            },
            {
              revision: "7",
              author: "dave",
              date: "2026-08-01T00:00:00Z",
              message: "Even older"
            }
          ]
        })
      );

      const markers = window.document.querySelectorAll(".base-marker");
      assert.equal(markers.length, 1, "exactly one marker after the append");
      assert.equal(
        markers[0].textContent,
        beforeMarker,
        "the marker follows the appended rows rather than duplicating"
      );
      assert.deepStrictEqual(
        rows(window).map((r: any) => r.dataset.revision),
        ["12", "11", "9", "8", "7"]
      );
      // The marker still sits above the first entry at or below BASE (r9).
      assert.equal(
        markers[0].nextElementSibling.dataset.revision,
        "9",
        "the marker must stay above the first entry at or below BASE"
      );
      assert.equal(markers[0].previousElementSibling.dataset.revision, "11");
    });

    test("a BASE at the list's end moves up when an older page arrives", async () => {
      // First page is entirely above BASE (baseRevision 5 < every revision),
      // so the marker is drawn after the last row. The next page crosses it.
      const page = (revisions: string[]) =>
        state({
          isComplete: false,
          baseRevision: 5,
          entries: revisions.map(revision => ({
            revision,
            author: "alice",
            date: "2026-10-01T00:00:00Z",
            message: "commit " + revision
          }))
        });

      const { window } = openObserved();
      await postState(window, page(["12", "11", "9"]));
      assert.equal(
        window.document.querySelectorAll(".base-marker").length,
        1,
        "the marker is drawn once"
      );
      assert.equal(
        rows(window)
          .at(-1)
          .nextElementSibling?.classList.contains("base-marker"),
        true,
        "with every loaded revision above BASE it trails the list"
      );

      await postState(window, page(["12", "11", "9", "4", "3"]));

      const markers = window.document.querySelectorAll(".base-marker");
      assert.equal(
        markers.length,
        1,
        "the old trailing marker must be removed, not duplicated"
      );
      assert.equal(
        markers[0].previousElementSibling.dataset.revision,
        "9",
        "the marker now separates the entries above BASE from those below"
      );
      assert.equal(markers[0].nextElementSibling.dataset.revision, "4");
    });

    test("a filter with no matches says so instead of claiming no log", async () => {
      const { window } = openObserved();
      await postState(window, state());

      const filter = window.document.getElementById("filter");
      filter.value = "nothing-matches-this";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));

      const placeholder = window.document.getElementById("commitsPlaceholder");
      assert.equal(placeholder.hidden, false);
      assert.equal(placeholder.textContent, strings.noMatches);
    });

    test("the filter combines author, path and date conditions", async () => {
      // 日志按日期范围、作者、路径组合查询：字段条件互相叠加，全部成立
      // 才显示，且与自由词一起使用。
      const { window } = openObserved();
      await postState(window, state());

      const filter = window.document.getElementById("filter");
      const type = (text: string) => {
        filter.value = text;
        filter.dispatchEvent(new window.Event("input", { bubbles: true }));
      };

      type("author:alice");
      assert.deepStrictEqual(revisions(window), ["12"]);

      type("author:alice author:bob");
      assert.deepStrictEqual(revisions(window), [], "two authors never match");

      type("path:widget");
      assert.deepStrictEqual(
        revisions(window),
        ["12", "11"],
        "the path is looked up in the revision's file list"
      );

      type("path:widget author:bob");
      assert.deepStrictEqual(revisions(window), ["11"], "conditions combine");

      // r12 is 2026-12-10, r11 is 2026-11-02, r9 is 2026-10-01 (UTC).
      type("date:2026-11-02");
      assert.deepStrictEqual(revisions(window), ["11"], "one exact day");

      type("date:2026-10-01..2026-11-02");
      assert.deepStrictEqual(
        revisions(window),
        ["11", "9"],
        "an inclusive range"
      );

      type("date:>=2026-11-01");
      assert.deepStrictEqual(
        revisions(window),
        ["12", "11"],
        "an open lower bound"
      );

      type("date:<=2026-10-01");
      assert.deepStrictEqual(revisions(window), ["9"], "an open upper bound");

      type("date:2026-10-01..2026-11-30 widget");
      assert.deepStrictEqual(
        revisions(window),
        ["11"],
        "a date range narrows a text search"
      );
    });

    test("the toolbar can add and remove a log source", async () => {
      const { window, posted } = openObserved();
      await postState(
        window,
        state({
          sources: [
            { key: "svn://host/repo/trunk", userAdded: false, loaded: 3 },
            { key: "svn://host/other/trunk", userAdded: true, loaded: 0 }
          ],
          activeKey: "svn://host/repo/trunk"
        })
      );

      const add = window.document.getElementById("addSource");
      const remove = window.document.getElementById("removeSource");

      // 自动列出的工作副本源不该能被删除——下一条仓库事件会把它加回来。
      assert.equal(
        remove.disabled,
        true,
        "an automatic source cannot be removed"
      );

      add.click();
      assert.ok(
        posted.some((m: any) => m.command === "addSource"),
        "the add button asks the host for its input box"
      );

      // 切到用户添加的源之后，删除按钮才可用。
      await postState(
        window,
        state({
          sources: [
            { key: "svn://host/repo/trunk", userAdded: false, loaded: 3 },
            { key: "svn://host/other/trunk", userAdded: true, loaded: 0 }
          ],
          activeKey: "svn://host/other/trunk"
        })
      );
      assert.equal(remove.disabled, false, "a user-added source is removable");

      remove.click();
      assert.ok(
        posted.some(
          (m: any) =>
            m.command === "removeSource" && m.key === "svn://host/other/trunk"
        ),
        "the remove button names the active source"
      );
    });

    test("a malformed condition degrades to a plain word", async () => {
      const { window } = openObserved();
      await postState(window, state());

      const filter = window.document.getElementById("filter");
      filter.value = "date:not-a-date";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));

      assert.deepStrictEqual(
        revisions(window),
        [],
        "the unparseable token is searched for literally, matching nothing here"
      );
      assert.equal(
        window.document.getElementById("commitsPlaceholder").textContent,
        strings.noMatches,
        "and reads as an ordinary empty result, not an error"
      );
    });
  });
});
