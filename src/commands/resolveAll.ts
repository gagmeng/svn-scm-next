import { window, l10n } from "vscode";
import { getConflictPickOptions } from "../conflictItems";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class ResolveAll extends Command {
  constructor() {
    super("svn.resolveAll", { repository: true });
  }

  public async execute(repository: Repository) {
    const conflicts = repository.conflicts.resourceStates;

    if (!conflicts.length) {
      window.showInformationMessage(l10n.t("No Conflicts"));
    }

    for (const conflict of conflicts) {
      const placeHolder = l10n.t(
        "Select conflict option for {0}",
        conflict.resourceUri.fsPath
      );
      // `mine-full`-style answers are meaningless for property/tree
      // conflicts; offer only what this conflict kind understands.
      const kind =
        conflict instanceof Resource ? conflict.conflictKind : undefined;
      const picks = getConflictPickOptions(kind);

      const choice = await window.showQuickPick(picks, { placeHolder });

      if (!choice) {
        return;
      }

      try {
        const response = await repository.resolve(
          // fsPath, not `.path`: on Windows the latter keeps a leading
          // slash (`/c:/…`) which svn does not accept as a local target.
          [conflict.resourceUri.fsPath],
          choice.label
        );
        window.showInformationMessage(response);
      } catch (error: unknown) {
        await handleSvnError(error, "resolve", repository.root);
      }
    }
  }
}
