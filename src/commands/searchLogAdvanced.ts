import { Command } from "./command";
import { window, Uri, commands, ProgressLocation, l10n } from "vscode";
import { ISvnLogEntry } from "../common/types";
import { Repository } from "../repository";
import { tempSvnFs } from "../temp_svn_fs";

/**
 * Render parsed log entries in `svn log`'s plain-text shape, for the virtual
 * result document.
 *
 * The advanced search no longer streams svn's own stdout: `--search` matches
 * across author, message *and* changed paths, so the raw stream can list a
 * commit whose author field never contained the author criterion at all.
 * Filtering fields precisely requires the structured (XML) form, which is
 * parsed as a whole and rendered here.
 */
export function renderPlainLog(entries: ISvnLogEntry[]): string {
  const separator = "-".repeat(72);
  const chunks: string[] = [];

  for (const entry of entries) {
    const msg = entry.msg ?? "";
    const lineCount = msg.length === 0 ? 0 : msg.split(/\r?\n/).length;
    chunks.push(
      `${separator}\n` +
        `r${entry.revision} | ${entry.author ?? ""} | ${entry.date ?? ""} | ` +
        `${lineCount} ${lineCount === 1 ? "line" : "lines"}\n\n` +
        msg
    );
  }

  if (chunks.length === 0) {
    return "";
  }

  return chunks.join("\n") + `\n${separator}\n`;
}

/**
 * Field-precise filtering on top of the server-side prefilter.
 *
 * `svn log --search(-and)` matches author, message and changed paths as one
 * bag; these rules are what the input boxes actually promise:
 * author is an exact (case-insensitive) identity, the message keyword is a
 * case-insensitive substring of the commit message only.
 */
export function matchesAdvancedCriteria(
  entry: ISvnLogEntry,
  author: string,
  message: string
): boolean {
  if (author && (entry.author ?? "").toLowerCase() !== author.toLowerCase()) {
    return false;
  }
  if (
    message &&
    !(entry.msg ?? "").toLowerCase().includes(message.toLowerCase())
  ) {
    return false;
  }
  return true;
}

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
      prompt: l10n.t("Author, exact name (leave empty to skip)"),
      ignoreFocusOut: true
    });
    if (author === undefined) {
      return;
    }

    const text = await window.showInputBox({
      prompt: l10n.t("Message keyword, substring (leave empty to skip)"),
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

        try {
          const entries = await repository.logAdvancedXml(
            searches,
            range,
            controller.signal
          );

          // The server prefilter narrowed the volume; the field semantics
          // (exact author, message substring) are applied precisely here.
          const authorNeedle = author.trim();
          const textNeedle = text.trim();
          const matches = entries.filter(entry =>
            matchesAdvancedCriteria(entry, authorNeedle, textNeedle)
          );

          const content = renderPlainLog(matches);
          tempSvnFs.writeFile(uri, Buffer.from(content, "utf8"), {
            create: true,
            overwrite: true
          });

          // An empty document must not pose as a successful search: say so.
          if (matches.length === 0) {
            window.showInformationMessage(
              l10n.t("No revisions match the search criteria.")
            );
          }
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
