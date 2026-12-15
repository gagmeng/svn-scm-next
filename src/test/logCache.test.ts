import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { ISvnLogEntry } from "../common/types";
import {
  LOG_CACHE_VERSION,
  logCacheFileName,
  mergeFreshPage,
  storedPageMatches
} from "../historyView/logCacheStore";
import { LogPageStorage } from "../historyView/logPageStorage";

function entry(revision: string, msg = `commit ${revision}`): ISvnLogEntry {
  return {
    revision,
    author: "alice",
    date: "2026-12-10T12:00:00Z",
    msg,
    paths: []
  };
}

const revisionsOf = (entries: ISvnLogEntry[]) =>
  entries.map(item => item.revision);

suite("Log page cache", () => {
  test("a fresh page goes on top and overlapping stored rows are dropped", () => {
    // 上次会话读到 r8；这次打开仓库，首页覆盖 r12..r9。
    const stored = ["8", "7", "6"].map(r => entry(r));
    const fresh = ["12", "11", "10", "9"].map(r => entry(r));

    assert.deepStrictEqual(
      revisionsOf(mergeFreshPage(stored, fresh)),
      ["12", "11", "10", "9", "8", "7", "6"],
      "fresh on top, stored continues below without a gap or a duplicate"
    );
  });

  test("new commits since the last session simply extend the top", () => {
    const stored = ["10", "9", "8"].map(r => entry(r));
    const fresh = ["13", "12", "11"].map(r => entry(r));

    assert.deepStrictEqual(revisionsOf(mergeFreshPage(stored, fresh)), [
      "13",
      "12",
      "11",
      "10",
      "9",
      "8"
    ]);
  });

  test("an unchanged repository keeps exactly one copy of each revision", () => {
    const stored = ["12", "11", "10"].map(r => entry(r));
    const fresh = ["12", "11", "10"].map(r => entry(r));

    const merged = mergeFreshPage(stored, fresh);
    assert.deepStrictEqual(revisionsOf(merged), ["12", "11", "10"]);
    assert.deepStrictEqual(
      merged,
      fresh,
      "the freshly fetched entries are the ones kept"
    );
  });

  test("stored rows entirely inside the fresh window are dropped", () => {
    const stored = ["11", "10", "9"].map(r => entry(r));
    const fresh = ["14", "13", "12", "11", "10", "9"].map(r => entry(r));

    assert.deepStrictEqual(revisionsOf(mergeFreshPage(stored, fresh)), [
      "14",
      "13",
      "12",
      "11",
      "10",
      "9"
    ]);
  });

  test("a fresh page that stops above the stored rows discards them", () => {
    // 首页到 r9 就停了，磁盘页从 r8 开始：中间没有缺口，接得上。
    const stored = ["8", "7", "6"].map(r => entry(r));
    const fresh = ["12", "11", "10", "9"].map(r => entry(r));
    assert.deepStrictEqual(
      revisionsOf(mergeFreshPage(stored, fresh)),
      ["12", "11", "10", "9", "8", "7", "6"],
      "touching slices join into one run"
    );
  });

  test("a gap between the fresh page and the stored rows drops the stored ones", () => {
    // 首页只到 r9，磁盘页最新是 r12 以上不可能，但 首页到 r9、磁盘页从 r6
    // 开始就说明 r7、r8 没人取过。保留磁盘页会把缺口画成连续历史，下一次
    // 翻页又从最旧一行往下取，缺口就再也补不回来了。
    const stored = ["6", "5"].map(r => entry(r));
    const fresh = ["9", "8"].map(r => entry(r));
    assert.deepStrictEqual(
      revisionsOf(mergeFreshPage(stored, fresh)),
      ["9", "8"],
      "a gap is not drawn as continuous history"
    );
  });

  test("an empty fresh page leaves the stored rows alone", () => {
    const stored = ["3", "2", "1"].map(r => entry(r));
    assert.deepStrictEqual(revisionsOf(mergeFreshPage(stored, [])), [
      "3",
      "2",
      "1"
    ]);
  });

  test("a stored page only applies to the same starting revision", () => {
    const stored = {
      entries: [entry("3")],
      commitFrom: "HEAD",
      isComplete: false,
      savedAt: 1
    };

    assert.equal(storedPageMatches(stored, "HEAD"), true);
    assert.equal(
      storedPageMatches(stored, "100"),
      false,
      "the same source started at r100 is a different log"
    );
    assert.equal(storedPageMatches(undefined, "HEAD"), false);
  });

  test("cache file names are derived from a hash", () => {
    assert.equal(logCacheFileName("abc"), "log-abc.json");
  });

  test("the store round-trips pages through disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "svn-log-cache-"));
    try {
      const writer = new LogPageStorage(dir);
      await writer.load();
      writer.put(
        "https://svn.example.com/repo/trunk",
        "HEAD",
        [entry("12"), entry("11")],
        false
      );
      await writer.flush();

      const reader = new LogPageStorage(dir);
      await reader.load();
      const page = reader.get("https://svn.example.com/repo/trunk");

      assert.ok(page, "the page should have been restored");
      assert.deepStrictEqual(revisionsOf(page!.entries), ["12", "11"]);
      assert.equal(page!.commitFrom, "HEAD");
      assert.equal(page!.isComplete, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("storing an empty page removes the source instead", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "svn-log-cache-"));
    try {
      const store = new LogPageStorage(dir);
      await store.load();
      store.put("svn://host/repo", "HEAD", [entry("3")], false);
      assert.ok(store.get("svn://host/repo"));
      store.put("svn://host/repo", "HEAD", [], false);
      assert.equal(
        store.get("svn://host/repo"),
        undefined,
        "a source with nothing loaded has nothing worth remembering"
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a corrupt or older store is ignored rather than thrown", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "svn-log-cache-"));
    try {
      await fs.writeFile(
        path.join(dir, logCacheFileName("pages")),
        `{"version":${LOG_CACHE_VERSION - 1},"pages":{"k":{"entries":[]}}}`,
        "utf8"
      );
      const store = new LogPageStorage(dir);
      await store.load();
      assert.equal(store.get("k"), undefined, "an older layout is discarded");

      await fs.writeFile(
        path.join(dir, logCacheFileName("pages")),
        "this is not json",
        "utf8"
      );
      const broken = new LogPageStorage(dir);
      await broken.load();
      assert.equal(broken.get("anything"), undefined);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("a store without a directory is a working no-op", async () => {
    const store = new LogPageStorage(undefined);
    await store.load();
    store.put("svn://host/repo", "HEAD", [entry("1")], true);
    await store.flush();
    assert.equal(store.get("svn://host/repo"), undefined);
  });
});
