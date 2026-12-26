import { window, l10n } from "vscode";
import { stagedCommit } from "../helpers/commitPaths";
import { Repository } from "../repository";
import { Command } from "./command";
import { commitGroups } from "./commit";

export class CommitWithMessage extends Command {
  constructor() {
    super("svn.commitWithMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    const group = stagedCommit(repository);
    if (!group.paths.length) {
      window.showInformationMessage(
        l10n.t("No staged changes. Stage the changes you want to commit first.")
      );
      return;
    }
    await commitGroups([group], "quick");
  }
}
