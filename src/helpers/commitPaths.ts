import * as path from "path";
import { Status } from "../common/types";
import type { Repository } from "../repository";
import type { Resource } from "../resource";
import { isDescendant } from "../util";

export interface CommitGroup {
  readonly root: string;
  readonly paths: string[];
}

// SVN 使用 --depth empty，必须显式提交移动的两端和新增的父目录，不能递归选中同级文件。
export function collectCommitPaths(
  repository: Pick<
    Repository,
    "root" | "getResourceFromFile" | "normalizeStageKey"
  >,
  resources: readonly Resource[]
): string[] {
  const paths = new Map<string, string>();
  const visited = new Set<string>();
  const add = (file: string) => {
    const key = repository.normalizeStageKey(file);
    if (!paths.has(key)) {
      paths.set(key, file);
    }
  };

  for (const resource of resources) {
    const file = resource.resourceUri.fsPath;
    add(file);
    if (resource.type === Status.ADDED && resource.renameResourceUri) {
      add(resource.renameResourceUri.fsPath);
    }
    for (
      let dir = path.dirname(file);
      isDescendant(repository.root, dir);
      dir = path.dirname(dir)
    ) {
      const key = repository.normalizeStageKey(dir);
      if (
        visited.has(key) ||
        key === repository.normalizeStageKey(repository.root)
      ) {
        break;
      }
      visited.add(key);
      const parent = repository.getResourceFromFile(dir);
      if (parent?.type !== Status.ADDED) {
        break;
      }
      add(dir);
      if (parent.renameResourceUri) {
        add(parent.renameResourceUri.fsPath);
      }
    }
  }
  return [...paths.values()];
}

// 输入说明时可能继续暂存；预览、提交和清理必须针对同一份选择。
export function stagedCommit(repository: Repository) {
  const selected = [...repository.stagedChanges.resourceStates];
  const paths = collectCommitPaths(repository, selected);
  return {
    root: repository.workspaceRoot,
    paths,
    async commit(message: string) {
      const result = await repository.commitFiles(message, paths);
      // commitFiles 已刷新工作副本，通常不再需要发起第二次状态查询。
      let changed = false;
      for (const state of selected) {
        const key = repository.normalizeStageKey(state.resourceUri.fsPath);
        if (repository.stagedUris.delete(key)) {
          changed = true;
        }
      }
      if (changed) {
        repository.saveStagedUris();
        await repository.updateModelState();
      }
      return result;
    }
  };
}
