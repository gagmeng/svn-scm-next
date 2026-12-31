"use strict";

import { CancellationError, l10n, Uri } from "vscode";
import { ISvnLogEntry } from "../common/types";
import { IRemoteRepository } from "../remoteRepository";
import {
  decodeDiffBuffer,
  MAX_DIFF_LENGTH,
  truncateHeadAndTail
} from "./diffCollector";

/**
 * The kinds of change an analysis can be about. Each carries a different
 * context: a whole revision, one file inside it, the patch between two
 * revisions, or a free-form question about the selected row.
 */
export type AnalysisKind = "revision" | "file" | "range" | "ask";

/** What a preset analysis prompt asks the model to do. */
export type AnalysisPreset = "analyze" | "review" | "purpose" | "tests";

/**
 * A refusal the user should see verbatim (a directory, an empty diff, a
 * missing path) — not the generic "AI analysis failed" dialog. The panel
 * displays `message` in place and offers no retry for it.
 */
export class AnalysisUnavailableError extends Error {
  readonly code = "analysis-unavailable";
  constructor(message: string) {
    super(message);
  }
}

/** What the analysis was asked on; matches the log table's row args. */
export interface IAnalysisArgs {
  readonly revision: string;
  readonly path?: string;
  readonly action?: string;
  /** For `range`: the other end of the comparison (older or newer). */
  readonly from?: string;
  /** For `ask`: the user's typed question. */
  readonly question?: string;
}

/**
 * Everything the AI analysis needs to ask a model about one change.
 *
 * The diff is already decoded per file, binary sections are gone, and
 * `truncated` records whether head+tail truncation dropped the middle — so
 * the panel can disclose exactly what the model saw.
 */
export interface IAnalysisContext {
  readonly kind: AnalysisKind;
  /** Top-line label, e.g. `r1234 · /trunk/src/foo.ts · Modified`. */
  readonly label: string;
  /** Chips shown next to the label, each a separate readable tag. */
  readonly chips: readonly string[];
  /** Prepared unified diff sent to the model. */
  readonly diff: string;
  /** Whether the middle of an over-long diff was dropped. */
  readonly truncated: boolean;
  /** Basenames of binary sections that were skipped. */
  readonly skippedBinary: readonly string[];
  /** Revision metadata used in the prompt and shown in the panel. */
  readonly meta: Readonly<{
    revision: string;
    author?: string;
    date?: string;
    message?: string;
    /** For `range`: the older end of the range. */
    from?: string;
    /** For `range`: the newer end of the range. */
    to?: string;
    /** For `file`: the changed path inside the revision. */
    path?: string;
    /** For `file`: the SVN action letter (A/D/M/R). */
    action?: string;
    /** For `ask`: the free-form question typed by the user. */
    question?: string;
  }>;
}

/** The last segment of a repository path. */
function baseName(value: string): string {
  return value.split("/").filter(Boolean).pop() || value;
}

/** Localized name of an SVN change action letter. */
export function actionLabel(action: string | undefined): string {
  switch ((action || "").toUpperCase()) {
    case "A":
      return l10n.t("Added");
    case "D":
      return l10n.t("Deleted");
    case "M":
      return l10n.t("Modified");
    case "R":
      return l10n.t("Replaced");
    default:
      return action || "";
  }
}

/**
 * The repository URL of one changed path in a log source.
 *
 * `svn log -v` paths are repository-root relative (`/trunk/a.ts`). A remote
 * log source reports the root through `getRepositoryRoot()`, a local one
 * through its path normalizer.
 * 日志返回的是原始路径，先逐段编码，避免 Uri.parse 把文件名中的 %2F、# 等解析为路径分隔符或片段。
 */
export function repoUrlForPath(repo: IRemoteRepository, path: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(path)) {
    return path;
  }
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const root =
    repo.getRepositoryRoot?.() ??
    repo.getPathNormalizer?.().repoInfo?.repository?.root;
  if (!root) {
    throw new AnalysisUnavailableError(
      l10n.t("Unable to determine the repository root for {0}.", path)
    );
  }
  return (
    root.replace(/\/+$/, "") +
    normalized.split("/").map(encodeURIComponent).join("/")
  );
}

