import * as path from "path";
import {
  TreeDataProvider,
  Disposable,
  TreeItem,
  commands,
  l10n,
  EventEmitter,
  window
} from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { ISvnPathChange, Status } from "../common/types";
import { openDiff, changeIcon, openFileRemote } from "./common";
import { dispose } from "../util";

export class BranchChangesProvider
  implements TreeDataProvider<ISvnPathChange>, Disposable
{
  private _dispose: Disposable[] = [];
  private _onDidChangeTreeData = new EventEmitter<ISvnPathChange | undefined>();
  public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private model: SourceControlManager) {
    this._dispose.push(
      window.registerTreeDataProvider("branchchanges", this),
      commands.registerCommand(
        "svn.branchchanges.openDiff",
        this.openDiffCmd,
        this
      ),
      commands.registerCommand(
        "svn.branchchanges.refresh",
        () => this._onDidChangeTreeData.fire(undefined),
        this
      ),
      this.model.onDidChangeRepository(() =>
        this._onDidChangeTreeData.fire(undefined)
      )
    );
  }

  dispose() {
    dispose(this._dispose);
  }

  getTreeItem(element: ISvnPathChange): TreeItem | Thenable<TreeItem> {
    const file = element.localPath.fsPath;
    return {
      label: path.basename(file),
      description: path.dirname(file),
      command: {
        command: "svn.branchchanges.openDiff",
        title: l10n.t("Show changes"),
        arguments: [element]
      },
      iconPath: changeIcon(element.item),
      tooltip: `${element.oldPath.fsPath.replace(element.repo.fsPath, "")}@r${
        element.oldRevision
      } → ${element.newPath.fsPath.replace(element.repo.fsPath, "")}@r${
        element.newRevision
      }`
    };
  }

  getChildren(element?: ISvnPathChange): Promise<ISvnPathChange[]> {
    if (element !== undefined) {
      return Promise.resolve([]);
    }

    const changes: Promise<ISvnPathChange[]>[] = [];

    for (const repo of this.model.repositories) {
      changes.push(repo.getChanges());
    }

    return Promise.all(changes).then(value =>
      value.reduce((prev, curr) => prev.concat(curr), [])
    );
  }

  public async openDiffCmd(element: ISvnPathChange) {
    const repo = await this.model.getRemoteRepository(element.repo);

    if (element.item === Status.MODIFIED) {
      return openDiff(
        repo,
        element.oldPath,
        element.oldRevision,
        element.newRevision,
        element.newPath
      );
    }
    if (element.item === Status.ADDED) {
      return openFileRemote(repo, element.newPath, element.newRevision);
    }
  }
}
