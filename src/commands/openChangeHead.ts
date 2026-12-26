import * as path from "path";
import {
  FilePermission,
  l10n,
  SourceControlResourceState,
  Uri,
  window
} from "vscode";
import { PropStatus } from "../common/types";
import { Resource } from "../resource";
import { handleSvnError } from "../svnErrorHandler";
import { tempSvnFs } from "../temp_svn_fs";
import { Command } from "./command";

export class OpenChangeHead extends Command {
  constructor() {
    super("svn.openChangeHead");
  }

  public async execute(
    arg?:
      | Resource
      | Uri
      | { uri: Uri; type: string }
      | { resourceUri: Uri; props?: string },
    ...resourceStates: SourceControlResourceState[]
  ) {
    // 目录不能打开文本差异；文件属性也不会出现在普通文本比较中。
    if (
      arg &&
      "resourceUri" in arg &&
      arg.resourceUri instanceof Uri &&
      arg.props === PropStatus.MODIFIED &&
      (!(arg instanceof Resource) || arg.remote)
    ) {
      await this.runByRepository(arg.resourceUri, async (repo, uri) => {
        const target = path.relative(repo.workspaceRoot, uri.fsPath) || ".";
        try {
          const { stdout } = await repo.repository.exec([
            "diff",
            "--internal-diff",
            "--depth",
            "empty",
            `--old=${target}@BASE`,
            `--new=${target}@HEAD`
          ]);
          if (!stdout.trim()) {
            window.showInformationMessage(
              l10n.t("No changes to compare with BASE.")
            );
            return;
          }
          const doc = tempSvnFs.createTempDocument(
            "incoming",
            encodeURIComponent(path.basename(uri.fsPath) + ".diff"),
            stdout
          );
          tempSvnFs.stat(doc).permissions = FilePermission.Readonly;
          await window.showTextDocument(doc, {
            preview: true,
            preserveFocus: true
          });
        } catch (error) {
          await handleSvnError(error, "diff", repo.root);
        }
      });
      return;
    }
    return this.openChange(arg, "HEAD", resourceStates);
  }
}
