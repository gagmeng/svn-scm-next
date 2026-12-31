"use strict";

import * as path from "path";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { Status } from "../common/types";
import { detectEncoding } from "../encoding";
import { configuration } from "../helpers/configuration";
import { iconv } from "../vscodeModules";

export const MAX_DIFF_LENGTH = 10000;
const INDEX_MARKER = Buffer.from("Index: ", "ascii");

/** SVN prints this marker instead of a unified diff for binary files. */
export const BINARY_DIFF_MARKER =
  "Cannot display: file marked as a binary type";

/** What stripping binary sections removed, so the caller can disclose it. */
export interface IStrippedDiff {
  readonly diff: string;
  /** Basenames of the binary sections that were dropped. */
  readonly skipped: string[];
}

/**
 * Strip binary-file sections from a unified diff and report what was
 * dropped. Each file's section starts at an `Index: <path>` line; a section
 * is dropped whole as soon as the binary marker appears in it, so its
 * `Index:` header, `===` rule and any property-changes header never stay
 * behind as a dangling half-section. The recorded basenames feed the
 * disclosure shown next to the analysis.
 */
export function stripBinarySectionsWithReport(diff: string): IStrippedDiff {
  const lines = diff.split(/\r?\n/);
  const result: string[] = [];
  const skipped: string[] = [];
  let section: string[] = [];
  let sectionName: string | undefined;
  let sectionBinary = false;

  const flush = () => {
    if (section.length > 0 && !sectionBinary) {
      for (const line of section) {
        result.push(line);
      }
    }
  };

  for (const line of lines) {
    if (line.startsWith("Index: ")) {
      flush();
      section = [line];
      sectionName = line.slice("Index: ".length).trim();
      sectionBinary = false;
      continue;
    }
    section.push(line);
    if (line.includes(BINARY_DIFF_MARKER)) {
      sectionBinary = true;
      if (sectionName) {
        const name = sectionName.split("/").filter(Boolean).pop();
        if (name && !skipped.includes(name)) {
          skipped.push(name);
        }
      }
    }
  }
  flush();

  return { diff: result.join("\n"), skipped };
}

/**
 * Keep the head and the tail of an over-long text, marking the cut in the
 * middle. The head carries the file list and early hunks; the tail often
 * carries the most recent change — truncating only the head silently drops
 * the latter.
 */
export function truncateHeadAndTail(
  text: string,
  maxLength: number
): { text: string; truncated: boolean } {
  if (text.length <= maxLength) {
    return { text, truncated: false };
  }
  const half = Math.floor(maxLength / 2);
  return {
    text:
      text.substring(0, half) +
      "\n... (truncated) ...\n" +
      text.substring(text.length - half),
    truncated: true
  };
}

/**
 * Split a raw `svn diff` buffer into one chunk per file. Each file section
 * starts with `Index: <path>` at the beginning of a line; the marker bytes
 * are ASCII, so scanning the undecoded buffer is safe regardless of the
 * encodings the individual file contents use.
 */
export function splitDiffSegments(buffer: Buffer): Buffer[] {
  const marker = INDEX_MARKER;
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

/**
 * Turn raw `svn diff` output into prompt-ready text: split per file, decode
 * each file with its own encoding, drop binary sections and report which
 * files were binary. The shared pipeline behind the AI analysis (staged
 * changes, a revision range, a single file) — `collectDiff` uses it too.
 */
export interface IDecodedDiff {
  readonly diff: string;
  /** Basenames of binary sections that were dropped. */
  readonly skippedBinary: string[];
}

export function decodeDiffBuffer(buffer: Buffer): IDecodedDiff {
  const decoded = splitDiffSegments(buffer).map(decodeSegment).join("");
  const stripped = stripBinarySectionsWithReport(decoded);
  return { diff: stripped.diff, skippedBinary: stripped.skipped };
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
  /** Basenames of the binary sections that were dropped. */
  readonly skippedBinary: readonly string[];
}

/** Index 使用本地文件系统路径。没有工作目录时，只能比较同为相对或同为绝对的完整路径。 */
function pathKey(file: string, root?: string): string {
  const normalized = root ? path.resolve(root, file) : path.normalize(file);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** SVN 的路径头按进程编码输出，不能用正文编码解读，也不能对本地文件名做 URL 解码。 */
function selectedSection(
  segment: Buffer,
  selected: ReadonlyMap<string, string>,
  root?: string
): string | undefined {
  const newline = segment.indexOf(0x0a);
  if (
    newline < 0 ||
    !segment.subarray(0, INDEX_MARKER.length).equals(INDEX_MARKER)
  ) {
    return undefined;
  }
  const end = segment[newline - 1] === 0x0d ? newline - 1 : newline;
  const name = segment.subarray(INDEX_MARKER.length, end);
  if (!name.length) return undefined;

  const utf8 = name.toString("utf8");
  // 短中文名可能不足以探测编码。只接受能无损往返、且完整路径命中的结果。
  const encodings = utf8.includes("�")
    ? [detectEncoding(name), "gb18030"]
    : ["utf8"];
  for (const encoding of encodings) {
    if (!encoding || !iconv.encodingExists(encoding)) continue;
    const file = iconv.decode(name, encoding);
    if (
      !selected.has(pathKey(file, root)) ||
      !name.equals(iconv.encode(file, encoding))
    )
      continue;

    // --- 和 +++ 行也含本地编码的文件名，从首个文本块开始单独识别正文编码。
    const hunk = segment.indexOf("\n@@ ");
    const split = hunk < 0 ? newline + 1 : hunk + 1;
    return (
      iconv.decode(segment.subarray(0, split), encoding) +
      decodeSegment(segment.subarray(split))
    );
  }
  return undefined;
}

/** 提交计划和暂存区共用完整路径白名单。新增、删除目录在 SVN 1.9.7 下即使空深度也可能递归。 */
export async function collectDiffForPaths(
  repository: Pick<Repository, "patchBuffer"> &
    Partial<Pick<Repository, "workspaceRoot">>,
  paths: readonly string[],
  maxLength: number = MAX_DIFF_LENGTH,
  root = repository.workspaceRoot
): Promise<ICollectedDiff> {
  const selected = new Map(paths.map(file => [pathKey(file, root), file]));
  if (selected.size === 0) {
    return { diff: "", fileCount: 0, truncated: false, skippedBinary: [] };
  }
  const buffer = await repository.patchBuffer([...selected.values()], "empty");
  // 同一路径可能另有属性段。只去掉重复段，先过滤再统计二进制文件和截断。
  const sections = new Set<string>();
  for (const segment of splitDiffSegments(buffer)) {
    const section = selectedSection(segment, selected, root);
    if (section) sections.add(section);
  }
  const decoded = stripBinarySectionsWithReport([...sections].join(""));
  const kept = truncateHeadAndTail(decoded.diff, maxLength);
  return {
    diff: kept.text,
    fileCount: selected.size,
    truncated: kept.truncated,
    skippedBinary: decoded.skipped
  };
}

/**
 * Collect diff content from the staged changes in the repository
 */
export async function collectDiff(
  repository: Repository
): Promise<ICollectedDiff> {
  const staged = repository.stagedChanges.resourceStates as Resource[];
  const filePaths = staged
    .filter(r => r.type !== Status.UNVERSIONED && r.type !== Status.IGNORED)
    .map(r => r.resourceUri.fsPath);

  return collectDiffForPaths(repository, filePaths);
}
