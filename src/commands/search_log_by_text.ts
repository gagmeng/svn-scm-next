import { Command } from "./command";
import { window, Uri, commands, ProgressLocation, l10n } from "vscode";
import { Repository } from "../repository";
import { tempSvnFs } from "../temp_svn_fs";

export class SearchLogByText extends Command {
  constructor() {
    super("svn.searchLogByText", { repository: true });
  }

  public async execute(repository: Repository) {
    const input = await window.showInputBox({ prompt: "Search query" });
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
        title: "Searching Log"
      },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());

        let content = "";

        try {
          await repository.plainLogByTextStreaming(
            input,
            chunk => {
              content += chunk.toString();
              tempSvnFs.writeFile(uri, Buffer.from(content), {
                create: true,
                overwrite: true
              });
            },
            controller.signal
          );
          return true;
        } catch (error) {
          if (controller.signal.aborted) {
            progress.report({ message: "Search cancelled" });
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
