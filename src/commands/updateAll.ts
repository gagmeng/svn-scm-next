import { commands, l10n, window } from "vscode";
import { configuration } from "../helpers/configuration";
import { SourceControlManager } from "../source_control_manager";
import { isCancellationError } from "../cancellation";
import { Command } from "./command";

export class UpdateAll extends Command {
  constructor() {
    super("svn.updateAll");
  }

  public async execute() {
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    const repositories = manager.repositories;
    if (repositories.length === 0) {
      window.showInformationMessage(l10n.t("No SVN repositories found."));
      return;
    }

    const ignoreExternals = configuration.get<boolean>(
      "update.ignoreExternals",
      true
    );
    const failed: string[] = [];
    let cancelled = 0;
    for (const repository of repositories) {
      try {
        await repository.updateRevision(ignoreExternals, true);
      } catch (error) {
        if (isCancellationError(error)) {
          cancelled++;
        } else {
          failed.push(repository.root);
        }
      }
    }

    const succeeded = repositories.length - failed.length - cancelled;
    if (failed.length) {
      window.showWarningMessage(
        l10n.t(
          "Updated {0} repository(ies), {1} cancelled, {2} failed: {3}",
          succeeded,
          cancelled,
          failed.length,
          failed.join(", ")
        )
      );
    } else if (cancelled) {
      window.showInformationMessage(
        l10n.t(
          "Updated {0} repository(ies), {1} cancelled.",
          succeeded,
          cancelled
        )
      );
    } else if (configuration.get<boolean>("showUpdateMessage", true)) {
      window.showInformationMessage(
        l10n.t("Updated {0} repository(ies) successfully.", succeeded)
      );
    }
  }
}
