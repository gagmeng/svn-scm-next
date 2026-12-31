"use strict";

import * as path from "path";
import { CancellationToken, Progress } from "vscode";
import { Repository } from "../repository";
import {
  AIProvider,
  buildCommitMessagePrompt,
  NoStagedChangesError
} from "../ai/aiProvider";
import { collectDiffForPaths } from "../ai/diffCollector";
import { configuration } from "../helpers/configuration";

/**
 * Recent commit messages for the prompt's style examples. Failures (a fresh
 * repository with no history, an unreachable server) must not block message
 * generation, so they degrade to an empty list.
 */
export async function collectHistory(
  repository: Pick<Repository, "log">
): Promise<string[]> {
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

/** One working copy's slice of the commit plan, for the AI prompt. */
export interface ICommitGenerationGroup {
  readonly root: string;
  readonly paths: readonly string[];
  readonly repository?: Pick<Repository, "patchBuffer" | "log">;
}

export interface IGeneratedCommitMessage {
  readonly message: string;
  readonly modelName?: string;
  readonly truncated: boolean;
  readonly skippedBinary: readonly string[];
}

function relativePath(root: string, file: string): string {
  const relative = path.relative(root, file).replace(/\\/g, "/");
  return !relative || relative.startsWith("..")
    ? file.replace(/\\/g, "/")
    : relative;
}

/**
 * Generate a commit message for an explicit commit plan — the commit dialog
 * knows the exact paths before any staging happens, so the staged-changes
 * collector behind `svn.generateCommitMessage` cannot serve it.
 *
 * Each working copy's diff is collected from its own repository and joined
 * for a multi-working-copy commit. A change without textual diff (binary or
 * property-only) still generates from the readable path list instead of
 * being refused, because the dialog is committing exactly those paths.
 */
export async function generateCommitMessageForGroups(
  groups: readonly ICommitGenerationGroup[],
  token: CancellationToken,
  progress: Progress<{ message?: string }>,
  onChunk?: (text: string) => void
): Promise<IGeneratedCommitMessage> {
  const parts: string[] = [];
  const files: string[] = [];
  const skipped: string[] = [];
  let truncated = false;
  let historyRepo: Pick<Repository, "log"> | undefined;
  const active = groups.filter(group => group.paths.length > 0);

  for (const group of active) {
    historyRepo ??= group.repository;
    for (const file of group.paths) {
      files.push(
        active.length > 1
          ? `${group.root}: ${relativePath(group.root, file)}`
          : relativePath(group.root, file)
      );
    }
    if (!group.repository) continue;
    const collected = await collectDiffForPaths(
      group.repository,
      group.paths,
      undefined,
      group.root
    );
    if (collected.diff.trim()) {
      parts.push(
        active.length > 1
          ? `Working copy: ${group.root}\n${collected.diff}`
          : collected.diff
      );
    }
    truncated = truncated || collected.truncated;
    for (const name of collected.skippedBinary) {
      if (!skipped.includes(name)) skipped.push(name);
    }
  }

  if (files.length === 0) {
    throw new NoStagedChangesError();
  }

  const history = historyRepo ? await collectHistory(historyRepo) : [];
  const prompt = buildCommitMessagePrompt(parts.join("\n"), history, files);
  const ai = new AIProvider();
  const modelName = await ai.currentModelLabel();
  const message = await ai.generateText(prompt, progress, token, onChunk);
  return { message, modelName, truncated, skippedBinary: skipped };
}
