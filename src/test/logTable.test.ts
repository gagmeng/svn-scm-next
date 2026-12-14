import * as assert from "assert";
import {
  getLogTableStrings,
  renderLogTableHtml
} from "../historyView/logTableHtml";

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
      cspSource: "vscode-resource:",
      strings
    });
  }

  test("renders a complete document with the nonce on style and script", () => {
    const html = render();

    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.ok(html.trim().endsWith("</html>"));

    // One inline style block and one inline script, both nonce-gated: the CSP
    // allows nothing else, so a missing nonce is a blank view.
    const scriptTags = html.match(/<script[^>]*>/g) ?? [];
    assert.equal(scriptTags.length, 1);
    assert.match(scriptTags[0] as string, /nonce="nonce123"/);

    const styleTags = html.match(/<style[^>]*>/g) ?? [];
    assert.equal(styleTags.length, 1);
    assert.match(styleTags[0] as string, /nonce="nonce123"/);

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
    const html = render();

    // Auto layout, so the message column is sized by its content rather than
    // by a guessed fixed width.
    assert.match(html, /table-layout:\s*auto/);

    // The message wraps at the width of its column, not at a fixed cap: a
    // 70ch cap left a message wrapped mid-column with a dead stretch of blank
    // space beside it, because the column itself was wider than the cap. So
    // the message block has no max-width, and the cell is the one that sizes.
    assert.match(html, /\.clamp-message\s*\{[^}]*white-space:\s*normal/);
    assert.ok(
      !/\.clamp-message\s*\{[^}]*max-width/.test(html),
      "the message block must not cap its own width"
    );

    // The author is bounded, so one long account name cannot widen its column.
    assert.match(html, /\.clamp-author\s*\{[^}]*max-width/);

    // The date never wraps — a date broken over five lines is what a blanket
    // `white-space: normal` produced.
    assert.match(html, /tbody td\.cell-date\s*\{[^}]*white-space:\s*nowrap/);

    // The author column is content-sized but bounded, so one long account
    // name cannot take width from the message.
    assert.match(html, /tbody td\.cell-author\s*\{[^}]*width:\s*1%/);
    assert.match(html, /\.clamp-author\s*\{[^}]*max-width:\s*24ch/);
  });

  test("escapes the strings it interpolates into markup", () => {
    const hostile = {
      ...strings,
      title: '"><img src=x onerror="alert(1)">',
      message: "</style><script>alert(1)</script>"
    };

    const html = renderLogTableHtml({
      nonce: "n",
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
          date: "2026-12-10T09:30:00Z",
          message: "Fix the widget\nsecond line"
        },
        {
          revision: "11",
          author: "bob",
          date: "2026-11-02T18:05:00Z",
          message: "Add the widget"
        },
        {
          revision: "9",
          author: "carol",
          date: "2026-10-01T07:00:00Z",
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
  });
});
