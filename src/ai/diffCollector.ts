"use strict";

import { Repository } from "../repository";
import { Resource } from "../resource";
import { Status } from "../common/types";
import { detectEncoding } from "../encoding";
import { configuration } from "../helpers/configuration";
import { iconv } from "../vscodeModules";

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
 * Split a raw `svn diff` buffer into one chunk per file. Each file section
 * starts with `Index: <path>` at the beginning of a line; the marker bytes
 * are ASCII, so scanning the undecoded buffer is safe regardless of the
 * encodings the individual file contents use.
 */
export function splitDiffSegments(buffer: Buffer): Buffer[] {
  const marker = Buffer.from("Index: ", "ascii");
  const segments: Buffer[] = [];
  let start = 0;

  for (let i = 0; i + marker.length <= buffer.length; i++) {
    if (
      buffer[i] === 0x49 /* 'I' */ &&
      (i === 0 || buffer[i - 1] === 0x0a) /* '\n' */ &&
      buffer.subarray(i, i + marker.length).equals(marker)
    ) {
      if (i > start) {
        segments.push(buffer.subarray(start, i));
      }
      start = i;
    }
  }
  segments.push(buffer.subarray(start));

  return segments.filter(segment => segment.length > 0);
}

/**
 * Decode one file's diff section. Different files in the same working copy
 * legitimately use different encodings (a GBK legacy module next to UTF-8
 * TypeScript), so each segment is detected on its own — a single encoding
 * for the whole diff would mojibake the minority files.
 */
export function decodeSegment(segment: Buffer): string {
  let encoding: string | null = detectEncoding(segment);

  if (!encoding) {
    encoding = configuration.get<string>("default.encoding");
  }

  if (!encoding || !iconv.encodingExists(encoding)) {
    encoding = "utf8";
  }

  return iconv.decode(segment, encoding);
}

/** What a diff collection produced, including how lossy it is. */
export interface ICollectedDiff {
  /** The prompt-ready unified diff, possibly truncated. */
  readonly diff: string;
  /** Staged files that went into the diff. */
  readonly fileCount: number;
  /**
   * The diff exceeded the prompt budget and only head+tail were kept. A
   * truncated diff must be *disclosed* — silently sending a partial picture
   * produces a commit message that claims changes it never saw.
   */
  readonly truncated: boolean;
}

/**
 * Collect diff content from the staged changes in the repository
 */
export async function collectDiff(
  repository: Repository
): Promise<ICollectedDiff> {
  const empty: ICollectedDiff = { diff: "", fileCount: 0, truncated: false };
  const staged = repository.stagedChanges.resourceStates as Resource[];

  if (staged.length === 0) {
    return empty;
  }

  const filePaths = staged
    .filter(r => r.type !== Status.UNVERSIONED && r.type !== Status.IGNORED)
    .map(r => r.resourceUri.fsPath);

  if (filePaths.length === 0) {
    return empty;
  }

  const buffer = await repository.patchBuffer(filePaths);
  // The buffer arrives undecoded; `toString("utf8")` on it produced mojibake
  // for every non-UTF-8 source file, which the language model then echoed.
  const diff = stripBinarySections(
    splitDiffSegments(buffer).map(decodeSegment).join("")
  );

  if (diff.length > MAX_DIFF_LENGTH) {
    // Keep both the head and the tail: the head carries the file list and
    // early hunks, the tail often carries the most recent changes. Truncating
    // only the head would silently drop the latter.
    const half = Math.floor(MAX_DIFF_LENGTH / 2);
    return {
      diff:
        diff.substring(0, half) +
        "\n... (truncated) ...\n" +
        diff.substring(diff.length - half),
      fileCount: filePaths.length,
      truncated: true
    };
  }

  return { diff, fileCount: filePaths.length, truncated: false };
}
