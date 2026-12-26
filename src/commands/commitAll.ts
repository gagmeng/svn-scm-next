import { commands, l10n, window } from "vscode";
import { stagedCommit } from "../helpers/commitPaths";
import { SourceControlManager } from "../source_control_manager";
import { Command } from "./command";
import { commitGroups } from "./commit";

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
    await commitGroups(groups, "allStaged");
  }
}
