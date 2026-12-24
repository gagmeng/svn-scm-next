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

  const selectedResources = new Map<string, Resource>();
  for (const resource of resources) {
    selectedResources.set(
      repository.normalizeStageKey(resource.resourceUri.fsPath),
      resource
    );
  }

  const addAddedParents = (start: string) => {
    for (
      let dir = path.dirname(start);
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
      // Prefer a resource resolved live for this operation (its status query
      // may know about an added directory the cached SCM model does not yet
      // contain). Walk past non-added directories so a moved directory whose
      // intermediate subdirectory is not reported as added is still found.
      const parent =
        selectedResources.get(key) ?? repository.getResourceFromFile(dir);
      if (parent?.type !== Status.ADDED) {
        continue;
      }
      add(dir);
      if (parent.renameResourceUri) {
        add(parent.renameResourceUri.fsPath);
      }
    }
  };

  for (const resource of resources) {
    const file = resource.resourceUri.fsPath;
    add(file);
    if (resource.renameResourceUri) {
      // Renamed-added carries the old path; deleted-with-moved-to carries the
      // new path. Both ends are required by `svn commit --depth empty`.
      if (resource.type === Status.ADDED || resource.type === Status.DELETED) {
        add(resource.renameResourceUri.fsPath);
      }
    }
    addAddedParents(file);
    if (resource.type === Status.DELETED && resource.renameResourceUri) {
      addAddedParents(resource.renameResourceUri.fsPath);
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
