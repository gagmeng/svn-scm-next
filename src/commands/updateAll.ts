import { l10n, window } from "vscode";
import { Command } from "./command";
import { SourceControlManager } from "../source_control_manager";
import { commands } from "vscode";
import { configuration } from "../helpers/configuration";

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

    // Same externals policy as the single-repository `svn.update`: passing
    // nothing used the method's own default (`false`) and silently updated
    // external checkouts the per-repo command would have skipped.
    const ignoreExternals = configuration.get<boolean>(
      "update.ignoreExternals",
      false
    );

    const results: Array<{ root: string; success: boolean; message: string }> =
      [];

    for (const repository of repositories) {
      try {
        const result = await repository.updateRevision(ignoreExternals, true);
        results.push({
          root: repository.root,
          success: true,
          message: result
        });
      } catch (error: unknown) {
        // A user-cancelled update is neither a success nor a failure of svn;
        // report it as its own outcome so the summary does not mislead.
        const cancelled =
          typeof error === "object" &&
          error !== null &&
          (error as { svnErrorCode?: string }).svnErrorCode === "ECANCELLED";
        results.push({
          root: repository.root,
          success: false,
          message: cancelled ? l10n.t("Update cancelled.") : String(error)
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
