import * as path from "path";
import { Uri, window, l10n } from "vscode";
import { configuration } from "../helpers/configuration";
import { Command } from "./command";

export class Resolved extends Command {
  constructor() {
    super("svn.resolved");
  }

  public async execute(uri: Uri) {
    if (!uri) {
      return;
    }

    // The declared setting is `svn.conflicts.autoResolve`; the singular
    // `conflict.autoResolve` was never registered, so it silently never
    // applied.
    const autoResolve = configuration.get<boolean>("conflicts.autoResolve");

    if (!autoResolve) {
      const basename = path.basename(uri.fsPath);
      const yes = l10n.t("Yes");
      const pick = await window.showWarningMessage(
        l10n.t('Mark the conflict as resolved for "{0}"?', basename),
        { modal: true },
        yes,
        l10n.t("No")
      );

      if (pick !== yes) {
        return;
      }
    }

    const uris = [uri];

    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const files = resources.map(resource => resource.fsPath);

      await repository.resolve(files, "working");
      // Force refresh to ensure conflict status is cleared
      await repository.status();
    });
  }
}
