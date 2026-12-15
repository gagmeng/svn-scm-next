import { Command } from "./command";
import { window, Uri, commands, ProgressLocation, l10n } from "vscode";
import { Repository } from "../repository";
import { tempSvnFs } from "../temp_svn_fs";
import { StreamingTextDecoder } from "../encoding";

export class SearchLogByText extends Command {
  constructor() {
    super("svn.searchLogByText", { repository: true });
  }

  public async execute(repository: Repository) {
    const input = await window.showInputBox({ prompt: l10n.t("Search query") });
    if (!input) {
      return;
    }

    const uri = Uri.parse("tempsvnfs:/svn.log");
    tempSvnFs.writeFile(uri, Buffer.from(""), {
      create: true,
      overwrite: true
    });

    await commands.executeCommand<void>("vscode.open", uri);

    return window.withProgress(
      {
        cancellable: true,
        location: ProgressLocation.Notification,
        title: l10n.t("Searching Log")
      },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());

        const decoder = new StreamingTextDecoder();

        try {
          await repository.plainLogByTextStreaming(
            input,
            chunk => {
              const content = decoder.write(chunk);
              tempSvnFs.writeFile(uri, Buffer.from(content, "utf8"), {
                create: true,
                overwrite: true
              });
            },
            controller.signal
          );
          return true;
        } catch (error) {
          if (controller.signal.aborted) {
            progress.report({ message: l10n.t("Search cancelled") });
            return false;
          }

          window.showErrorMessage(
            l10n.t("Unable to search log: {0}", String(error))
          );
          return false;
        }
      }
    );
  }
}
