import { l10n, window } from "vscode";
import { Command } from "./command";
import { SourceControlManager } from "../source_control_manager";
import { commands } from "vscode";

export class UpdateAll extends Command {
  constructor() {
    super("svn.updateAll");
  }

  public async execute() {
    const sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      ""
    )) as SourceControlManager;

    const repositories = sourceControlManager.repositories;

    if (repositories.length === 0) {
      window.showInformationMessage(l10n.t("No SVN repositories found."));
      return;
    }

    const results: Array<{ root: string; success: boolean; message: string }> =
      [];

    for (const repository of repositories) {
      try {
        const result = await repository.updateRevision();
        results.push({
          root: repository.root,
          success: true,
          message: result
        });
      } catch (error: unknown) {
        results.push({
          root: repository.root,
          success: false,
          message: String(error)
        });
      }
    }

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    if (failed === 0) {
      window.showInformationMessage(
        l10n.t("Updated {0} repository(ies) successfully.", succeeded)
      );
    } else {
      const failedRoots = results
        .filter(r => !r.success)
        .map(r => r.root)
        .join(", ");
      window.showWarningMessage(
        l10n.t(
          "Updated {0} repository(ies), {1} failed: {2}",
          succeeded,
          failed,
          failedRoots
        )
      );
    }
  }
}
