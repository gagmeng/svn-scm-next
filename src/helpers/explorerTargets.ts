import * as path from "path";
import { Uri } from "vscode";
import {
  PropStatus,
  Status,
  ISvnResourceGroup,
  IFileStatus
} from "../common/types";
import { stat } from "../fs";
import type { Repository } from "../repository";
import { Resource } from "../resource";
import { isDescendant, normalizePath } from "../util";

/**
 * Explorer context-menu commands receive `(clickedUri, selectedUris)`.
 *
 * The second argument being an array is what distinguishes an Explorer
 * invocation from the single-Uri calls used by the editor title bar, the
 * command palette and status-bar items (which pass one Uri or a
 * SourceControlResourceState). Without that check, sharing a command with
 * `editor/title` routed those single-Uri calls into the Explorer branch.
 */
export function extractExplorerUris(args: unknown[]): Uri[] | undefined {
  const first = args[0];
  const second = args[1];
  if (!(first instanceof Uri) || !Array.isArray(second)) {
    return undefined;
  }

  const selected = new Map<string, Uri>();
  for (const item of second) {
    if (item instanceof Uri && item.scheme === "file") {
      selected.set(item.toString(), item);
    }
  }
  if (selected.size > 0) {
    return [...selected.values()];
  }
  return first.scheme === "file" ? [first] : [];
}

export interface ICommitTargets {
  resources: Resource[];
  /** Selected paths (or unversioned items inside a selected folder). */
  unversioned: Uri[];
}

function isPropChanged(status: IFileStatus): boolean {
  return (
    status.props === PropStatus.MODIFIED ||
    status.props === PropStatus.CONFLICTED
  );
}

/**
 * True when the entry represents an actual working-copy change. Clean
 * (`normal`/`none`) entries are not emitted by a recursive status scan except
 * for property changes, conflicts and changelist membership; those must be
 * distinguished explicitly.
 */
export function isChangedStatus(status: IFileStatus): boolean {
  if (
    status.status === Status.UNVERSIONED ||
    status.status === Status.IGNORED
  ) {
    return false;
  }
  if (status.status === Status.EXTERNAL) {
    return false;
  }
  if (status.status === Status.INCOMPLETE) {
    return false;
  }
  if (status.wcStatus.treeConflicted) {
    return true;
  }
  if (isPropChanged(status)) {
    return true;
  }
  return status.status !== Status.NORMAL && status.status !== Status.NONE;
}

type ConflictKind = "text" | "props" | "tree" | undefined;

function conflictKindFor(status: IFileStatus): ConflictKind {
  if (status.wcStatus.treeConflicted) {
    return "tree";
  }
  if (status.status === Status.CONFLICTED) {
    return "text";
  }
  if (status.props === PropStatus.CONFLICTED) {
    return "props";
  }
  return undefined;
}

function absoluteStatusPath(repository: Repository, filePath: string): string {
  return path.resolve(repository.workspaceRoot, filePath);
}

function pathKey(repository: Repository, filePath: string): string {
  return normalizePath(absoluteStatusPath(repository, filePath));
}

/**
 * Build the SCM `Resource` equivalent for a live `svn status` entry.
 */
export function resourceFromStatus(
  repository: Repository,
  status: IFileStatus
): Resource {
  const uri = Uri.file(absoluteStatusPath(repository, status.path));
  const renameUri = status.rename
    ? Uri.file(absoluteStatusPath(repository, status.rename))
    : undefined;
  return new Resource(
    uri,
    status.status,
    renameUri,
    status.props,
    false,
    conflictKindFor(status)
  );
}

interface IStatusQuery {
  statuses: IFileStatus[];
  byPath: Map<string, IFileStatus>;
}

async function queryStatuses(
  repository: Repository,
  paths: string[],
  depth: "empty" | "infinity" = "infinity"
): Promise<IStatusQuery | undefined> {
  try {
    const statuses = await repository.getStatusForPaths(paths, depth);
    const byPath = new Map<string, IFileStatus>();
    for (const status of statuses) {
      byPath.set(pathKey(repository, status.path), status);
    }
    return { statuses, byPath };
  } catch {
    return undefined;
  }
}

