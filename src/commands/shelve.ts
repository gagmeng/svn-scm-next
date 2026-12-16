import { l10n, window } from "vscode";
import { Command } from "./command";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { SourceControlResourceState } from "vscode";

export class Shelve extends Command {
  constructor() {
    super("svn.shelve", { repository: true });
  }

  public async execute(
    repository: Repository,
    ...resourceStates: SourceControlResourceState[]
  ) {
    const selection = resourceStates.filter(
      s => s instanceof Resource
    ) as Resource[];

    if (selection.length === 0) {
      window.showInformationMessage(l10n.t("No files selected to shelve."));
      return;
    }

    const name = await window.showInputBox({
      prompt: l10n.t("Shelve name"),
      placeHolder: l10n.t("e.g. work-in-progress"),
      validateInput: value => {
        if (!value || value.trim().length === 0) {
          return l10n.t("Shelve name is required");
        }
        return undefined;
      }
    });

    if (!name) {
      return;
    }

    const message = await window.showInputBox({
      prompt: l10n.t("Shelve message (optional)"),
      placeHolder: l10n.t("Describe the shelved changes")
    });

    // Esc dismisses the box with `undefined`: that is a cancel, not an empty
    // message. Shelving anyway would rewrite the working copy the user
    // believed they had left alone.
    if (message === undefined) {
      return;
    }

    const files = selection.map(r => r.resourceUri.fsPath);

    try {
      await repository.shelve(name.trim(), files, message);
      window.showInformationMessage(
        l10n.t("Shelved {0} file(s) as '{1}'", files.length, name.trim())
      );
    } catch (error: unknown) {
      console.error(error);
      window.showErrorMessage(l10n.t("Shelve failed: {0}", String(error)));
    }
  }
}
