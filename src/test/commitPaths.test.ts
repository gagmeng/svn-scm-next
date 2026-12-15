import * as assert from "assert";
import { Uri } from "vscode";
import { Status } from "../common/types";
import { collectCommitPaths, stagedCommit } from "../helpers/commitPaths";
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
      async commitFiles(_message: string, paths: string[]) {
        assert.deepStrictEqual(paths, collectCommitPaths(lookup, [first]));
        if (failed) throw new Error("failed");
        return "OK";
      },
      saveStagedUris() {},
      async updateModelState() {}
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
