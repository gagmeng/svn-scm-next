"use strict";

import { window, l10n } from "vscode";
import { Command } from "./command";
import { Repository } from "../repository";
import { AIProvider, NoStagedChangesError } from "../ai/aiProvider";
import { collectDiff } from "../ai/diffCollector";
import { configuration } from "../helpers/configuration";
import { isCancellationError } from "../cancellation";

/**
 * Recent commit messages for the prompt's style examples. Failures (a fresh
 * repository with no history, an unreachable server) must not block message
 * generation, so they degrade to an empty list.
 */
async function collectHistory(repository: Repository): Promise<string[]> {
  if (!configuration.get<boolean>("ai.useHistoryStyle", true)) {
    return [];
  }

  const count = configuration.get<number>("ai.historyCount", 10);
  if (count <= 0) {
    return [];
  }

  try {
    const logs = await repository.log("HEAD", "0", count);
    return logs
      .map(entry => (entry.msg ?? "").split(/\r?\n/)[0].trim())
      .filter(message => message.length > 0)
      .map(message =>
        message.length > 120 ? `${message.slice(0, 120)}…` : message
      );
  } catch {
    return [];
  }
}

/** Repositories with a generation in flight; one active request per repo. */
const activeGenerations = new WeakSet<Repository>();

const DISCLOSURE_KEY = "svn.ai.disclosureShown";

/**
 * One-time per-workspace disclosure: the pending diff and recent commit
 * messages leave the machine and go to the configured language model
 * provider. Sending nothing until the user agrees is the whole point — the
 * diff may carry unreleased code.
 *
 * Returns false when the user declines.
 */
export async function ensureAiDisclosure(
  repository: Repository
): Promise<boolean> {
  if (repository.memento.get<boolean>(DISCLOSURE_KEY)) {
    return true;
  }

  const choice = await window.showWarningMessage(
    l10n.t(
      "Generating text with AI sends this repository's pending diff and recent commit messages to the configured language model provider (for example GitHub Copilot or a custom model service). Nothing is sent until you choose Continue."
    ),
    { modal: true },
    l10n.t("Continue")
  );

  if (choice === undefined) {
    return false;
  }

  await repository.memento.update(DISCLOSURE_KEY, true);
  return true;
}

export class GenerateCommitMessage extends Command {
  constructor() {
    super("svn.generateCommitMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    // One active request per repository: a second run while the first is
    // still streaming would interleave writes to the same input box, and the
    // slower response would win regardless of which the user wanted.
    if (activeGenerations.has(repository)) {
      window.showInformationMessage(
        l10n.t(
          "A commit message is already being generated for this repository."
        )
      );
      return;
    }

    if (!(await ensureAiDisclosure(repository))) {
      return;
    }

    activeGenerations.add(repository);
    try {
      const ai = new AIProvider();
      const collectedPromise = collectDiff(repository);
      const historyPromise = collectHistory(repository);

      // Draft protection. The input box may already hold a hand-written
      // message; streaming must never overwrite text the user typed. An
      // empty box streams progressively; a non-empty one is left untouched
      // and the generated message is offered at the end instead.
      const inputBox = repository.inputBox;
      const initialDraft = inputBox.value;
      const streamToBox = initialDraft.trim() === "";
      let lastWritten: string | undefined;

      const collected = await collectedPromise;

      if (collected.truncated) {
        window.showInformationMessage(
          l10n.t(
            "The staged diff is large: only the first and last parts of it were sent to the model ({0} files).",
            collected.fileCount
          )
        );
      }

      const message = await window.withProgress(
        {
          location: { viewId: "workbench.scm" },
          title: l10n.t("Generating commit message...")
        },
        async (progress, token) => {
          return ai.prepareAndGenerate(
            Promise.resolve(collected.diff),
            progress,
            token,
            text => {
              if (!streamToBox) {
                return;
              }
              // Overwrite only what is empty or what we ourselves wrote; the
              // moment the user types, the draft is theirs and streaming stops
              // touching it.
              if (inputBox.value === "" || inputBox.value === lastWritten) {
                inputBox.value = text;
                lastWritten = text;
              }
            },
            historyPromise
          );
        }
      );

      if (!message) {
        return;
      }

      const current = inputBox.value;
      const userEdited =
        current !== initialDraft &&
        (lastWritten === undefined || current !== lastWritten);

      if (!userEdited) {
        inputBox.value = message;
        return;
      }

      // The user wrote (or kept) something while generation ran. Offer the
      // outcomes explicitly instead of silently picking one.
      const replace = l10n.t("Replace my draft");
      const append = l10n.t("Append to my draft");
      const keep = l10n.t("Keep my draft");
      const choice = await window.showQuickPick(
        [
          { label: replace, action: "replace" as const },
          { label: append, action: "append" as const },
          { label: keep, action: "keep" as const }
        ],
        {
          placeHolder: l10n.t(
            "A commit message was generated while you were editing the input box"
          )
        }
      );

      if (choice?.action === "replace") {
        inputBox.value = message;
      } else if (choice?.action === "append") {
        inputBox.value = (current ? current + "\n" : "") + message;
      }
    } catch (error: unknown) {
      if (isCancellationError(error)) {
        return;
      }
      if (error instanceof NoStagedChangesError) {
        window.showInformationMessage(
          l10n.t(
            "No staged changes to generate commit message from. Please stage files first."
          )
        );
        return;
      }
      const retryLabel = l10n.t("Retry");
      const choice = await window.showErrorMessage(
        l10n.t("Failed to generate commit message: {0}", String(error)),
        retryLabel
      );
      if (choice === retryLabel) {
        // Re-running the command is also how the user regenerates a message
        // they are not happy with; the same path serves both. Release the
        // guard first or the recursive call reads as a concurrent request.
        activeGenerations.delete(repository);
        await this.execute(repository);
      }
    } finally {
      activeGenerations.delete(repository);
    }
  }
}
