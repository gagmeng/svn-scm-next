import * as path from "path";
import {
  commands,
  Disposable,
  EventEmitter,
  l10n,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
  Uri,
  window,
  workspace
} from "vscode";
import { isCancellationError } from "../cancellation";
import { Status } from "../common/types";
import type { Repository } from "../repository";
import { Resource } from "../resource";
import type { SourceControlManager } from "../source_control_manager";
import { remoteChangeSummary } from "../statusbar/syncStatusBar";
import { dispose, normalizePath } from "../util";
import { changeIcon } from "./common";

type IncomingRepository = Pick<
  Repository,
  | "workspaceRoot"
  | "remoteCheck"
  | "remotePollingEnabled"
  | "remoteChangedFiles"
  | "remoteChangeStatuses"
> &
  Partial<Pick<Repository, "remoteSnapshotUrl">>;

/** Only colliding suffixes need another parent: a/lib/trunk, b/lib/trunk, c/trunk. */
function workingCopyLabels(
  repositories: readonly IncomingRepository[]
): string[] {
  const roots = repositories.map(repo =>
    path.resolve(repo.workspaceRoot).split(path.sep)
  );
  const counts = new Map<string, number>();
  for (const parts of roots) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const key = normalizePath(parts.slice(i).join("/"));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return roots.map(parts => {
    for (let i = parts.length - 1; i > 0; i--) {
      const label = parts.slice(i).join("/");
      if (label && counts.get(normalizePath(label)) === 1) return label;
    }
    return parts.join("/");
  });
}

function refreshCommand(repo: IncomingRepository) {
  return {
    command: "svn.incomingChanges.refresh",
    title:
      repo.remoteCheck.kind === "failed" ? l10n.t("Retry") : l10n.t("Refresh"),
    arguments: [repo.workspaceRoot]
  };
}

class WorkingCopyNode extends TreeItem {
  constructor(
    public readonly repository: IncomingRepository,
    label: string
  ) {
    const failed = repository.remoteCheck.kind === "failed";
    const expandable = failed || repository.remoteChangedFiles > 0;
    super(
      label,
      expandable
        ? TreeItemCollapsibleState.Expanded
        : TreeItemCollapsibleState.None
    );
    this.id = `wc:${repository.workspaceRoot}`;
    this.contextValue = "incomingWorkingCopy";
    this.iconPath = new ThemeIcon(failed ? "warning" : "repo");
    this.description = remoteChangeSummary(repository);
    this.tooltip = `${repository.workspaceRoot}\n${this.description}`;
    if (!expandable && repository.remoteCheck.kind !== "checking") {
      this.command = refreshCommand(repository);
    }
  }
}

class FolderNode extends TreeItem {
  constructor(
    public readonly repository: IncomingRepository,
    public readonly relativePath: string,
    label: string
  ) {
    super(label, TreeItemCollapsibleState.Collapsed);
    this.id = `folder:${path.join(repository.workspaceRoot, relativePath)}`;
    this.contextValue = "incomingFolder";
    this.iconPath = ThemeIcon.Folder;
  }
}

class IncomingChangeItem extends TreeItem {
  readonly branchUrl?: string;
  constructor(
    public readonly repository: IncomingRepository,
    relativePath: string,
    public readonly type: string,
    public readonly props: string,
    showPath: boolean
  ) {
    const uri = Uri.file(path.join(repository.workspaceRoot, relativePath));
    super(path.basename(uri.fsPath), TreeItemCollapsibleState.None);
    this.branchUrl = repository.remoteSnapshotUrl;
    this.id = `change:${uri.toString()}`;
    const parent = path.dirname(relativePath);
    if (showPath && parent !== ".") this.description = parent;
    this.iconPath = changeIcon(type);
    this.contextValue = `incomingChange:${type}`;
    this.resourceUri = uri;
    // Both the row command and the context menu must use the actual file,
    // never a relative path looked up against the editor's active repository.
    const resource = new Resource(uri, type, undefined, props, true);
    const propertyChange =
      props === Status.MODIFIED && type === Status.MODIFIED;
    const label = propertyChange
      ? l10n.t("Properties modified")
      : resource.decorations.tooltip;
    if (propertyChange)
      this.description = [this.description, label].filter(Boolean).join(" · ");
    this.tooltip = `${label}\n${uri.fsPath}`;
    switch (type) {
      case Status.MODIFIED:
      case Status.REPLACED:
        this.command = {
          command: "svn.openChangeHead",
          title: l10n.t("Open Changes with HEAD"),
          arguments: [resource]
        };
        break;
      case Status.DELETED:
        this.command = {
          command: "svn.openFile",
          title: l10n.t("Open File"),
          arguments: [uri]
        };
        break;
      case Status.ADDED:
        this.command = {
          command: "svn.openHEADFile",
          title: l10n.t("Open File (HEAD)"),
          arguments: [resource]
        };
        break;
    }
  }
}

