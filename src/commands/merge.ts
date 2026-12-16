import { window, l10n } from "vscode";
import { IBranchItem } from "../common/types";
import { isTrunk, selectBranch } from "../helpers/branch";
import { configuration } from "../helpers/configuration";
import { Repository } from "../repository";
import SvnError from "../svnError";
import { svnErrorCodes } from "../svn";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Merge extends Command {
  constructor() {
    super("svn.merge", { repository: true });
  }

  public async execute(repository: Repository) {
    const branch = await selectBranch(repository);

    if (!branch) {
      return;
    }

    await this.merge(repository, branch);
  }

  async merge(repository: Repository, branch: IBranchItem, retried = false) {
    let reintegrate = false;
    if (isTrunk(repository.currentBranch)) {
      reintegrate = true;
    }

    try {
      await repository.merge(branch.path, reintegrate);
    } catch (error: unknown) {
      const err = error as any;
      const stderr: string =
        typeof err === "object" && err !== null
          ? err.stderrFormated || err.stderr || ""
          : "";

      if (stderr.includes("try updating first") && !retried) {
        const yes = l10n.t("Yes");
        const answer = await window.showErrorMessage(
          l10n.t(
            "Seems like you need to update first prior to merging. Would you like to update now and try merging again?"
          ),
          yes,
          l10n.t("No")
        );
        if (answer !== yes) {
          return;
        }

        // Update *this* working copy directly: routing through the
        // `svn.update` command re-prompts for a repository in multi-root
        // workspaces and its cancel path used to be invisible here, so a
        // dismissed or failed update still led straight into the merge.
        const ignoreExternals = configuration.get<boolean>(
          "update.ignoreExternals",
          false
        );
        try {
          await repository.updateRevision(ignoreExternals, true);
        } catch (updateError: unknown) {
          if (
            updateError instanceof SvnError &&
            updateError.svnErrorCode === svnErrorCodes.Cancelled
          ) {
            window.showInformationMessage(
              l10n.t("Update cancelled; merge not retried.")
            );
            return;
          }
          await handleSvnError(updateError, "update", repository.root);
          return;
        }

        // Exactly one retry: if svn still demands an update afterwards, the
        // next failure surfaces through the normal error path instead of an
        // update/merge prompt loop.
        await this.merge(repository, branch, true);
        return;
      }

      // Anything else goes through the shared handler, which maps known SVN
      // error codes to actionable messages instead of dumping raw stderr.
      await handleSvnError(error, "merge", repository.root);
    }
  }
}
