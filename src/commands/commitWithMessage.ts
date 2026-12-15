import { window, l10n } from "vscode";
import { stagedCommit } from "../helpers/commitPaths";
import { inputCommitMessage } from "../messages";
import { Repository } from "../repository";
import { Command } from "./command";
import { HookError } from "../helpers/hooks";
import { handleSvnError } from "../svnErrorHandler";

export class CommitWithMessage extends Command {
  constructor() {
    super("svn.commitWithMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    const group = stagedCommit(repository);
    if (!group.paths.length) {
      window.showInformationMessage(
        l10n.t("No staged changes to commit. Please stage files first.")
      );
      return;
    }
    const message = await inputCommitMessage(repository.inputBox.value, false);
    if (message === undefined) {
      return;
    }
    try {
      const result = await group.commit(message);
      window.showInformationMessage(result);
      repository.inputBox.value = "";
    } catch (error: unknown) {
      console.error(error);
      if (error instanceof HookError) {
        window.showErrorMessage(
          l10n.t(
            "Pre-commit check failed ({0}): {1}",
            error.hookName,
            error.message
          )
        );
      } else {
        await handleSvnError(error, "commitWithMessage", repository.root);
      }
    }
  }
}
