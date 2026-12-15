import { Command } from "./command";
import { window, Uri, commands, ProgressLocation, l10n } from "vscode";
import { Repository } from "../repository";
import { tempSvnFs } from "../temp_svn_fs";
import { StreamingTextDecoder } from "../encoding";

/**
 * Parse a user-typed date or date range into an svn `-r` argument.
 *
 * Accepted forms: `YYYY-MM-DD` (from that day to HEAD) or
 * `YYYY-MM-DD~YYYY-MM-DD`. SVN's own date syntax wraps a date in braces.
 * Returns undefined for empty input, null for unparseable input.
 */
export function parseDateRangeInput(input: string): string | undefined | null {
  const text = input.trim();
  if (!text) {
    return undefined;
  }

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const parts = text.split("~").map(part => part.trim());

  if (parts.length > 2 || parts.some(part => !datePattern.test(part))) {
    return null;
  }

  if (parts.length === 2) {
    return `{${parts[0]}}:{${parts[1]}}`;
  }
  return `{${parts[0]}}:HEAD`;
}

/**
 * Advanced log search: combine author, message text and a date range into one
 * server-side filtered `svn log`, streamed into a virtual document the same
 * way the plain text search does it.
 */
export class SearchLogAdvanced extends Command {
  constructor() {
    super("svn.searchLogAdvanced", { repository: true });
  }

  public async execute(repository: Repository) {
    const author = await window.showInputBox({
      prompt: l10n.t("Author (leave empty to skip)"),
      ignoreFocusOut: true
    });
    if (author === undefined) {
      return;
    }

    const text = await window.showInputBox({
      prompt: l10n.t("Message keyword (leave empty to skip)"),
      ignoreFocusOut: true
    });
    if (text === undefined) {
      return;
    }

    const dateInput = await window.showInputBox({
      prompt: l10n.t(
        "Date range YYYY-MM-DD~YYYY-MM-DD or a single date (leave empty to skip)"
      ),
      ignoreFocusOut: true
    });
    if (dateInput === undefined) {
      return;
    }

    const range = parseDateRangeInput(dateInput);
    if (range === null) {
      window.showErrorMessage(
        l10n.t("Invalid date format. Use YYYY-MM-DD or YYYY-MM-DD~YYYY-MM-DD.")
      );
      return;
    }

    const searches: string[] = [];
    if (author.trim()) {
      searches.push(author.trim());
    }
    if (text.trim()) {
      searches.push(text.trim());
    }

    if (searches.length === 0 && !range) {
      window.showInformationMessage(
        l10n.t("Provide at least one search criterion.")
      );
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
          await repository.plainLogAdvancedStreaming(
            searches,
            range,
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