/** A failed scan is actionable even with an empty or previously populated list. */
class ScanStateItem extends TreeItem {
  constructor(repo: IncomingRepository, grouped: boolean) {
    const check = repo.remoteCheck;
    const summary = remoteChangeSummary(repo);
    const failed = check.kind === "failed";
    super(grouped && failed ? l10n.t("Retry") : summary);
    this.contextValue = failed ? "incomingScanError" : "incomingScanState";
    this.iconPath = new ThemeIcon(
      failed ? "warning" : check.kind === "checking" ? "sync~spin" : "info"
    );
    this.tooltip = [repo.workspaceRoot, summary, failed ? check.message : ""]
      .filter(Boolean)
      .join("\n");
    if (check.kind !== "checking") {
      this.command = refreshCommand(repo);
      this.description = grouped && failed ? check.message : this.command.title;
    }
  }
}

type TreeElement =
  | WorkingCopyNode
  | FolderNode
  | IncomingChangeItem
  | ScanStateItem;

/** Build one level from a single working copy, in tree and list mode alike. */
export function incomingChildren(
  repositories: readonly IncomingRepository[],
  tree: boolean,
  element?: TreeElement
): TreeElement[] {
  const grouped = repositories.length > 1;
  if (!element && grouped) {
    const labels = workingCopyLabels(repositories);
    return repositories.map(
      (repo, index) => new WorkingCopyNode(repo, labels[index])
    );
  }
  if (
    element &&
    !(element instanceof WorkingCopyNode || element instanceof FolderNode)
  )
    return [];
  const repo = element?.repository ?? repositories[0];
  if (!repo || !repositories.includes(repo)) return [];
  const prefix =
    element instanceof FolderNode ? `${element.relativePath}/` : "";
  const items: TreeElement[] = [];
  // A group already describes its scan. A lone working copy has no group row.
  if (
    !prefix &&
    (repo.remoteCheck.kind === "failed" ||
      (!grouped &&
        (repo.remoteCheck.kind !== "checked" ||
          !repo.remotePollingEnabled ||
          !repo.remoteChangedFiles)))
  ) {
    items.push(new ScanStateItem(repo, grouped));
  }

  const folders = new Set<string>();
  const changes: IncomingChangeItem[] = [];
  for (const status of repo.remoteChangeStatuses) {
    if (!status.reposStatus) continue;
    const relativePath = status.path.replace(/\\/g, "/");
    if (!relativePath.startsWith(prefix)) continue;
    const slash = relativePath.indexOf("/", prefix.length);
    if (tree && slash >= 0) {
      folders.add(relativePath.slice(prefix.length, slash));
      continue;
    }
    const { item } = status.reposStatus;
    // Property-only changes have no text change on the repository side.
    const type =
      item === Status.NONE || item === Status.NORMAL ? Status.MODIFIED : item;
    changes.push(
      new IncomingChangeItem(
        repo,
        relativePath,
        type,
        status.reposStatus.props,
        !tree
      )
    );
  }
  for (const folder of [...folders].sort()) {
    items.push(new FolderNode(repo, prefix + folder, folder));
  }
  return items.concat(changes);
}

export class IncomingChangesProvider
  implements TreeDataProvider<TreeElement>, Disposable
{
  private readonly _onDidChangeTreeData = new EventEmitter<
    TreeElement | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly disposables: Disposable[] = [];
  private readonly subscriptions = new Map<Repository, Disposable>();
  // Toggle only this view, not global settings in every window.
  private treeViewMode = workspace
    .getConfiguration("svn")
    .get<boolean>("incomingChanges.treeView", true);

  constructor(private sourceControlManager: SourceControlManager) {
    this.disposables.push(
      this._onDidChangeTreeData,
      window.createTreeView("incomingChanges", {
        treeDataProvider: this,
        canSelectMany: true
      }),
      // The view title can pass a VS Code action context rather than a path.
      commands.registerCommand("svn.incomingChanges.refresh", (root: unknown) =>
        this.refresh(typeof root === "string" ? root : undefined)
      ),
      commands.registerCommand("svn.incomingChanges.toggleView", () => {
        this.treeViewMode = !this.treeViewMode;
        this.repaint();
      }),
      sourceControlManager.onDidOpenRepository(repo => {
        this.watch(repo);
        this.repaint();
      }),
      sourceControlManager.onDidCloseRepository(repo => {
        this.subscriptions.get(repo)?.dispose();
        this.subscriptions.delete(repo);
        this.repaint();
      })
    );
    for (const repo of sourceControlManager.repositories) this.watch(repo);
  }

  private watch(repo: Repository) {
    // Failed polls and frequency changes don't emit a local status event.
    this.subscriptions.set(
      repo,
      repo.onDidChangeRemoteCheck(() => this.repaint())
    );
  }

  repaint(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  /** The title action refreshes all copies; a retry only scans its own copy. */
  async refresh(root?: string): Promise<void> {
    await Promise.all(
      this.sourceControlManager.repositories.map(async repo => {
        if (root !== undefined && root !== repo.workspaceRoot) return;
        try {
          await repo.refreshRemoteChangesNow();
        } catch (error) {
          // Repository owns both the error and the last successful snapshot.
          if (!isCancellationError(error))
            console.warn("SVN: remote check failed", repo.workspaceRoot, error);
        }
      })
    );
  }

  getTreeItem(element: TreeElement): TreeItem {
    return element;
  }

  getChildren(element?: TreeElement): TreeElement[] {
    return incomingChildren(
      this.sourceControlManager.repositories,
      this.treeViewMode,
      element
    );
  }

  dispose() {
    for (const subscription of this.subscriptions.values())
      subscription.dispose();
    this.subscriptions.clear();
    dispose(this.disposables);
  }
}
