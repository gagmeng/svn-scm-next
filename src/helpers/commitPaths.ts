import * as path from "path";
import { l10n } from "vscode";
import { PropStatus, Status } from "../common/types";
import type { Repository } from "../repository";
import type { Resource } from "../resource";
import { isDescendant } from "../util";

export interface CommitPathInfo {
  status?: { letter: string; label: string };
  move?: { from: string } | { to: string };
  addedParent?: boolean;
}

export interface CommitGroup {
  readonly root: string;
  readonly paths: readonly string[];
  readonly staged?: boolean;
  readonly details?: ReadonlyMap<string, CommitPathInfo>;
}

export interface PlannedCommit extends CommitGroup {
  readonly repository: Repository;
  commit(message: string): Promise<string>;
}

type ResourceLookup = Pick<
  Repository,
  "root" | "getResourceFromFile" | "normalizeStageKey"
>;

function snapshotStatus(resource: Resource): CommitPathInfo["status"] {
  if (resource.remote) return;
  if (resource.conflictKind === "tree") {
    return { letter: "C", label: l10n.t("Tree conflict") };
  }
  if (resource.props === PropStatus.CONFLICTED) {
    return { letter: "C", label: l10n.t("Property conflict") };
  }
  if (resource.letter) {
    return { letter: resource.letter, label: resource.decorations.tooltip! };
  }
  if (resource.props === PropStatus.MODIFIED) {
    return { letter: "M", label: l10n.t("Properties modified") };
  }
  return undefined;
}

// --depth empty requires both ends of moves and added ancestors, but not
// siblings. Build the annotations in that same pass; do not rescan after the
// dialog opens, or infer a missing status from the other end of a move.
function collectSnapshot(
  repository: ResourceLookup,
  resources: readonly Resource[]
) {
  const keyOf = (file: string) => repository.normalizeStageKey(file);
  const selected = new Map(
    resources.map(r => [keyOf(r.resourceUri.fsPath), r])
  );
  const paths = new Map<string, string>();
  const details = new Map<string, CommitPathInfo>();
  const add = (file: string, resource?: Resource): CommitPathInfo => {
    const key = keyOf(file);
    const existing = paths.get(key);
    if (existing !== undefined) return details.get(existing)!;
    paths.set(key, file);
    const info: CommitPathInfo = {};
    const known = selected.get(key) ?? resource;
    if (known) info.status = snapshotStatus(known);
    details.set(file, info);
    return info;
  };

  const addResource = (
    resource: Resource,
    file = resource.resourceUri.fsPath
  ) => {
    const info = add(file, resource);
    const other = resource.renameResourceUri?.fsPath;
    if (other && resource.type === Status.ADDED) {
      info.move = { from: other };
      add(other).move = { to: file };
    } else if (other && resource.type === Status.DELETED) {
      info.move = { to: other };
      add(other).move = { from: file };
    }
    return info;
  };

  const visited = new Set([keyOf(repository.root)]);
  const addAddedParents = (start: string) => {
    for (
      let dir = path.dirname(start);
      isDescendant(repository.root, dir);
      dir = path.dirname(dir)
    ) {
      const key = keyOf(dir);
      if (visited.has(key)) break;
      visited.add(key);
      // A live Explorer status takes precedence over the cached SCM model.
      // A moved ancestor can sit above an unchanged intermediate directory.
      const parent = selected.get(key) ?? repository.getResourceFromFile(dir);
      if (parent?.type === Status.ADDED) {
        addResource(parent, dir).addedParent = true;
      }
    }
  };

  for (const resource of resources) {
    addResource(resource);
    addAddedParents(resource.resourceUri.fsPath);
    if (resource.type === Status.DELETED && resource.renameResourceUri) {
      addAddedParents(resource.renameResourceUri.fsPath);
    }
  }
  return { paths: [...paths.values()], details };
}

export function collectCommitPaths(
  repository: ResourceLookup,
  resources: readonly Resource[]
): string[] {
  return collectSnapshot(repository, resources).paths;
}

export function selectedCommit(
  repository: Repository,
  resources: readonly Resource[]
): PlannedCommit {
  const { paths, details } = collectSnapshot(repository, resources);
  return {
    repository,
    root: repository.workspaceRoot,
    paths: Object.freeze(paths),
    details,
    commit: message => repository.commitFiles(message, [...paths])
  };
}

// Staging can change while the message is edited. Only clear this snapshot.
export function stagedCommit(repository: Repository): PlannedCommit {
  const selected = [...repository.stagedChanges.resourceStates];
  const group = selectedCommit(repository, selected);
  return {
    ...group,
    staged: true,
    async commit(message: string) {
      const result = await group.commit(message);
      // 空输出表示没有生成修订，不主动移除可能仍有改动的暂存项。
      if (!result.trim()) return result;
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
