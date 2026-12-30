import * as assert from "assert";
import { l10n, Uri, WebviewPanel, window } from "vscode";
import { JSDOM } from "jsdom";
import { commitGroups } from "../commands/commit";
import { configuration } from "../helpers/configuration";
import { PropStatus, Status } from "../common/types";
import {
  collectCommitPaths,
  selectedCommit,
  stagedCommit
} from "../helpers/commitPaths";
import type { Repository } from "../repository";
import { Resource } from "../resource";

suite("提交路径与暂存选择", () => {
  const root = Uri.file(process.platform === "win32" ? "C:\\wc" : "/wc");
  const uri = (...parts: string[]) => Uri.joinPath(root, ...parts);
  const first = new Resource(
    uri("new", "nested", "after.txt"),
    Status.ADDED,
    uri("before.txt")
  );
  const second = new Resource(uri("new", "nested", "file.txt"), Status.ADDED);
  const parent = new Resource(uri("new"), Status.ADDED);
  const nested = new Resource(uri("new", "nested"), Status.ADDED);
  const lookup = {
    root: root.fsPath,
    getResourceFromFile(value: string | Uri) {
      const target = value instanceof Uri ? value.fsPath : value;
      return [parent, nested].find(r => r.resourceUri.fsPath === target);
    },
    normalizeStageKey(fsPath: string) {
      return process.platform === "win32" ? fsPath.toLowerCase() : fsPath;
    }
  };

  test("跨目录移动包括原路径和所有新增父目录，不包含同级文件", () => {
    assert.deepStrictEqual(collectCommitPaths(lookup, [first]), [
      first.resourceUri.fsPath,
      uri("before.txt").fsPath,
      nested.resourceUri.fsPath,
      parent.resourceUri.fsPath
    ]);
  });

  test("多选与父目录重叠时去重，普通修改不扩展范围", () => {
    const changed = new Resource(uri("other.txt"), Status.MODIFIED);
    assert.deepStrictEqual(
      collectCommitPaths(lookup, [second, second, parent, changed]),
      [second, nested, parent, changed].map(r => r.resourceUri.fsPath)
    );
  });

  test("移动两端与新增父目录的说明来自同一次选择，未知端不推断状态", async () => {
    const source = uri("before.txt");
    const sent: string[][] = [];
    const repo = {
      ...lookup,
      workspaceRoot: lookup.root,
      async commitFiles(_message: string, paths: string[]) {
        sent.push([...paths]);
        paths.pop(); // SVN adapters must never mutate a subsequent retry.
        return "ok";
      }
    } as unknown as Repository;
    const group = selectedCommit(repo, [first]);
    const info = group.details!;
    assert.deepStrictEqual(info.get(first.resourceUri.fsPath)?.move, {
      from: source.fsPath
    });
    assert.deepStrictEqual(info.get(source.fsPath), {
      move: { to: first.resourceUri.fsPath }
    });
    for (const dir of [nested, parent]) {
      assert.equal(info.get(dir.resourceUri.fsPath)?.addedParent, true);
      assert.equal(info.get(dir.resourceUri.fsPath)?.status?.letter, "A");
    }
    assert.deepStrictEqual([...info.keys()], group.paths);
    await group.commit("test");
    await group.commit("test");
    assert.deepStrictEqual(sent, [group.paths, group.paths]);

    const deleted = new Resource(source, Status.DELETED, first.resourceUri);
    const reverse = selectedCommit(repo, [deleted]);
    assert.deepStrictEqual(reverse.paths, [
      source.fsPath,
      first.resourceUri.fsPath,
      nested.resourceUri.fsPath,
      parent.resourceUri.fsPath
    ]);
    assert.equal(reverse.details!.get(source.fsPath)?.status?.letter, "D");
    assert.equal(
      reverse.details!.get(first.resourceUri.fsPath)?.status,
      undefined
    );
  });

  test("目录属性和树冲突按本地状态标注，远端状态不冒充本地变更", () => {
    const repo = {
      ...lookup,
      workspaceRoot: lookup.root
    } as unknown as Repository;
    const group = selectedCommit(repo, [
      new Resource(
        uri("property"),
        Status.NORMAL,
        undefined,
        PropStatus.MODIFIED
      ),
      new Resource(
        uri("conflict"),
        Status.NORMAL,
        undefined,
        undefined,
        false,
        "tree"
      ),
      new Resource(uri("remote"), Status.MODIFIED, undefined, undefined, true)
    ]);
    assert.deepStrictEqual(
      group.paths.map(file => group.details!.get(file)?.status?.letter),
      ["M", "C", undefined]
    );
  });

  test("SCM 模板面板、实际参数和暂存清理使用同一次选择，快捷命令不重入", async () => {
    const originalGet = configuration.get;
    const originalPanel = window.createWebviewPanel;
    const originalInfo = window.showInformationMessage;
    const selected = [first];
    const sent: string[][] = [];
    const repo = {
      ...lookup,
      workspaceRoot: lookup.root,
      inputBox: { value: "" },
      stagedChanges: { resourceStates: selected },
      stagedUris: new Set<string>(),
      async commitFiles(_message: string, paths: string[]) {
        sent.push(paths);
        this.inputBox.value = "正在编辑的下一条草稿";
        return "ok";
      }
    };
    const run = () =>
      commitGroups([stagedCommit(repo as unknown as Repository)], "quick");
    let dispose = () => {};
    let receive!: (event: unknown) => Promise<void>;
    let show!: (html: string) => void;
    const shown = new Promise<string>(resolve => {
      show = resolve;
    });
    let panelCount = 0;
    try {
      configuration.get = <T>(section: string, fallback?: T) =>
        (section === "commit.template" ? "review template" : fallback) as T;
      window.showInformationMessage = async () => undefined;
      window.createWebviewPanel = () => {
        panelCount++;
        return {
          onDidDispose(fn: () => void) {
            dispose = fn;
          },
          dispose() {
            dispose();
          },
          onDidChangeViewState() {},
          webview: {
            cspSource: "vscode-resource:",
            asWebviewUri: (uri: Uri) => uri,
            onDidReceiveMessage(fn: typeof receive) {
              receive = fn;
            },
            set html(value: string) {
              show(value);
            }
          }
        } as unknown as WebviewPanel;
      };
      const pending = run();
      const { window: page } = new JSDOM(await shown);
      const reviewed = Array.from(
        page.document.querySelectorAll("li"),
        li => li.title
      );
      assert.deepStrictEqual(reviewed, collectCommitPaths(lookup, [first]));
      selected.push(second);
      await run();
      assert.equal(panelCount, 1);
      await receive({ command: "commit", message: "reviewed" });
      await receive({ command: "commit", message: "duplicate" });
      await pending;
      assert.deepStrictEqual(sent, [reviewed]);
      assert.equal(repo.inputBox.value, "正在编辑的下一条草稿");
      page.close();

      // A non-empty SCM draft still commits directly, without a panel.
      await run();
      assert.equal(panelCount, 1);
      assert.deepStrictEqual(sent[1], collectCommitPaths(lookup, selected));
    } finally {
      dispose();
      configuration.get = originalGet;
      window.createWebviewPanel = originalPanel;
      window.showInformationMessage = originalInfo;
    }
  });

  test("未生成修订时提示无变更，保留暂存和说明", async () => {
    const originalInfo = window.showInformationMessage;
    const infos: string[] = [];
    const key = lookup.normalizeStageKey(first.resourceUri.fsPath);
    const repo = {
      ...lookup,
      workspaceRoot: lookup.root,
      inputBox: { value: "继续编辑" },
      stagedUris: new Set([key]),
      stagedChanges: { resourceStates: [first] },
      async commitFiles() {
        return "";
      }
    };
    try {
      window.showInformationMessage = async (message: string) => {
        infos.push(message);
        return undefined;
      };
      await commitGroups(
        [stagedCommit(repo as unknown as Repository)],
        "quick"
      );
      assert.deepStrictEqual([...repo.stagedUris], [key]);
      assert.equal(repo.inputBox.value, "继续编辑");
      assert.deepStrictEqual(infos, [
        l10n.t("There are no changes to commit.")
      ]);
    } finally {
      window.showInformationMessage = originalInfo;
    }
  });

  test("预览后新增的暂存项不提交；失败不清理，成功只清理原选择", async () => {
    let failed = true;
    const stagedUris = new Set(
      [first, second].map(r => lookup.normalizeStageKey(r.resourceUri.fsPath))
    );
    const resourceStates = [first];
    const repo = {
      ...lookup,
      workspaceRoot: lookup.root,
      stagedUris,
      stagedChanges: { resourceStates },
      async commitFiles(
        _message: string,
        paths: string[],
        onCommitted: () => void
      ) {
        assert.deepStrictEqual(paths, collectCommitPaths(lookup, [first]));
        if (failed) throw new Error("failed");
        onCommitted();
        return "OK";
      },
      saveStagedUris() {}
    };
    const group = stagedCommit(repo as unknown as Repository);
    resourceStates.push(second);
    await assert.rejects(group.commit("test"), /failed/);
    assert.equal(stagedUris.size, 2);
    failed = false;
    await group.commit("test");
    assert.deepStrictEqual(
      [...stagedUris],
      [lookup.normalizeStageKey(second.resourceUri.fsPath)]
    );
  });
});
