"use strict";

import { Repository } from "../repository";
import { Resource } from "../resource";
import { Status } from "../common/types";

const MAX_DIFF_LENGTH = 10000;

/** SVN prints this marker instead of a unified diff for binary files. */
const BINARY_DIFF_MARKER = "Cannot display: file marked as a binary type";

/**
 * Strip binary-file sections from a unified diff.
 *
 * `svn diff` emits the marker line followed by the file's property diff (if
 * any). Feeding raw binary bytes to the language model wastes tokens and can
 * produce garbled output, so those sections are dropped entirely.
 */
function stripBinarySections(diff: string): string {
  const lines = diff.split(/\r?\n/);
  const result: string[] = [];
  let skipping = false;

  for (const line of lines) {
    if (line.startsWith("Index: ") || line.startsWith("=== ")) {
      skipping = false;
    }
    if (line.includes(BINARY_DIFF_MARKER)) {
      skipping = true;
      continue;
    }
    if (!skipping) {
      result.push(line);
    }
  }

  return result.join("\n");
}

/**
 * Collect diff content from the staged changes in the repository
 */
export async function collectDiff(repository: Repository): Promise<string> {
  const staged = repository.stagedChanges.resourceStates as Resource[];

  if (staged.length === 0) {
    return "";
  }

  const filePaths = staged
    .filter(r => r.type !== Status.UNVERSIONED && r.type !== Status.IGNORED)
    .map(r => r.resourceUri.fsPath);

  if (filePaths.length === 0) {
    return "";
  }

  const buffer = await repository.patchBuffer(filePaths);
  let diff = stripBinarySections(buffer.toString("utf8"));

  if (diff.length > MAX_DIFF_LENGTH) {
    // Keep both the head and the tail: the head carries the file list and
    // early hunks, the tail often carries the most recent changes. Truncating
    // only the head would silently drop the latter.
    const half = Math.floor(MAX_DIFF_LENGTH / 2);
    diff =
      diff.substring(0, half) +
      "\n... (truncated) ...\n" +
      diff.substring(diff.length - half);
  }

  return diff;
}
