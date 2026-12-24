import * as path from "path";
import { SourceControlResourceState, Uri, window, l10n } from "vscode";
import { collectCommitPaths } from "../helpers/commitPaths";
import { commitWithOutOfDateRecovery } from "../helpers/commitRecovery";
import {
  extractExplorerUris,
  resolveCommitTargets
} from "../helpers/explorerTargets";
import { HookError } from "../helpers/hooks";
import { inputCommitMessage } from "../messages";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Commit extends Command {
  constructor(commandName = "svn.commit") {
    super(commandName);
  }

  public async execute(...resources: any[]) {
    const explorerUris = extractExplorerUris(resources);
    if (explorerUris) {
      await this.commitExplorer(explorerUris);
      return;
    }

    const selection = new Map<Uri, Resource>();
    for (const state of await this.getResourceStates(
      resources as SourceControlResourceState[]
    )) {
      selection.set(state.resourceUri, state);
    }

    await this.runByRepository(
      [...selection.keys()],
      async (repository, uris) => {
        const paths = collectCommitPaths(
          repository,
          uris.map(uri => selection.get(uri)!)
        );
        await this.commitPaths(repository, paths);
      }
    );
  }

  private async commitExplorer(uris: Uri[]) {
    await this.runByRepository(uris, async (repository, resources) => {
      const targets = await resolveCommitTargets(repository, resources);

      if (targets.unversioned.length > 0) {
        window.showWarningMessage(
          l10n.t(
            "{0} is not under version control",
            targets.unversioned.map(uri => path.basename(uri.fsPath)).join(", ")
          )
        );
      }

      if (targets.resources.length === 0) {
        if (targets.unversioned.length === 0) {
          window.showInformationMessage(
            l10n.t("There are no changes to commit.")
          );
        }
        return;
      }

      const paths = collectCommitPaths(repository, targets.resources);
      await this.commitPaths(repository, paths);
    });
  }

  private async commitPaths(repository: Repository, paths: string[]) {
    try {
      const message = await inputCommitMessage(
        repository.inputBox.value,
        true,
        [{ root: repository.workspaceRoot, paths }]
      );

      if (message === undefined) {
        return;
      }

      repository.inputBox.value = message;

      // Out-of-date commit: offer to update and retry once; a second
      // failure goes to the normal error handler so a still conflicting
      // working copy cannot loop the prompt.
      const result = await commitWithOutOfDateRecovery(repository, () =>
        repository.commitFiles(message, paths)
      );
      if (result !== undefined) {
        // `svn commit --depth empty` on a target with nothing left to send
        // succeeds with empty stdout; still clear the input box, but do not
        // pop an empty notification.
        if (result.trim()) {
          window.showInformationMessage(result);
        }
        repository.inputBox.value = "";
      }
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
        await handleSvnError(error, "commit", repository.root);
      }
    }
  }
}
