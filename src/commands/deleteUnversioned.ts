import * as path from "path";
import { l10n, SourceControlResourceState, window } from "vscode";
import { exists, lstat, unlink } from "../fs";
import { deleteDirectory } from "../util";
import { Command } from "./command";

export class DeleteUnversioned extends Command {
  constructor() {
    super("svn.deleteUnversioned");
  }

  public async execute(...resourceStates: SourceControlResourceState[]) {
    const selection = await this.getResourceStates(resourceStates);
    if (selection.length === 0) {
      return;
    }
    const uris = selection.map(resource => resource.resourceUri);
    const yes = l10n.t("Yes");
    const answer = await window.showWarningMessage(
      l10n.t("Would you like to delete selected files?"),
      { modal: true },
      yes,
      l10n.t("No")
    );
    if (answer === yes) {
      const failures: string[] = [];

      for (const uri of uris) {
        const fsPath = uri.fsPath;

        try {
          if (!(await exists(fsPath))) {
            continue;
          }

          const stat = await lstat(fsPath);

          if (stat.isDirectory()) {
            deleteDirectory(fsPath);
          } else {
            await unlink(fsPath);
          }
        } catch (error) {
          // 文件被其他进程占用（Windows 上很常见）时，静默失败会让用户以为
          // 已经删掉。收集起来一次报告，逐条记录原因。
          failures.push(
            `${path.basename(fsPath)}: ${error instanceof Error ? error.message : String(error)}`
          );
          console.error(
            "SVN: failed to delete unversioned file",
            fsPath,
            error
          );
        }
      }

      if (failures.length > 0) {
        window.showErrorMessage(
          l10n.t(
            "Could not delete {0} file(s): {1}",
            failures.length,
            failures.join("; ")
          )
        );
      }
    }
  }
}
