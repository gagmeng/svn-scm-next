import { commands, l10n, window } from "vscode";
import { stagedCommit } from "../helpers/commitPaths";
import { commitWithOutOfDateRecovery } from "../helpers/commitRecovery";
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
    const entries = manager.repositories
      .map(repository => ({ repository, group: stagedCommit(repository) }))
      .filter(entry => entry.group.paths.length);
    const groups = entries.map(entry => entry.group);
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
    const skipped: string[] = [];
    for (const { repository, group } of entries) {
      try {
        const outcome = await commitWithOutOfDateRecovery(repository, () =>
          group.commit(message)
        );
        // `undefined` means the user cancelled or only updated this
        // repository; it is reported as not committed but not as a failure.
        if (outcome === undefined) {
          skipped.push(group.root);
        }
      } catch (error) {
        failed.push(group.root);
        console.error(error);
      }
    }
    const committed = groups.length - failed.length - skipped.length;
    if (!failed.length && !skipped.length) {
      window.showInformationMessage(
        l10n.t("Committed {0} repository(ies) successfully.", groups.length)
      );
    } else if (!failed.length) {
      window.showInformationMessage(
        l10n.t(
          "Committed {0} repository(ies); {1} skipped: {2}",
          committed,
          skipped.length,
          skipped.join(", ")
        )
      );
    } else {
      window.showWarningMessage(
        l10n.t(
          "Committed {0} repository(ies), {1} failed: {2}",
          committed,
          failed.length,
          failed.join(", ")
        )
      );
    }
  }
}
