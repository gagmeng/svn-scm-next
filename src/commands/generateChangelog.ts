import { commands, l10n, ProgressLocation, Uri, window } from "vscode";
import { AIProvider } from "../ai/aiProvider";
import { isCancellationError } from "../cancellation";
import { Repository } from "../repository";
import { tempSvnFs } from "../temp_svn_fs";
import { Command } from "./command";
import { ensureAiDisclosure } from "./generateCommitMessage";
import { parseDateRangeInput } from "./searchLogAdvanced";

/** Upper bound on commits pulled for a range, to keep the prompt bounded. */
const MAX_RANGE_COMMITS = 200;
const DEFAULT_COMMITS = 50;

/**
 * Draft a changelog with the language model from `svn log` output. The user
 * supplies a revision range (`100:200`), a date range
 * (`YYYY-MM-DD~YYYY-MM-DD`), or nothing (latest 50 commits).
 */
export class GenerateChangelog extends Command {
  constructor() {
    super("svn.generateChangelog", { repository: true });
  }

  public async execute(repository: Repository) {
    const input = await window.showInputBox({
      prompt: l10n.t(
        "Revision range (e.g. 100:200) or date range (YYYY-MM-DD~YYYY-MM-DD); empty = latest 50 commits"
      ),
      ignoreFocusOut: true
    });
    if (input === undefined) {
      return;
    }

    let range: string | undefined;
    const text = input.trim();
    if (text) {
      if (/^\d+\s*:\s*\d+$/.test(text) || /^HEAD/i.test(text)) {
        range = text.replace(/\s+/g, "");
      } else {
        const parsed = parseDateRangeInput(text);
        if (parsed === null) {
          window.showErrorMessage(
            l10n.t(
              "Invalid range. Use 100:200, HEAD:150, or YYYY-MM-DD~YYYY-MM-DD."
            )
          );
          return;
        }
        range = parsed;
      }
    }

    try {
      // The range's commit messages go to the language model — same
      // disclosure as commit-message generation, once per workspace.
      if (!(await ensureAiDisclosure(repository))) {
        return;
      }
      const ai = new AIProvider();
      const result = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: l10n.t("Generating changelog…"),
          cancellable: true
        },
        async (progress, token) => {
          const controller = new AbortController();
          token.onCancellationRequested(() => controller.abort());

          // `Svn.exec` returns the stdout already decoded with the detected
          // encoding (svn 1.9.7 prints GBK bytes on a Chinese locale); use
          // that rather than concatenating raw chunks as UTF-8. The limit is
          // always set — an unbounded range would build an enormous prompt.
          const logText = await repository.plainLogAdvancedStreaming(
            [],
            range,
            () => undefined,
            controller.signal,
            range ? MAX_RANGE_COMMITS : DEFAULT_COMMITS
          );

          if (!logText.trim()) {
            window.showInformationMessage(
              l10n.t("No commits found in the given range.")
            );
            return undefined;
          }

          const prompt =
            `Turn the following svn log output into a changelog in Markdown. ` +
            `Group entries into sections like Features, Bug Fixes and Other; ` +
            `keep revision numbers; use the same language as the commit ` +
            `messages; do not invent entries.\n\n${logText}`;

          return ai.generateText(prompt, progress, token);
        }
      );

      if (!result) {
        return;
      }

      const uri = Uri.parse("tempsvnfs:/CHANGELOG-draft.md");
      tempSvnFs.writeFile(uri, Buffer.from(result, "utf8"), {
        create: true,
        overwrite: true
      });
      await commands.executeCommand<void>("vscode.open", uri);
    } catch (error: unknown) {
      if (isCancellationError(error)) {
        return;
      }
      window.showErrorMessage(
        l10n.t("Failed to generate changelog: {0}", String(error))
      );
    }
  }
}