export interface IExplorerPathTarget {
  path: string;
  isDirectory: boolean;
}

/**
 * Collapse Explorer targets before handing them to `svn diff` / `svn update`:
 * duplicates are dropped and any path already covered by a selected directory
 * is removed. Selecting a folder together with one of its files otherwise
 * makes `svn diff` print that file's patch twice and `svn update` report the
 * child path twice.
 */
export function collapseCoveredTargets(
  targets: readonly IExplorerPathTarget[]
): string[] {
  const unique = new Map<string, IExplorerPathTarget>();
  for (const target of targets) {
    const key = normalizePath(target.path);
    if (!unique.has(key)) {
      unique.set(key, target);
    }
  }
  const list = [...unique.values()];
  const directories = list
    .filter(target => target.isDirectory)
    .map(target => target.path);
  return list
    .filter(target => {
      const key = normalizePath(target.path);
      return !directories.some(directory => {
        return (
          isDescendant(directory, target.path) &&
          normalizePath(directory) !== key
        );
      });
    })
    .map(target => target.path);
}

export async function isDirectoryOnDisk(uri: Uri): Promise<boolean> {
  try {
    return (await stat(uri.fsPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isUnversioned(
  repository: Repository,
  uri: Uri
): Promise<boolean> {
  try {
    const info = await repository.repository.getInfo(
      repository.repository.removeAbsolutePath(uri.fsPath)
    );
    // `svn info --xml` on an unversioned target returns an empty <info>
    // document (parseInfoXml yields undefined fields) rather than throwing
    // on some SVN versions.
    return !info || !info.url;
  } catch {
    return true;
  }
}

function isSameOrInside(root: string, candidate: string): boolean {
  return isDescendant(root, candidate);
}

/**
 * Add the added directories above an added/moved file or directory to the
 * resource list. `svn commit --depth empty` requires every added ancestor to
 * be named explicitly, and the cached SCM model may not contain them yet.
 */
async function addAddedAncestors(
  repository: Repository,
  resources: Map<string, Resource>,
  add: (resource: Resource) => void
): Promise<void> {
  const workspaceKey = normalizePath(repository.workspaceRoot);
  const ancestors = new Map<string, string>();
  for (const resource of resources.values()) {
    if (resource.type !== Status.ADDED) {
      continue;
    }
    let dir = path.dirname(resource.resourceUri.fsPath);
    while (isSameOrInside(repository.workspaceRoot, dir)) {
      const key = normalizePath(dir);
      if (key === workspaceKey) {
        break;
      }
      if (!ancestors.has(key)) {
        ancestors.set(key, dir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  if (ancestors.size === 0) {
    return;
  }

  // `--depth empty` keeps the query to the ancestor directories themselves:
  // scanning them recursively could pull in added siblings of the file the
  // user selected, which must not be committed implicitly.
  const query = await queryStatuses(
    repository,
    [...ancestors.values()],
    "empty"
  );
  if (!query) {
    return;
  }
  for (const status of query.statuses) {
    if (status.status !== Status.ADDED) {
      continue;
    }
    const key = pathKey(repository, status.path);
    if (!ancestors.has(key)) {
      continue;
    }
    add(resourceFromStatus(repository, status));
  }
}

function resolveFromCachedModel(
  repository: Repository,
  uris: readonly Uri[],
  resources: Map<string, Resource>,
  unversioned: Map<string, Uri>
): Promise<void> {
  const add = (resource: Resource) => {
    resources.set(resource.resourceUri.toString(), resource);
  };
  const addUnversioned = (uri: Uri) => {
    unversioned.set(uri.toString(), uri);
  };

  const groups: readonly ISvnResourceGroup[] = [
    repository.stagedChanges,
    repository.changes,
    repository.conflicts,
    ...[...(repository.changelists?.values() ?? [])]
  ];

  return (async () => {
    for (const uri of uris) {
      if (await isDirectoryOnDisk(uri)) {
        let modelResources: Resource[] = [];
        for (const group of groups) {
          for (const state of group.resourceStates) {
            if (isDescendant(uri.fsPath, state.resourceUri.fsPath)) {
              modelResources.push(state);
            }
          }
        }
        for (const state of modelResources) {
          if (state.type === Status.UNVERSIONED) {
            addUnversioned(state.resourceUri);
          } else if (
            state.type !== Status.IGNORED &&
            state.type !== Status.EXTERNAL
          ) {
            add(state);
          }
        }
        if (repository.unversioned) {
          for (const state of repository.unversioned.resourceStates) {
            if (isDescendant(uri.fsPath, state.resourceUri.fsPath)) {
              addUnversioned(state.resourceUri);
            }
          }
        }
        continue;
      }

      const resource = repository.getResourceFromFile(uri);
      if (resource) {
        if (resource.type === Status.UNVERSIONED) {
          addUnversioned(uri);
        } else if (
          resource.type !== Status.IGNORED &&
          resource.type !== Status.EXTERNAL &&
          resource.type !== Status.NORMAL &&
          resource.type !== Status.NONE
        ) {
          add(resource);
        } else if (
          resource.type === Status.NORMAL &&
          resource.props &&
          resource.props !== PropStatus.NORMAL &&
          resource.props !== PropStatus.NONE
        ) {
          add(resource);
        }
        continue;
      }
      if (await isUnversioned(repository, uri)) {
        addUnversioned(uri);
      }
    }
  })();
}

interface IMovedPair {
  oldPath: string;
  newPath: string;
}

/**
 * Complete moved/renamed targets for a commit.
 *
 * `svn commit --depth empty` rejects either side of a move on its own
 * (E200009), and reporting `moved-from`/`moved-to` depends on which path was
 * passed to `svn status`: a modified file inside a moved directory reports
 * neither, and a deleted child reports no `moved-to`. Walk the selected
 * targets' ancestors and probe the opposite side of every move found so both
 * ends (and the added directories above them) are part of the commit.
 */
async function expandMovedTargets(
  repository: Repository,
  uris: readonly Uri[],
  skipped: ReadonlySet<string>,
  resources: Map<string, Resource>,
  add: (resource: Resource) => void
): Promise<void> {
  const workspaceKey = normalizePath(repository.workspaceRoot);
  const activeUris = uris.filter(
    uri => !skipped.has(normalizePath(uri.fsPath))
  );

  // Ancestors of the selection. `--depth empty` reports only the directories
  // themselves, so an added or moved ancestor is found without pulling in
  // sibling files the user did not select.
  const ancestorPaths = new Map<string, string>();
  for (const uri of activeUris) {
    let dir = path.dirname(uri.fsPath);
    while (isSameOrInside(repository.workspaceRoot, dir)) {
      const key = normalizePath(dir);
      if (key === workspaceKey) {
        break;
      }
      if (!ancestorPaths.has(key)) {
        ancestorPaths.set(key, dir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }

  const ancestorStatuses: IFileStatus[] = [];
  if (ancestorPaths.size > 0) {
    const ancestorQuery = await queryStatuses(
      repository,
      [...ancestorPaths.values()],
      "empty"
    );
    if (ancestorQuery) {
      for (const status of ancestorQuery.statuses) {
        if (!ancestorPaths.has(pathKey(repository, status.path))) {
          continue;
        }
        if (!isChangedStatus(status)) {
          continue;
        }
        ancestorStatuses.push(status);
        if (
          status.status === Status.ADDED ||
          status.status === Status.DELETED ||
          status.status === Status.REPLACED
        ) {
          add(resourceFromStatus(repository, status));
        }
      }
    }
  }

  // Every deleted side of a move needs its added counterpart in the commit.
  const pairs = new Map<string, IMovedPair>();
  const collectPair = (oldPath: string, newPath: string) => {
    pairs.set(normalizePath(newPath), { oldPath, newPath });
  };
  for (const resource of [...resources.values()]) {
    if (resource.type === Status.DELETED && resource.renameResourceUri) {
      collectPair(
        resource.resourceUri.fsPath,
        resource.renameResourceUri.fsPath
      );
    }
  }
  for (const status of ancestorStatuses) {
    if (status.status === Status.DELETED && status.rename) {
      collectPair(
        absoluteStatusPath(repository, status.path),
        absoluteStatusPath(repository, status.rename)
      );
    }
  }

  // Probe the added side of each move, plus the counterpart of selected
  // paths that sit inside a moved directory (so edits made after the move
  // are committed together with the move).
  const emptyProbes = new Map<string, string>();
  const infinityProbes = new Map<string, string>();
  const addProbe = (target: string, recursive: boolean) => {
    const key = normalizePath(target);
    if (recursive) {
      infinityProbes.set(key, target);
      emptyProbes.delete(key);
    } else if (!infinityProbes.has(key)) {
      emptyProbes.set(key, target);
    }
  };

  for (const pair of pairs.values()) {
    addProbe(pair.newPath, false);
  }
  for (const uri of activeUris) {
    for (const pair of pairs.values()) {
      if (!isDescendant(pair.oldPath, uri.fsPath)) {
        continue;
      }
      const relative = path.relative(pair.oldPath, uri.fsPath);
      if (!relative) {
        continue;
      }
      const mapped = path.resolve(pair.newPath, relative);
      addProbe(mapped, await isDirectoryOnDisk(Uri.file(mapped)));
    }
  }

  const addProbeStatuses = (statuses: readonly IFileStatus[]) => {
    for (const status of statuses) {
      if (
        status.status === Status.UNVERSIONED ||
        status.status === Status.IGNORED ||
        status.status === Status.EXTERNAL ||
        status.status === Status.INCOMPLETE
      ) {
        continue;
      }
      if (isChangedStatus(status)) {
        add(resourceFromStatus(repository, status));
      }
    }
  };

  if (emptyProbes.size > 0) {
    const probeQuery = await queryStatuses(
      repository,
      [...emptyProbes.values()],
      "empty"
    );
    if (probeQuery) {
      addProbeStatuses(probeQuery.statuses);
    }
  }
  if (infinityProbes.size > 0) {
    const probeQuery = await queryStatuses(
      repository,
      [...infinityProbes.values()],
      "infinity"
    );
    if (probeQuery) {
      addProbeStatuses(probeQuery.statuses);
    }
  }

  // If probing could not confirm the added counterpart, still include it so
  // the commit carries both ends of the move (the commit itself validates).
  const resourceKeys = new Set<string>();
  for (const resource of resources.values()) {
    resourceKeys.add(normalizePath(resource.resourceUri.fsPath));
  }
  for (const pair of pairs.values()) {
    if (!resourceKeys.has(normalizePath(pair.newPath))) {
      add(
        new Resource(
          Uri.file(pair.newPath),
          Status.ADDED,
          Uri.file(pair.oldPath)
        )
      );
    }
  }
}

/**
 * Resolve Explorer file/folder targets to the changed SCM resources they
 * cover using a live recursive `svn status` query. Files map to their own
 * resource; folders expand to every changed resource beneath them (including
 * an added/deleted folder itself, property changes, ignored/unversioned
 * classification). The cached SCM model is only used as a fallback if the
 * status query itself fails.
 */
export async function resolveCommitTargets(
  repository: Repository,
  uris: readonly Uri[]
): Promise<ICommitTargets> {
  const resources = new Map<string, Resource>();
  const unversioned = new Map<string, Uri>();
  const add = (resource: Resource) => {
    resources.set(resource.resourceUri.toString(), resource);
  };
  const addUnversioned = (uri: Uri) => {
    unversioned.set(uri.toString(), uri);
  };
  const skipped = new Set<string>();

  const query = await queryStatuses(
    repository,
    uris.map(uri => uri.fsPath)
  );
  if (!query) {
    await resolveFromCachedModel(repository, uris, resources, unversioned);
    await addAddedAncestors(repository, resources, add);
    return {
      resources: [...resources.values()],
      unversioned: [...unversioned.values()]
    };
  }

  for (const uri of uris) {
    const target = query.byPath.get(normalizePath(uri.fsPath));
    const dir = await isDirectoryOnDisk(uri);

    if (dir) {
      if (target?.status === Status.UNVERSIONED) {
        addUnversioned(uri);
        skipped.add(normalizePath(uri.fsPath));
        continue;
      }
      if (target?.status === Status.IGNORED) {
        skipped.add(normalizePath(uri.fsPath));
        continue;
      }
      for (const status of query.statuses) {
        const statusAbs = absoluteStatusPath(repository, status.path);
        if (!isDescendant(uri.fsPath, statusAbs)) {
          continue;
        }
        if (status.status === Status.UNVERSIONED) {
          addUnversioned(Uri.file(statusAbs));
          continue;
        }
        if (
          status.status === Status.IGNORED ||
          status.status === Status.EXTERNAL
        ) {
          continue;
        }
        if (isChangedStatus(status)) {
          add(resourceFromStatus(repository, status));
        }
      }
      continue;
    }

    if (target) {
      if (target.status === Status.UNVERSIONED) {
        addUnversioned(uri);
        skipped.add(normalizePath(uri.fsPath));
        continue;
      }
      if (
        target.status === Status.IGNORED ||
        target.status === Status.EXTERNAL
      ) {
        skipped.add(normalizePath(uri.fsPath));
        continue;
      }
      if (!isChangedStatus(target)) {
        continue;
      }
      add(resourceFromStatus(repository, target));
      continue;
    }

    // No status entry: a clean versioned file, or an unversioned child of an
    // unversioned folder (svn status warns and emits an empty target for it).
    if (await isUnversioned(repository, uri)) {
      addUnversioned(uri);
      skipped.add(normalizePath(uri.fsPath));
    }
  }

  await expandMovedTargets(repository, uris, skipped, resources, add);
  await addAddedAncestors(repository, resources, add);

  return {
    resources: [...resources.values()],
    unversioned: [...unversioned.values()]
  };
}

export interface IVersionedTargets {
  versioned: Uri[];
  /** Selected paths that are not under version control. */
  unversioned: Uri[];
  /**
   * Live status entries by normalized absolute path. `undefined` when the
   * status query failed and the cached SCM model was used instead.
   */
  statusByPath?: Map<string, IFileStatus>;
}

/**
 * Split Explorer targets into versioned and unversioned paths for `svn diff`
 * based commands (Diff with BASE / Create Patch). `svn diff` exits with
 * E155010 on an unversioned target, so those must be filtered out instead of
 * failing the whole selection.
 */
export async function resolveVersionedTargets(
  repository: Repository,
  uris: readonly Uri[]
): Promise<IVersionedTargets> {
  const versioned: Uri[] = [];
  const unversioned: Uri[] = [];

  const query = await queryStatuses(
    repository,
    uris.map(uri => uri.fsPath)
  );

  if (!query) {
    // Fallback to the cached model when the live status query failed. The SCM
    // model keeps ignored entries out of its resource groups (`statusIgnored`),
    // so consult that list too before asking `svn info` — which can only tell
    // "not versioned" and would report an ignored file as unversioned.
    const ignoredKeys = new Set(
      repository.statusIgnored?.map(status =>
        normalizePath(path.resolve(repository.workspaceRoot, status.path))
      ) ?? []
    );
    for (const uri of uris) {
      if (ignoredKeys.has(normalizePath(uri.fsPath))) {
        continue;
      }
      const resource = repository.getResourceFromFile(uri);
      if (resource?.type === Status.UNVERSIONED) {
        unversioned.push(uri);
        continue;
      }
      if (resource?.type === Status.IGNORED) {
        continue;
      }
      if (await isUnversioned(repository, uri)) {
        unversioned.push(uri);
      } else {
        versioned.push(uri);
      }
    }
    return { versioned, unversioned };
  }

  for (const uri of uris) {
    const target = query.byPath.get(normalizePath(uri.fsPath));
    if (target) {
      if (target.status === Status.UNVERSIONED) {
        unversioned.push(uri);
      } else if (target.status === Status.IGNORED) {
        // `svn diff` on an ignored target exits with E155010, but an ignored
        // file is not "not under version control" from the user's point of
        // view; skip it silently.
        continue;
      } else {
        versioned.push(uri);
      }
      continue;
    }

    if (await isUnversioned(repository, uri)) {
      unversioned.push(uri);
    } else {
      versioned.push(uri);
    }
  }

  return { versioned, unversioned, statusByPath: query.byPath };
}
