import { commands, l10n, ProgressLocation, Uri, window } from "vscode";
import { AIProvider } from "../ai/aiProvider";
import { isCancellationError } from "../cancellation";
import { decodeText } from "../encoding";
import { readFile } from "../fs";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { tempSvnFs } from "../temp_svn_fs";
import { Command } from "./command";
import { ensureAiDisclosure } from "./generateCommitMessage";

const MAX_CHARS_PER_SIDE = 8000;

async function readSide(
  fsPath: string | undefined
): Promise<string | undefined> {
  if (!fsPath) {
    return undefined;
  }
  try {
    const buffer = await readFile(fsPath);
    // Conflict artifacts inherit the file's encoding (often GBK on Chinese
    // Windows); decode with detection instead of assuming UTF-8.
    const content = decodeText(buffer);
    return content.length > MAX_CHARS_PER_SIDE
      ? content.slice(0, MAX_CHARS_PER_SIDE) + "\n…(truncated)"
      : content;
  } catch {
    return undefined;
  }
}

/**
 * Explain a text conflict with the language model: what each side changed
 * and a suggested resolution strategy. Reads the `.mine`/`.rN` artifacts svn
 * leaves next to the conflicted file.
 */
export class ExplainConflict extends Command {
  constructor() {
    super("svn.explainConflict", { repository: true });
  }

  public async execute(repository: Repository) {
    const editor = window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      window.showErrorMessage(l10n.t("Open the conflicted file first."));
      return;
    }
    const filePath = editor.document.uri.fsPath;

    try {
      const inputs = await repository.getTextConflictInputs(filePath);
      if (!inputs) {
        window.showInformationMessage(
          l10n.t("No text conflict artifacts found for this file.")
        );
        return;
      }

      const [base, mine, incoming] = await Promise.all([
        readSide(inputs.base),
        readSide(inputs.current),
        readSide(inputs.incoming)
      ]);
      if (!mine || !incoming) {
        window.showWarningMessage(
          l10n.t("Conflict artifact files are missing or unreadable.")
        );
        return;
      }

      // Whole file contents of all three conflict sides leave the machine —
      // the strongest disclosure case of the AI features.
      if (!(await ensureAiDisclosure(repository))) {
        return;
      }
      const ai = new AIProvider();
      const result = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: l10n.t("Explaining conflict…"),
          cancellable: true
        },
        async (progress, token) => {
          const prompt =
            `The file below is in an SVN text conflict. BASE is the common ` +
            `ancestor, MINE is the working-copy side, THEIRS is the incoming ` +
            `side. Explain in the language of the code comments (or English ` +
            `if none): (1) what MINE changed relative to BASE, (2) what ` +
            `THEIRS changed relative to BASE, (3) whether the changes ` +
            `overlap or are independent, and (4) a concrete merge strategy. ` +
            `Be concise.\n\n` +
            `=== BASE ===\n${base ?? "(unavailable)"}\n\n` +
            `=== MINE ===\n${mine}\n\n` +
            `=== THEIRS ===\n${incoming}`;
          return ai.generateText(prompt, progress, token);
        }
      );

      if (!result) {
        return;
      }

      const uri = Uri.parse("tempsvnfs:/conflict-explanation.md");
      tempSvnFs.writeFile(uri, Buffer.from(result, "utf8"), {
        create: true,
        overwrite: true
      });
      await commands.executeCommand<void>("vscode.open", uri);
    } catch (error: unknown) {
      if (isCancellationError(error)) {
        return;
      }
      await handleSvnError(error, "explainConflict", repository.root);
    }
  }
}
