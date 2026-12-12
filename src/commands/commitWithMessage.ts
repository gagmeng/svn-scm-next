import * as path from "path";
import { window, l10n } from "vscode";
import { Status } from "../common/types";
import { inputCommitMessage } from "../messages";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { Command } from "./command";
import { HookError } from "../helpers/hooks";
import { handleSvnError } from "../svnErrorHandler";

export class CommitWithMessage extends Command {
  constructor() {
    super("svn.commitWithMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    const resourceStates = repository.stagedChanges.resourceStates;

    if (resourceStates.length === 0) {
      window.showInformationMessage(
        l10n.t("No staged changes to commit. Please stage files first.")
      );
      return;
    }

    const filePaths = resourceStates.map(state => {
      return state.resourceUri.fsPath;
    });

    const message = await inputCommitMessage(
      repository.inputBox.value,
      false,
      filePaths
    );
    if (message === undefined) {
      return;
    }

    // If files is renamed, the commit need previous file
    resourceStates.forEach(state => {
      if (state instanceof Resource) {
        if (state.type === Status.ADDED && state.renameResourceUri) {
          filePaths.push(state.renameResourceUri.fsPath);
        }

        let dir = path.dirname(state.resourceUri.fsPath);
        let parent = repository.getResourceFromFile(dir);

        while (parent) {
          if (parent.type === Status.ADDED) {
            filePaths.push(dir);
          }
          dir = path.dirname(dir);
          parent = repository.getResourceFromFile(dir);
        }
      }
    });

    try {
      const result = await repository.commitFiles(message, filePaths);

      // Only forget the staged entries once the commit actually succeeded:
      // deleting them before the commit would throw away the user's selection
      // when it fails (bad auth, a hook rejecting the commit, a conflict), so
      // the retry needs everything re-staged by hand.
      for (const state of resourceStates) {
        repository.stagedUris.delete(
          repository.normalizeStageKey(state.resourceUri.fsPath)
        );
      }
      repository.saveStagedUris();
      await repository.updateModelState();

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
