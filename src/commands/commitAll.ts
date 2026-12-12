import { l10n, window } from "vscode";
import { Command } from "./command";
import { SourceControlManager } from "../source_control_manager";
import { commands } from "vscode";
import { inputCommitMessage } from "../messages";

export class CommitAll extends Command {
  constructor() {
    super("svn.commitAll");
  }

  public async execute() {
    const sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      ""
    )) as SourceControlManager;

    const repositories = sourceControlManager.repositories.filter(
      r => r.stagedChanges.resourceStates.length > 0
    );

    if (repositories.length === 0) {
      window.showInformationMessage(
        l10n.t("No staged changes in any repository.")
      );
      return;
    }

    // Must prompt: the front of `inputCommitMessage` replaces a falsy message
    // with the configured template (possibly `undefined`), and with
    // `promptNew: false` the whole call would resolve to `undefined` and this
    // command would silently do nothing when no template is configured.
    const message = await inputCommitMessage(
      "",
      true,
      repositories.flatMap(r =>
        r.stagedChanges.resourceStates.map(s => s.resourceUri.fsPath)
      )
    );
    if (message === undefined) {
      return;
    }

    const results: Array<{ root: string; success: boolean; message: string }> =
      [];

    for (const repository of repositories) {
      try {
        const filePaths = repository.stagedChanges.resourceStates.map(
          s => s.resourceUri.fsPath
        );
        const result = await repository.commitFiles(message, filePaths);
        results.push({
          root: repository.root,
          success: true,
          message: result
        });
        // Clear staged state after successful commit
        repository.stagedUris.clear();
        repository.saveStagedUris();
        await repository.updateModelState();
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
        l10n.t("Committed {0} repository(ies) successfully.", succeeded)
      );
    } else {
      const failedRoots = results
        .filter(r => !r.success)
        .map(r => r.root)
        .join(", ");
      window.showWarningMessage(
        l10n.t(
          "Committed {0} repository(ies), {1} failed: {2}",
          succeeded,
          failed,
          failedRoots
        )
      );
    }
  }
}