/**
 * Prepare raw `svn diff` bytes for a model: split per file, decode each file
 * with its own encoding, drop binary sections (reporting their names), then
 * keep head and tail of an over-long diff with an explicit truncation flag.
 */
export function prepareAnalysisDiff(
  raw: Buffer,
  maxLength: number = MAX_DIFF_LENGTH
): { diff: string; truncated: boolean; skippedBinary: string[] } {
  const decoded = decodeDiffBuffer(raw);
  const kept = truncateHeadAndTail(decoded.diff, maxLength);
  return {
    diff: kept.text,
    truncated: kept.truncated,
    skippedBinary: decoded.skippedBinary
  };
}

/**
 * Turn one log row (plus an optional file path / comparison anchor) into the
 * model-ready context. Pure SVN read: `diffRangeBuffer` runs with an explicit
 * target so a remote-only log source works the same as a working copy.
 */
export class AnalysisContextCollector {
  constructor(
    private readonly repo: IRemoteRepository,
    /** The log source's target URL (branch root); scopes revision diffs. */
    private readonly logTarget: Uri
  ) {}

  public async collect(
    kind: AnalysisKind,
    entry: ISvnLogEntry,
    args: IAnalysisArgs,
    signal?: AbortSignal
  ): Promise<IAnalysisContext> {
    switch (kind) {
      case "revision":
        return this.collectRevision(entry, signal);
      case "file":
        return this.collectFile(entry, args.path, args.action, signal);
      case "range":
        return this.collectRange(entry, args.from, signal);
      case "ask":
        return this.collectQuestion(entry, args, signal);
    }
  }

  /**
   * The patch a single revision introduced: `svn diff -r R-1:R`.
   *
   * `diffRangeBuffer(0, 1)` answers an empty buffer for the root revision,
   * which becomes the "no changes to analyze" refusal.
   */
  private async collectRevision(
    entry: ISvnLogEntry,
    signal?: AbortSignal
  ): Promise<IAnalysisContext> {
    const revision = entry.revision;
    const raw = await this.revisionBuffer(revision, this.logTarget, signal);
    const prepared = prepareAnalysisDiff(raw);
    if (!prepared.diff.trim() && prepared.skippedBinary.length === 0) {
      throw new AnalysisUnavailableError(
        l10n.t("r{0} has no changes to analyze.", revision)
      );
    }
    const chips: string[] = [`r${revision}`];
    if (entry.author) chips.push(entry.author);
    return {
      kind: "revision",
      label: `r${revision}${entry.author ? " · " + entry.author : ""}`,
      chips,
      diff: prepared.diff,
      truncated: prepared.truncated,
      skippedBinary: prepared.skippedBinary,
      meta: {
        revision,
        author: entry.author,
        date: entry.date,
        message: entry.msg
      }
    };
  }

