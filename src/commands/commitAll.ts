import { commands, l10n, window } from "vscode";
import { stagedCommit } from "../helpers/commitPaths";
import { inputCommitMessage } from "../messages";
import { SourceControlManager } from "../source_control_manager";
import { Command } from "./command";

export class CommitAll extends Command {
  constructor() {
    super("svn.commitAll");
  }

  public async execute() {
    const manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    const groups = manager.repositories
      .map(stagedCommit)
      .filter(group => group.paths.length);
    if (!groups.length) {
      window.showInformationMessage(
        l10n.t("No staged changes in any repository.")
      );
      return;
    }

    const message = await inputCommitMessage("", true, groups);
    if (message === undefined) {
      return;
    }

    const failed: string[] = [];
    for (const group of groups) {
      try {
        await group.commit(message);
      } catch (error) {
        failed.push(group.root);
        console.error(error);
      }
    }
    if (!failed.length) {
      window.showInformationMessage(
        l10n.t("Committed {0} repository(ies) successfully.", groups.length)
      );
    } else {
      window.showWarningMessage(
        l10n.t(
          "Committed {0} repository(ies), {1} failed: {2}",
          groups.length - failed.length,
          failed.length,
          failed.join(", ")
        )
      );
    }
  }
}
