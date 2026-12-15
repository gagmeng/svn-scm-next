"use strict";

import { window, l10n } from "vscode";
import { Command } from "./command";
import { Repository } from "../repository";
import { AIProvider } from "../ai/aiProvider";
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

export class GenerateCommitMessage extends Command {
  constructor() {
    super("svn.generateCommitMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    try {
      const ai = new AIProvider();
      const diffPromise = collectDiff(repository);
      const historyPromise = collectHistory(repository);

      const message = await window.withProgress(
        {
          location: { viewId: "workbench.scm" },
          title: l10n.t("Generating commit message...")
        },
        async (progress, token) => {
          return ai.prepareAndGenerate(
            diffPromise,
            progress,
            token,
            text => {
              repository.inputBox.value = text;
            },
            historyPromise
          );
        }
      );

      if (message) {
        repository.inputBox.value = message;
      }
    } catch (error: unknown) {
      if (isCancellationError(error)) {
        return;
      }
      if (
        error instanceof Error &&
        error.message.includes("No staged changes")
      ) {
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
        // they are not happy with; the same path serves both.
        await this.execute(repository);
      }
    }
  }
}