  private async collectFile(
    entry: ISvnLogEntry,
    path: string | undefined,
    action: string | undefined,
    signal?: AbortSignal
  ): Promise<IAnalysisContext> {
    const pathEntry = entry.paths?.find(p => p._ === path);
    if (!pathEntry) {
      throw new AnalysisUnavailableError(
        l10n.t("The selected path is not part of r{0}.", entry.revision)
      );
    }
    if (pathEntry.kind === "dir") {
      // Same wording as openDiff's directory refusal: a directory has no
      // unified diff to analyze; expand it to see the files it changed.
      throw new AnalysisUnavailableError(
        l10n.t(
          "{0} is a directory; expand the commit to see the files it changed.",
          pathEntry._
        )
      );
    }
    const target = Uri.parse(repoUrlForPath(this.repo, pathEntry._));
    const raw = await this.revisionBuffer(entry.revision, target, signal);
    const prepared = prepareAnalysisDiff(raw);
    if (!prepared.diff.trim() && prepared.skippedBinary.length === 0) {
      throw new AnalysisUnavailableError(
        l10n.t(
          "No changes found for {0} in r{1}.",
          baseName(pathEntry._),
          entry.revision
        )
      );
    }
    const actionText = actionLabel(pathEntry.action || action);
    const chips: string[] = [`r${entry.revision}`, baseName(pathEntry._)];
    if (actionText) chips.push(actionText);
    return {
      kind: "file",
      label:
        `r${entry.revision} · ${pathEntry._}` +
        (actionText ? " · " + actionText : ""),
      chips,
      diff: prepared.diff,
      truncated: prepared.truncated,
      skippedBinary: prepared.skippedBinary,
      meta: {
        revision: entry.revision,
        author: entry.author,
        date: entry.date,
        message: entry.msg,
        path: pathEntry._,
        action: pathEntry.action || action
      }
    };
  }

  /**
   * The patch between the pinned anchor and the row — the same range
   * `compareRevisions` shows (`diffRange(older, newer, logTarget)`), so the
   * analysis is about exactly what the diff viewer would display.
   */
  private async collectRange(
    entry: ISvnLogEntry,
    from: string | undefined,
    signal?: AbortSignal
  ): Promise<IAnalysisContext> {
    if (from === undefined || from === entry.revision) {
      throw new AnalysisUnavailableError(
        l10n.t(
          "Pick another revision to compare with r{0} first.",
          entry.revision
        )
      );
    }
    const older =
      Number(from) <= Number(entry.revision) ? from : entry.revision;
    const newer = older === from ? entry.revision : from;
    const raw = await this.repo.diffRangeBuffer(
      older,
      newer,
      this.logTarget,
      signal
    );
    const prepared = prepareAnalysisDiff(raw);
    if (!prepared.diff.trim() && prepared.skippedBinary.length === 0) {
      throw new AnalysisUnavailableError(
        l10n.t("r{0} and r{1} have no differences.", older, newer)
      );
    }
    return {
      kind: "range",
      label: `r${older}..r${newer}`,
      chips: [`r${older}`, `r${newer}`],
      diff: prepared.diff,
      truncated: prepared.truncated,
      skippedBinary: prepared.skippedBinary,
      meta: {
        revision: entry.revision,
        author: entry.author,
        date: entry.date,
        message: entry.msg,
        from: older,
        to: newer
      }
    };
  }

  /**
   * A free-form question about the selected row (or one of its files). The
   * question travels as `meta.question`; the prepared diff is the same one
   * the preset analyses use.
   */
  private async collectQuestion(
    entry: ISvnLogEntry,
    args: IAnalysisArgs,
    signal?: AbortSignal
  ): Promise<IAnalysisContext> {
    const question = (args.question || "").trim();
    if (!question) {
      throw new AnalysisUnavailableError(
        l10n.t("Type a question to ask the AI.")
      );
    }
    // 只有未指定路径的提问才允许读取整个修订，单文件失败或取消时原样中止。
    if (signal?.aborted) throw new CancellationError();
    const base =
      args.path === undefined
        ? await this.collectRevision(entry, signal)
        : await this.collectFile(entry, args.path, args.action, signal);
    if (signal?.aborted) throw new CancellationError();
    return {
      ...base,
      kind: "ask",
      meta: { ...base.meta, question }
    };
  }

  /**
   * Raw diff of one revision as `svn diff -r R-1:R target`.
   *
   * `target` scopes the diff (the branch root for a whole revision, the
   * file's repository URL for one file); the diff works without a peg
   * revision even when the path was added, deleted or replaced in `R`.
   */
  private async revisionBuffer(
    revision: string,
    target: Uri,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const value = Number(revision);
    const from = Number.isFinite(value) ? String(Math.max(0, value - 1)) : "0";
    return this.repo.diffRangeBuffer(from, revision, target, signal);
  }
}
