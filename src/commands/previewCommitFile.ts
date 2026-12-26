import * as path from "path";
import * as semver from "semver";
import { commands, FilePermission, Uri, window, l10n } from "vscode";
import { lstat } from "../fs";
import { normalizePath } from "../util";
import { Command } from "./command";
import { tempSvnFs } from "../temp_svn_fs";
import { SourceControlManager } from "../source_control_manager";
import { handleSvnError } from "../svnErrorHandler";

/**
 * Show one file's pending changes as a patch, from the commit dialog.
 *
 * The dialog lists the paths about to be committed; before this, the only way
 * to see *what* had changed in one of them was to cancel the commit, open the
 * file and diff it by hand. `svn diff` is what the commit itself sends, so a
 * preview cannot disagree with reality — unlike a `vscode.diff` between the
 * file and its BASE, which misses property and scheduling changes (an added
 * file shows an empty BASE, a deleted one has no text at all).
 */
export class PreviewCommitFile extends Command {
  constructor() {
    super("svn.previewCommitFile");
  }

  public async execute(file?: string, root?: string) {
    // The webview passes the file's absolute path; invoked from the palette
    // there is no argument and nothing to preview.
    if (!file) {
      return false;
    }

    const sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      ""
    )) as SourceControlManager;
    const uri = Uri.file(file);
    const repository = sourceControlManager.getRepository(uri);
    if (!repository || (root && root !== repository.workspaceRoot)) {
      window.showWarningMessage(
        l10n.t("{0} is not under version control", file)
      );
      return false;
    }

    try {
      const svn = repository.repository;
      const relative = path.relative(svn.workspaceRoot, file) || ".";
      const stat = await lstat(file).catch(() => undefined);
      const args = ["diff", "--internal-diff", "--depth", "empty"];
      if (
        stat?.isDirectory() &&
        semver.satisfies(sourceControlManager.svn.version, ">= 1.8")
      ) {
        args.push("--properties-only");
      }
      // 显式区分 BASE 和工作副本，避免旧版 diff 把转义用的 @ 当作文件名。
      args.push(`--old=${relative}@BASE`, `--new=${relative}@`);
      const { stdout } = await svn.exec(args);
      // SVN 1.9.7 对新增目录即使指定空深度也会返回子项的差异和属性。
      // 已删除的路径也可能是目录。只保留目标自身的所有 Index 分段。
      const content =
        stat && !stat.isDirectory()
          ? stdout
          : stdout
              .split(/(?=^Index: )/m)
              .filter(section => {
                const header = /^Index: (.*)/.exec(section);
                return (
                  header && normalizePath(header[1]) === normalizePath(relative)
                );
              })
              .join("");
      if (!content.trim()) {
        // Listed for commit because of a property or scheduling change while
        // the text itself is identical.
        window.showInformationMessage(l10n.t("No text changes in {0}.", file));
        return false;
      }

      const target = tempSvnFs.createTempDocument(
        "commit-preview",
        encodeURIComponent(`${path.basename(file)}.diff`),
        content
      );
      // TempSvnFs returns the live file entry. Only this review document is
      // read-only; other temporary editors keep their normal permissions.
      tempSvnFs.stat(target).permissions = FilePermission.Readonly;
      await window.showTextDocument(target, { preview: true });
      return true;
    } catch (error) {
      await handleSvnError(error, "previewCommitFile");
      return false;
    }
  }
}
