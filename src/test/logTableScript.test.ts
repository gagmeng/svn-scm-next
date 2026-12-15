import * as assert from "assert";
import { JSDOM } from "jsdom";
import {
  getLogTableStrings,
  renderLogTableHtml
} from "../historyView/logTableHtml";

/**
 * The webview script (`media/log-table.js`) runs against a live DOM, which
 * jsdom can provide without a real webview. These tests drive the script
 * with synthetic state messages and assert on the resulting DOM — in
 * particular the virtualized window for large histories, which no other
 * test layer can observe.
 */
suite("Log table script (jsdom)", () => {
  const strings = getLogTableStrings();

  function boot(entries: Array<Record<string, unknown>>) {
    const html = renderLogTableHtml({
      nonce: "nonce123",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "vscode-resource:",
      strings
    });
    const dom = new JSDOM(html, { runScripts: "outside-only" });
    const { window } = dom;

    // Browser surface jsdom lacks; the script tolerates cheap stand-ins.
    (window as any).acquireVsCodeApi = () => ({
      postMessage: () => undefined,
      getState: () => undefined,
      setState: () => undefined
    });
    (window as any).requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    (window.Element.prototype as any).scrollIntoView = () => undefined;

    const { readFileSync } = require("fs");
    const { join } = require("path");
    const scriptText = readFileSync(
      join(__dirname, "..", "..", "media", "log-table.js"),
      "utf8"
    ).replace("__SVN_LOG_TABLE_STRINGS__", JSON.stringify(strings));
    window.eval(scriptText);

    const state = {
      sources: [{ key: "wc", label: "working copy" }],
      activeKey: "wc",
      entries,
      paths: {},
      baseRevision: undefined,
      isComplete: true,
      loading: false,
      error: undefined
    };
    window.dispatchEvent(
      new window.MessageEvent("message", {
        data: { command: "state", state }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any)
    );
    return { window, document: window.document };
  }

  function entry(revision: number) {
    return {
      revision: String(revision),
      author: "dev",
      date: "2026-01-01T00:00:00.000Z",
      message: `commit ${revision}`
    };
  }

  test("small history renders every row into the DOM", () => {
    const { document } = boot([entry(3), entry(2), entry(1)]);
    const rows = document.querySelectorAll("#commitsBody tr[data-revision]");
    assert.strictEqual(rows.length, 3);
    assert.strictEqual(
      document.querySelectorAll("#commitsBody tr.vspace").length,
      0
    );
  });

  test("large history mounts only a window plus spacers", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => entry(2000 - i));
    const { document } = boot(entries);

    const rows = document.querySelectorAll("#commitsBody tr[data-revision]");
    const spacers = document.querySelectorAll("#commitsBody tr.vspace");

    // Window size is viewport-driven (~400px/26px + overscan ≈ 45 rows) —
    // nowhere near the full 2000.
    assert.ok(
      rows.length < 200,
      `expected a small window, got ${rows.length} rows`
    );
    assert.ok(spacers.length >= 1, "expected spacer rows preserving height");

    // The first window covers the top of the list.
    assert.strictEqual(rows[0].getAttribute("data-revision"), "2000");
  });

  test("keyboard End in virtual mode selects the last data row", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => entry(2000 - i));
    const { document, window } = boot(entries);

    const commits = document.getElementById("commits")!;
    commits.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "End", bubbles: true })
    );

    const selected = document.querySelector(
      "#commitsBody tr[data-revision].selected"
    );
    assert.ok(selected, "a row must be selected");
    assert.strictEqual(selected!.getAttribute("data-revision"), "1");
  });

  test("filter text narrows a virtualized list back to full rendering", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => entry(2000 - i));
    const { document, window } = boot(entries);

    const filter = document.getElementById("filter") as HTMLInputElement;
    filter.value = "commit 1999";
    filter.dispatchEvent(new window.Event("input", { bubbles: true }));

    const rows = document.querySelectorAll("#commitsBody tr[data-revision]");
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(
      document.querySelectorAll("#commitsBody tr.vspace").length,
      0
    );
  });

  test("empty filter after virtualization resets virtual state and keyboard navigation", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => entry(2000 - i));
    const { document, window } = boot(entries);

    const filter = document.getElementById("filter") as HTMLInputElement;
    filter.value = "no such commit";
    filter.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.strictEqual(
      document.querySelectorAll("#commitsBody tr[data-revision]").length,
      0
    );

    // Keyboard navigation on the filtered-empty view must not resurrect the
    // stale virtual rows or select a hidden revision.
    const commits = document.getElementById("commits")!;
    commits.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "End", bubbles: true })
    );
    assert.strictEqual(
      document.querySelectorAll("#commitsBody tr[data-revision]").length,
      0
    );
    assert.strictEqual(
      document.querySelector("#commitsBody tr.selected"),
      null
    );
  });

  test("virtualized spacer heights include the BASE marker", () => {
    const entries = Array.from({ length: 2000 }, (_, i) => entry(2000 - i));
    const html = renderLogTableHtml({
      nonce: "nonce123",
      styleUri: "vscode-resource:/log-table.css",
      cspSource: "vscode-resource:",
      strings
    });
    const dom = new JSDOM(html, { runScripts: "outside-only" });
    const { window } = dom;
    (window as any).acquireVsCodeApi = () => ({
      postMessage: () => undefined,
      getState: () => undefined,
      setState: () => undefined
    });
    (window as any).requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    (window.Element.prototype as any).scrollIntoView = () => undefined;
    const { readFileSync } = require("fs");
    const { join } = require("path");
    const scriptText = readFileSync(
      join(__dirname, "..", "..", "media", "log-table.js"),
      "utf8"
    ).replace("__SVN_LOG_TABLE_STRINGS__", JSON.stringify(strings));
    window.eval(scriptText);
    window.dispatchEvent(
      new window.MessageEvent("message", {
        data: {
          command: "state",
          state: {
            sources: [{ key: "wc", label: "working copy" }],
            activeKey: "wc",
            entries,
            paths: {},
            baseRevision: 1000,
            isComplete: true,
            loading: false,
            error: undefined
          }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any)
    );
    const document = window.document;
    const spacers = document.querySelectorAll("#commitsBody tr.vspace");
    assert.ok(spacers.length >= 1, "expected a bottom spacer");
    const bottom = spacers[spacers.length - 1].querySelector(
      "td"
    ) as HTMLElement;
    const height = parseFloat(bottom.style.height);
    // 2000 rows, window mounts 46 rows (400/26 + 30); the BASE marker sits
    // below the window and is included in the bottom spacer.
    assert.strictEqual(height, (2000 - 46) * 26 + 24);
  });
});
