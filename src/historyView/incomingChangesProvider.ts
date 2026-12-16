import * as path from "path";
import {
  commands,
  Disposable,
  Event,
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
import { SourceControlManager } from "../source_control_manager";
import { Resource } from "../resource";
import { changeIcon } from "./common";
import { dispose } from "../util";

// --- Tree elements ---

class FolderNode extends TreeItem {
  constructor(
    public readonly relativePath: string,
    label: string
  ) {
    super(label, TreeItemCollapsibleState.Collapsed);
    this.contextValue = "incomingFolder";
    this.iconPath = ThemeIcon.Folder;
  }
}

class IncomingChangeItem extends TreeItem {
  /**
   * The remote change kind (`modified`/`added`/`deleted`). Context-menu
   * commands receive this TreeItem as their argument and need the type to
   * rebuild a proper `Resource`; without it they silently fell back to the
   * active editor's file.
   */
  public readonly type: string;

  constructor(
    uri: Uri,
    type: string,
    repo: {
      workspaceRoot: string;
      pullIncomingChange(path: string): Promise<string>;
    },
    showPath: boolean = false
  ) {
    super(path.basename(uri.fsPath), TreeItemCollapsibleState.None);
    this.type = type;
    const relative = path.relative(repo.workspaceRoot, uri.fsPath);
    if (showPath)
      this.description =
        path.dirname(relative) === "." ? undefined : path.dirname(relative);
    this.tooltip = uri.fsPath;
    this.iconPath = changeIcon(type);
    this.contextValue = `incomingChange:${type}`;
    this.resourceUri = uri;
    this.command = IncomingChangeItem.createCommand(uri, type);
  }

  private static createCommand(uri: Uri, type: string) {
    switch (type) {
      case "modified":
        return {
          command: "svn.openChangeHead",
          title: l10n.t("Open Changes with HEAD"),
          arguments: [new Resource(uri, type, undefined, "none", true)]
        };
      case "deleted":
        return {
          command: "svn.openFile",
          title: l10n.t("Open File"),
          arguments: [uri]
        };
      case "added":
        return {
          command: "svn.openHEADFile",
          title: l10n.t("Open File (HEAD)"),
          arguments: [new Resource(uri, type, undefined, "none", true)]
        };
      default:
        return undefined;
    }
  }
}

/** Top-level warning row shown when a repository's remote scan failed. */
class ScanErrorItem extends TreeItem {
  constructor(root: string, message: string) {
    super(
      l10n.t("Remote check failed: {0}", path.basename(root)),
      TreeItemCollapsibleState.None
    );
    this.tooltip = l10n.t(
      "{0}\nThe visible list is stale. Click to retry.",
      message
    );
    this.iconPath = new ThemeIcon("warning");
    this.contextValue = "incomingScanError";
    this.command = {
      command: "svn.incomingChanges.refresh",
      title: l10n.t("Retry")
    };
  }
}

type TreeElement = FolderNode | IncomingChangeItem | ScanErrorItem;

// --- Provider ---

export class IncomingChangesProvider
  implements TreeDataProvider<TreeElement>, Disposable
{
  private _onDidChangeTreeData = new EventEmitter<TreeElement | undefined>();
  readonly onDidChangeTreeData: Event<TreeElement | undefined> =
    this._onDidChangeTreeData.event;

  private disposables: Disposable[] = [];

  /** Per-repository scan failures, shown as warning rows until the next scan. */
  private scanErrors = new Map<string, string>();

  /**
   * In-memory tree/list preference. The previous implementation wrote it to
   * the *global* settings file on every toggle, silently changing the layout
   * in every other window of the same user.
   */
  private treeViewMode: boolean;

  constructor(private sourceControlManager: SourceControlManager) {
    this.treeViewMode = workspace
      .getConfiguration("svn")
      .get<boolean>("incomingChanges.treeView", true);

    this.disposables.push(
      window.registerTreeDataProvider("incomingChanges", this),
      commands.registerCommand("svn.incomingChanges.refresh", () =>
        this.refresh().catch(error =>
          console.warn("SVN: manual incoming-changes refresh failed", error)
        )
      ),
      commands.registerCommand("svn.incomingChanges.toggleView", () =>
        this.toggleViewMode()
      )
    );

    // Status/open/close events already carry fresh data — repaint only.
    // A forced remote re-scan belongs exclusively to the explicit command.
    this.disposables.push(
      sourceControlManager.onDidChangeStatusRepository(() => this.repaint()),
      sourceControlManager.onDidOpenRepository(() => this.repaint()),
      sourceControlManager.onDidCloseRepository(() => this.repaint())
    );
  }

  private get isTreeView(): boolean {
    return this.treeViewMode;
  }

  private toggleViewMode() {
    this.treeViewMode = !this.treeViewMode;
    this.repaint();
  }

  /** Repaint with the data already collected; performs no network traffic. */
  repaint(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  /**
   * Manual refresh: force every open repository to re-scan remote changes and
   * wait for it. Failures are surfaced as warning rows instead of silently
   * presenting the stale list as current.
   */
  async refresh(): Promise<void> {
    this.scanErrors.clear();

    await Promise.all(
      this.sourceControlManager.openRepositories.map(async repo => {
        try {
          await repo.repository.refreshRemoteChangesNow();
        } catch (error) {
          this.scanErrors.set(
            repo.repository.root,
            error instanceof Error ? error.message : String(error)
          );
        }
      })
    );

    this.repaint();
  }

  getTreeItem(element: TreeElement): TreeItem {
    return element;
  }

  /** Collect all remote statuses from all open repositories, with normalized paths */
  private getAllStatuses(): { relPath: string; type: string; repo: any }[] {
    const result: { relPath: string; type: string; repo: any }[] = [];
    for (const repo of this.sourceControlManager.openRepositories) {
      const statuses = repo.repository.remoteChangeStatuses;
      if (!statuses) {
        continue;
      }
      for (const s of statuses) {
        if (!s.reposStatus) {
          continue;
        }
        // Normalize path separators to forward slashes for consistent splitting
        const relPath = s.path.replace(/\\/g, "/");
        result.push({
          relPath,
          type: s.reposStatus.item,
          repo: repo.repository
        });
      }
    }
    return result;
  }

  async getChildren(element?: TreeElement): Promise<TreeElement[]> {
    // Scan failures surface at the root even when nothing else is visible:
    // an empty view must never be indistinguishable from "nothing incoming".
    const errorItems: ScanErrorItem[] = [];
    if (!element) {
      for (const [root, message] of this.scanErrors) {
        errorItems.push(new ScanErrorItem(root, message));
      }
    }

    const allStatuses = this.getAllStatuses();
    if (allStatuses.length === 0) {
      return errorItems;
    }

    // With several working copies open, two repos can contribute the same
    // relative path (`src/a.ts` twice). Always show the owning directory in
    // that case so identical names stay distinguishable.
    const multipleRepos = this.sourceControlManager.openRepositories.length > 1;

    // Flat list mode
    if (!this.isTreeView) {
      if (element) {
        return [];
      }
      return [
        ...errorItems,
        ...allStatuses.map(s => {
          const uri = Uri.file(path.join(s.repo.workspaceRoot, s.relPath));
          return new IncomingChangeItem(uri, s.type, s.repo, true);
        })
      ];
    }

    // Tree mode: build folder hierarchy
    // element.relativePath is the folder prefix (e.g. "src/commands") or "" for root
    const prefix =
      element instanceof FolderNode ? element.relativePath + "/" : "";

    // Filter statuses under this prefix
    const underPrefix = allStatuses.filter(s => {
      if (prefix === "") {
        return true;
      }
      return s.relPath.startsWith(prefix);
    });

    // Collect immediate children (one level deep)
    const folderNames = new Set<string>();
    const directFiles: { relPath: string; type: string; repo: any }[] = [];

    for (const s of underPrefix) {
      const rel =
        prefix === "" ? s.relPath : s.relPath.substring(prefix.length);
      const slashIndex = rel.indexOf("/");
      if (slashIndex === -1) {
        // Direct file under this folder
        directFiles.push(s);
      } else {
        // Subdirectory — take only the first component
        folderNames.add(rel.substring(0, slashIndex));
      }
    }

    const items: TreeElement[] = [...errorItems];

    // Add folder nodes (sorted)
    for (const folderName of Array.from(folderNames).sort()) {
      const folderRelPath = prefix === "" ? folderName : prefix + folderName;
      items.push(new FolderNode(folderRelPath, folderName));
    }

    // Add file nodes
    for (const s of directFiles) {
      const uri = Uri.file(path.join(s.repo.workspaceRoot, s.relPath));
      items.push(new IncomingChangeItem(uri, s.type, s.repo, multipleRepos));
    }

    return items;
  }

  dispose() {
    dispose(this.disposables);
  }
}
