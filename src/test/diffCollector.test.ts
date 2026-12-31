import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { Uri } from "vscode";
import {
  collectDiff,
  collectDiffForPaths,
  decodeSegment,
  splitDiffSegments
} from "../ai/diffCollector";
import { ConstructorPolicy, Status } from "../common/types";
import { selectedCommit } from "../helpers/commitPaths";
import type { Repository } from "../repository";
import { Resource } from "../resource";
import { Svn } from "../svn";
import { Repository as SvnRepository } from "../svnRepository";
import { iconv } from "../vscodeModules";

/**
 * `svnadmin create` leaves its repository files read-only, and the newer Node
 * in VS Code 1.150 reports that as EPERM when removing the whole tree at once.
 * Clear the read-only attribute first so the temporary copy can be deleted.
 */
function makeTreeWritable(target: string) {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(target, 0o777);
    } catch {
      // Continue with the children; rmSync below reports anything left behind.
    }
    let names: string[];
    try {
      names = fs.readdirSync(target);
    } catch {
      return;
    }
    for (const name of names) {
      makeTreeWritable(path.join(target, name));
    }
  } else if (stat.isFile()) {
    try {
      fs.chmodSync(target, 0o666);
    } catch {
      // rmSync below reports the failure with the full path.
    }
  }
}

/**
 * The AI commit-message chain must not mojibake non-UTF-8 sources. These
 * tests pin the two behaviours that protect it: file sections are split on
 * the ASCII `Index: ` markers before decoding, and each section is decoded
 * with its own detected encoding.
 */
suite("diffCollector encoding", () => {
  test("splits a multi-file diff on Index: markers", () => {
    const diff = [
      "Index: a.ts",
      "===================================================================",
      "--- a.ts\t(revision 1)",
      "+++ a.ts\t(working copy)",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "Index: b.ts",
      "===================================================================",
      "--- b.ts\t(revision 2)",
      "+++ b.ts\t(working copy)",
      "@@ -1 +1 @@",
      "-foo",
      "+bar",
      ""
    ].join("\n");

    const segments = splitDiffSegments(Buffer.from(diff, "utf8"));
    assert.equal(segments.length, 2);
    assert.ok(segments[0].toString("utf8").includes("Index: a.ts"));
    assert.ok(segments[1].toString("utf8").includes("Index: b.ts"));
  });

  test("an Index: not at a line start is not a split point", () => {
    const diff = "some line mentioning Index: a.ts\n+content\n";
    const segments = splitDiffSegments(Buffer.from(diff, "utf8"));
    assert.equal(segments.length, 1);
  });

  test("a UTF-8 segment decodes as UTF-8", () => {
    const text = "Index: a.ts\n+// 中文注释\n";
    const decoded = decodeSegment(Buffer.from(text, "utf8"));
    assert.ok(decoded.includes("中文注释"), `got: ${decoded}`);
  });

  test("a GBK segment decodes as GBK instead of mojibake", () => {
    const text = "Index: legacy.c\n+// 中文注释\n";
    const gbk = Buffer.from(iconv.encode(text, "gbk"));
    const decoded = decodeSegment(gbk);
    assert.ok(
      decoded.includes("中文注释"),
      `GBK content must survive the round-trip, got: ${decoded}`
    );
  });
});

