import { l10n, SourceControlResourceState, window } from "vscode";
import { getConflictPickOptions } from "../conflictItems";
import { Resource } from "../resource";
import { Command } from "./command";

export class Resolve extends Command {
  constructor() {
    super("svn.resolve");
  }

  public async execute(...resourceStates: SourceControlResourceState[]) {
    const selection = await this.getResourceStates(resourceStates);

    if (selection.length === 0) {
      return;
    }
    // Content-oriented accepts (`mine-full`…) only make sense for text
    // conflicts; narrow the menu when the selection is uniformly one kind.
    const kinds = new Set(
      selection.map(r => (r instanceof Resource ? r.conflictKind : undefined))
    );
    const uniformKind = kinds.size === 1 ? [...kinds][0] : undefined;

    const picks = getConflictPickOptions(uniformKind);

    const choice = await window.showQuickPick(picks, {
      placeHolder: l10n.t("Select conflict option")
    });

    if (!choice) {
      return;
    }

    const uris = selection.map(resource => resource.resourceUri);

    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const files = resources.map(resource => resource.fsPath);

      await repository.resolve(files, choice.label);
      // Force refresh to ensure conflict status is cleared
      await repository.status();
    });
  }
}
