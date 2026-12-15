import { SourceControlResourceState, Uri, window, l10n } from "vscode";
import { collectCommitPaths } from "../helpers/commitPaths";
import { inputCommitMessage } from "../messages";
import { Resource } from "../resource";
import { Command } from "./command";
import { HookError } from "../helpers/hooks";
import { handleSvnError } from "../svnErrorHandler";

export class Commit extends Command {
  constructor() {
    super("svn.commit");
  }

  public async execute(...resources: SourceControlResourceState[]) {
    const selection = new Map<Uri, Resource>();
    for (const state of await this.getResourceStates(resources)) {
      selection.set(state.resourceUri, state);
    }

    await this.runByRepository(
      [...selection.keys()],
      async (repository, uris) => {
        const paths = collectCommitPaths(
          repository,
          uris.map(uri => selection.get(uri)!)
        );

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

          const result = await repository.commitFiles(message, paths);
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
            await handleSvnError(error, "commit", repository.root);
          }
        }
      }
    );
  }
}
