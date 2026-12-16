import * as path from "path";
import { Uri } from "vscode";
import { IFileStatus, Status } from "./common/types";
import { Resource } from "./resource";
import { matchAll } from "./util/globMatch";

/**
 * How the folders of a status scan become the SCM view's resource groups.
 *
 * This is the decision table that `Repository.updateModelState` used to hold
 * inline: which entries are ignored and for which reason, which become
 * conflicts, unversioned files or changelist members, and which are plain
 * changes. Keeping it apart from the repository does two things:
 *
 * - the rules can be tested on a plain list of `svn status` entries, without
 *   a working copy, a watcher or a `SourceControl`;
 * - `Repository` keeps the orchestration (run svn, apply staged split, update
 *   groups, fire events) instead of also owning every classification rule.
 */

export interface IStatusClassifyOptions {
  /** The working-copy root, used to build each resource's URI. */
  readonly workspaceRoot: string;
  /** Patterns from `files.exclude` / `search.exclude`. */
  readonly excludeList: string[];
  /** Patterns from `svn.sourceControl.ignore`. */
  readonly ignoreList: string[];
  /** Whether unversioned files are hidden entirely. */
  readonly hideUnversioned: boolean;
  /**
   * Paths of every status entry in this scan, used to recognise conflict
   * leftovers (`foo.mine`, `foo.r123`). Built by the caller so the check is a
   * set lookup rather than a scan per file.
   */
  readonly statusPaths: ReadonlySet<string>;
}

export interface IStatusClassification {
  /** Changed resources that belong to no changelist. */
  readonly changes: Resource[];
  /** Conflicted resources. */
  readonly conflicts: Resource[];
  /** Unversioned resources (empty when hidden). */
  readonly unversioned: Resource[];
  /** Resources grouped by changelist name. */
  readonly changelists: Map<string, Resource[]>;
  /** Entries the server reports as out of date (`svn status -u`). */
  readonly remoteChanges: IFileStatus[];
  /** Ignored entries, kept for the status-bar decoration. */
  readonly ignored: IFileStatus[];
  /** `svn status` reports the working copy as incomplete. */
  readonly isIncomplete: boolean;
  /** `svn status` reports the working copy as locked. */
  readonly needCleanUp: boolean;
  /** A switched item makes the working copy incomplete for our purposes. */
  readonly hasSwitched: boolean;
}

/** Conflict leftovers SVN writes next to the real file. */
const CONFLICT_LEFTOVER = /(.+?)\.(mine|working|merge-\w+\.r\d+|r\d+)$/;

/**
 * Remove entries covered by an external copy.
 *
 * `svn status` reports an external as its root *and* every entry inside it;
 * the SCM view only shows the external root. The earlier implementation
 * scanned every external for every status entry, which is quadratic; walking
 * up a path's parents and testing them against a set of external paths only
 * touches the actual ancestors.
 */
export function withoutExternalChildren(
  statuses: IFileStatus[],
  externalPaths: ReadonlySet<string>
): IFileStatus[] {
  if (externalPaths.size === 0) {
    return statuses;
  }

  const normalize = (relativePath: string): string => {
    const normalized = relativePath.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };

  const normalizedExternals = new Set(Array.from(externalPaths, normalize));

  const isUnderExternal = (relativePath: string): boolean => {
    let current = normalize(relativePath);

    for (;;) {
      if (normalizedExternals.has(current)) {
        return true;
      }

      const parent = path.posix.dirname(current);

      if (parent === current || current === "." || current === "") {
        return false;
      }

      current = parent;
    }
  };

  return statuses.filter(
    status => status.status !== Status.EXTERNAL && !isUnderExternal(status.path)
  );
}

/**
 * Classify `svn status` entries into the groups the SCM view draws.
 *
 * The order of the checks matters and is the old inline order, preserved:
 * a modified file that also belongs to a changelist is a changelist member,
 * and a `.mine` leftover is only suppressed when the file it belongs to is
 * itself part of the same scan (otherwise deleting a file leaves its leftover
 * visible, which is the useful behaviour).
 */
