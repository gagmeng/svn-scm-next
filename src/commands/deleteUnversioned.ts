import * as path from "path";
import { l10n, SourceControlResourceState, window } from "vscode";
import { Status } from "../common/types";
import { lstat, unlink } from "../fs";
import { confirmAction } from "../input/confirm";
import { deleteDirectory, normalizePath } from "../util";
import { Command } from "./command";

export class DeleteUnversioned extends Command {
  constructor() {
    super("svn.deleteUnversioned");
  }

  public async execute(...resourceStates: SourceControlResourceState[]) {
    // SCM 多选可能来自不同分组，不能把受版本控制的路径交给物理删除操作。
    const selection = (await this.getResourceStates(resourceStates)).filter(
      item =>
        item.type === Status.UNVERSIONED &&
        !item.remote &&
        item.resourceUri.scheme === "file"
    );
    if (!selection.length) return;
    const uris = [
      ...new Map(
        selection.map(({ resourceUri }) => [
          normalizePath(resourceUri.fsPath),
          resourceUri
        ])
      ).values()
    ];
    const directories = new Map<string, boolean>();
    let dirCount = 0;
    for (const uri of uris) {
      try {
        const directory = (await lstat(uri.fsPath)).isDirectory();
        directories.set(uri.fsPath, directory);
        if (directory) dirCount++;
      } catch {
        // 无法确认原始类型的目标不参与删除，确认后统一报告。
      }
    }
    const confirmed = await confirmAction(
      dirCount > 0
        ? l10n.t(
            "Delete {0} selected item(s), including {1} folder(s) with all their contents? This cannot be undone.",
            uris.length,
            dirCount
          )
        : l10n.t(
            "Delete {0} selected file(s)? This cannot be undone.",
            uris.length
          ),
      l10n.t("Delete selected unversioned items")
    );
    if (!confirmed) return;

    // 确认期间可能执行过 svn add，或文件被换成目录。查不到状态时不能回退到 SCM 缓存。
    const pending = new Set(uris);
    const failures: string[] = [];
    await this.runByRepository(uris, async (repository, targets) => {
      const root = repository.workspaceRoot;
      let current: Set<string>;
      try {
        const statuses = await repository.getStatusForPaths(
          targets.map(uri => uri.fsPath),
          "empty"
        );
        current = new Set(
          statuses
            .filter(item => item.status === Status.UNVERSIONED)
            .map(item => normalizePath(path.resolve(root, item.path)))
        );
      } catch (error) {
        console.error("SVN: unable to verify unversioned paths", root, error);
        return;
      }
      for (const uri of targets) {
        const file = uri.fsPath;
        if (!current.has(normalizePath(file))) continue;
        try {
          const stat = await lstat(file);
          if (stat.isDirectory() !== directories.get(file)) continue;
          if (stat.isDirectory()) await deleteDirectory(file);
          else await unlink(file);
        } catch (error) {
          failures.push(
            `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`
          );
          console.error("SVN: failed to delete unversioned file", file, error);
        }
        pending.delete(uri);
      }
    });
    if (pending.size) {
      window.showWarningMessage(
        l10n.t(
          "Skipped deletion because the path changed or could not be verified as unversioned: {0}",
          [...pending].map(uri => uri.fsPath).join(", ")
        )
      );
    }
    if (failures.length) {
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