suite("AI 提交差异范围", () => {
  const root = path.resolve("wc");
  const binary = (file: string) =>
    `Index: ${file}\r\nCannot display: file marked as a binary type.\r\n`;

  test("按根目录核对完整路径，过滤发生在截断和二进制统计之前", async () => {
    const file = path.join(root, "new", "item%20.txt");
    const dir = path.dirname(file);
    const section = "Index: new/item%20.txt\r\n+已选正文\r\n";
    const props = `Index: ${dir}\r\nProperty changes on: new\r\n+目录属性\r\n`;
    const repo = {
      patchBuffer: async (files: string[]) => {
        assert.deepStrictEqual(files, [file, dir]);
        return Buffer.from(
          [
            "无法识别的前缀\n",
            "Index: item%20.txt\n+同名\n",
            "Index: new/item .txt\n+空格\n",
            "Index: other/new/item%20.txt\n+后缀\n",
            `Index: ${path.join(root, "..", "other", "new", "item%20.txt")}\n+另一工作副本\n`,
            `Index: new/secret\n+${"x".repeat(500)}\n`,
            binary("new/secret.png"),
            section,
            props,
            section,
            props
          ].join("")
        );
      }
    };
    const result = await collectDiffForPaths(
      repo,
      [file, dir, file],
      300,
      root
    );
    assert.deepStrictEqual(result, {
      diff: (section + props).replace(/\r\n/g, "\n"),
      fileCount: 2,
      skippedBinary: [],
      truncated: false
    });
  });

  test("缺工作目录时不根据绝对路径的尾部推断相对路径", async () => {
    const file = path.join(root, "new", "item.txt");
    const result = await collectDiffForPaths(
      {
        patchBuffer: async () => Buffer.from("Index: new/item.txt\n+未确认\n")
      },
      [file]
    );
    assert.strictEqual(result.diff, "");
  });

  test("暂存区按完整路径过滤，路径头和正文独立解码，忽略未受控与已忽略项", async () => {
    const relative = "新目录/选中.txt";
    const file = path.join(root, relative);
    const dir = path.dirname(file);
    const image = path.join(dir, "图标.png");
    const repository = {
      workspaceRoot: root,
      stagedChanges: {
        resourceStates: [
          new Resource(Uri.file(file), Status.ADDED),
          new Resource(Uri.file(dir), Status.ADDED),
          new Resource(Uri.file(image), Status.ADDED),
          new Resource(Uri.file(path.join(dir, "other")), Status.UNVERSIONED),
          new Resource(Uri.file(path.join(dir, "ignored")), Status.IGNORED)
        ]
      },
      patchBuffer: async (files: string[]) => {
        assert.deepStrictEqual(
          files.map(f => path.relative(root, f)),
          [file, dir, image].map(f => path.relative(root, f))
        );
        const header = `Index: ${relative}\r\n===\r\n--- ${relative}\r\n+++ ${relative}\r\n`;
        return Buffer.concat([
          iconv.encode(header, "gbk"),
          Buffer.from("@@ -0,0 +1 @@\n+中文正文\n"),
          Buffer.from(
            "Index: 新目录/other\n+未受控\nIndex: 新目录/ignored\n+忽略\n"
          ),
          iconv.encode(binary("新目录/图标.png"), "gbk"),
          Buffer.from(binary("新目录/未选.png"))
        ]);
      }
    } as unknown as Repository;
    const result = await collectDiff(repository);
    assert.strictEqual(result.fileCount, 3);
    assert.deepStrictEqual(result.skippedBinary, ["图标.png"]);
    assert.ok(result.diff.includes(`Index: ${relative}\n`));
    assert.ok(result.diff.includes(`+++ ${relative}\n`));
    assert.ok(result.diff.includes("+中文正文"));
    assert.doesNotMatch(result.diff, /未受控|忽略|未选/);
  });

  test("真实 SVN 新增父目录只保留自身属性和选中文件，普通补丁仍可递归", async function () {
    this.timeout(30000);
    // 放在系统临时目录：工作区内的临时目录会被宿主文件监视器持有句柄，导致清理失败。
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "svn-ai-diff-"));
    try {
      const server = path.join(temp, "repo");
      const wc = path.join(temp, "wc");
      execFileSync("svnadmin", ["create", server]);
      execFileSync("svn", ["checkout", pathToFileURL(server).href, wc]);
      const svn = (...args: string[]) => execFileSync("svn", args, { cwd: wc });
      const dir = path.join(wc, "new files");
      const file = path.join(dir, "item @%20#.txt");
      const nested = path.join(dir, "other", "new files");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(file, "selected-body\n");
      fs.writeFileSync(path.join(nested, path.basename(file)), "secret-body\n");
      fs.writeFileSync(path.join(dir, "sibling.txt"), "sibling-body\n");
      svn("add", dir);
      svn("propset", "flag", "own-prop", dir);
      svn("propset", "flag", "secret-prop", nested);
      const repository = await new SvnRepository(
        new Svn({
          svnPath: "svn",
          version: svn("--version", "--quiet").toString().trim()
        }),
        wc,
        wc,
        ConstructorPolicy.LateInit
      );
      const parent = new Resource(Uri.file(dir), Status.ADDED);
      const selected = new Resource(Uri.file(file), Status.ADDED);
      const plan = selectedCommit(
        {
          root: wc,
          workspaceRoot: wc,
          normalizeStageKey: (name: string) => name,
          getResourceFromFile: (name: string) =>
            name === parent.resourceUri.fsPath ? parent : undefined
        } as unknown as Repository,
        [selected]
      );
      assert.deepStrictEqual(plan.paths, [
        selected.resourceUri.fsPath,
        parent.resourceUri.fsPath
      ]);
      const ordinary = await repository.patchBuffer([dir]);
      assert.ok(ordinary.includes("secret-body"));
      const { diff } = await collectDiffForPaths(repository, plan.paths);
      assert.strictEqual(diff.match(/^\+selected-body$/gm)?.length, 1);
      assert.strictEqual(diff.match(/^\+own-prop$/gm)?.length, 1);
      assert.doesNotMatch(diff, /sibling|secret|other/);
      const onlyDir = await collectDiffForPaths(repository, [dir]);
      assert.match(onlyDir.diff, /\+own-prop/);
      assert.doesNotMatch(onlyDir.diff, /body|sibling|secret|other|item/);
    } finally {
      makeTreeWritable(temp);
      fs.rmSync(temp, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100
      });
    }
  });
});