export function classifyStatuses(
  statuses: readonly IFileStatus[],
  options: IStatusClassifyOptions
): IStatusClassification {
  const changes: Resource[] = [];
  const conflicts: Resource[] = [];
  const unversioned: Resource[] = [];
  const changelists = new Map<string, Resource[]>();
  const remoteChanges: IFileStatus[] = [];
  const ignored: IFileStatus[] = [];
  let isIncomplete = false;
  let needCleanUp = false;
  let hasSwitched = false;

  const { workspaceRoot, excludeList, ignoreList, hideUnversioned } = options;

  for (const status of statuses) {
    if (status.path === ".") {
      isIncomplete = status.status === Status.INCOMPLETE;
      needCleanUp = status.wcStatus.locked;
    }

    // If exists a switched item, the repository is incomplete.
    // To simulate, run "svn switch" and kill the svn process, then "svn update".
    if (status.wcStatus.switched) {
      isIncomplete = true;
      hasSwitched = true;
    }

    if (
      status.wcStatus.locked ||
      status.wcStatus.switched ||
      status.status === Status.INCOMPLETE
    ) {
      // On commit, `svn status` returns all locked files with status="normal"
      // and props="none".
      continue;
    }

    if (matchAll(status.path, excludeList, { dot: true })) {
      continue;
    }

    if (status.reposStatus) {
      remoteChanges.push(status);
    }

    // Conflicts must be recognised *before* the unchanged-item skip: a tree
    // conflict commonly sits on an otherwise clean entry
    // (`item=normal, props=none, tree-conflicted=true`) and a property
    // conflict is `item=normal, props=conflicted`. Skipping or misclassifying
    // either left svn blocking commits while the SCM view showed nothing.
    const conflictKind: "text" | "props" | "tree" | undefined = status.wcStatus
      .treeConflicted
      ? "tree"
      : status.status === Status.CONFLICTED
        ? "text"
        : status.props === Status.CONFLICTED
          ? "props"
          : undefined;

    if (
      !conflictKind &&
      (status.status === Status.NORMAL || status.status === Status.NONE) &&
      (status.props === Status.NORMAL || status.props === Status.NONE) &&
      !status.changelist
    ) {
      // Ignore unchanged items.
      continue;
    }

    if (status.status === Status.IGNORED) {
      ignored.push(status);
      continue;
    }

    const uri = Uri.file(path.join(workspaceRoot, status.path));
    const renameUri = status.rename
      ? Uri.file(path.join(workspaceRoot, status.rename))
      : undefined;
    const resource = new Resource(
      uri,
      status.status,
      renameUri,
      status.props,
      false,
      conflictKind
    );

    if (conflictKind) {
      conflicts.push(resource);
      continue;
    }

    if (status.status === Status.UNVERSIONED) {
      if (hideUnversioned) {
        continue;
      }

      const leftover = status.path.match(CONFLICT_LEFTOVER);

      // A `foo.mine` style file is hidden when `foo` is in the same scan.
      if (leftover && leftover[1] && options.statusPaths.has(leftover[1])) {
        continue;
      }

      if (
        ignoreList.length > 0 &&
        matchAll(path.sep + status.path, ignoreList, {
          dot: true,
          matchBase: true
        })
      ) {
        continue;
      }

      unversioned.push(resource);
      continue;
    }

    if (status.changelist) {
      const group = changelists.get(status.changelist);
      if (group) {
        group.push(resource);
      } else {
        changelists.set(status.changelist, [resource]);
      }
      continue;
    }

    changes.push(resource);
  }

  return {
    changes,
    conflicts,
    unversioned,
    changelists,
    remoteChanges,
    ignored,
    isIncomplete,
    needCleanUp,
    hasSwitched
  };
}
