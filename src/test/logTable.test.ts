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
    assert.ok(block(".clamp-message").includes("overflow-wrap:anywhere"));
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
    assert.equal(
      cells[1].textContent,
      "Fix the widget\nsecond line",
      "the whole message is rendered; the column wraps it"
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
    assert.match(stats.title, /12 lines added/);
    assert.match(file.getAttribute("aria-label"), /5 lines modified/);

    const total = window.document.querySelector("#filesTotal .stats");
    assert.ok(total, "the header carries the selected commit's total");
    assert.equal(total.querySelector(".stat-add").textContent, "+12");
    assert.equal(total.querySelector(".stat-del").textContent, "−3");
    assert.equal(total.querySelector(".stat-mod").textContent, "~5");
  });

  test("shows a placeholder while counting and a dash when unavailable", async () => {
    const { window } = openDom();
    await postState(window, state());

    let file = window.document.querySelector("#filesBody .file-row") as any;
    assert.ok(file.querySelector(".stats-pending"), "pending placeholder");
    assert.equal(file.querySelector(".stats-pending").textContent, "…");
    assert.ok(
      window.document.querySelector("#filesTotal .stats-pending"),
      "header placeholder while pending"
    );

    await postState(window, state({ stats: { "12": null } }));
    file = window.document.querySelector("#filesBody .file-row") as any;
    const stats = file.querySelector(".stats");
    assert.ok(stats.classList.contains("stats-empty"));
    assert.equal(stats.textContent, "—");
    assert.equal(stats.title, strings.statsUnavailable);
    assert.equal(window.document.querySelector("#filesTotal .stats"), null);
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
