import { env, l10n, MarkdownString, Uri } from "vscode";
import { ISvnBlameInfo } from "./common/types";

/**
 * Format an SVN ISO timestamp for the blame hover, using the editor locale
 * (the same format the log view uses for commit dates).
 */
export function formatBlameDate(date: string | undefined): string | undefined {
  if (!date) {
    return undefined;
  }
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return parsed.toLocaleString(env.language || undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export interface BlameHoverOptions {
  /** File the blame belongs to; lets the diff link target the right file. */
  fileUri?: Uri;
  /**
   * The trace links only work inside the blame tab (they need its session).
   * Inline blame and the status bar offer the revision diff only.
   */
  includeTraceLinks?: boolean;
}

/**
 * Build the hover shown for a blame line: revision, author, date, commit
 * message, and actionable links (open this line's revision diff, and in the
 * blame tab trace the previous/specific revision).
 */
export function createBlameHover(
  info: ISvnBlameInfo,
  options: BlameHoverOptions = {}
): MarkdownString {
  const includeTraceLinks = options.includeTraceLinks !== false;
  const md = new MarkdownString(undefined, true);
  md.isTrusted = {
    enabledCommands: includeTraceLinks
      ? [
          "svn.blame.openRevisionDiff",
          "svn.blame.traceRevision",
          "svn.blame.tracePreviousRevision"
        ]
      : ["svn.blame.openRevisionDiff"]
  };

  if (!info.revision) {
    md.appendMarkdown(`$(info) ${l10n.t("No blame info available")}`);
    return md;
  }

  md.appendMarkdown(`**${l10n.t("Revision")}:** r${info.revision}`);
  if (info.author) {
    md.appendMarkdown(`  \n**${l10n.t("Author")}:** `);
    md.appendText(info.author);
  }

  const dateText = formatBlameDate(info.date);
  if (dateText) {
    md.appendMarkdown(`  \n**${l10n.t("Date")}:** `);
    md.appendText(dateText);
  }

  if (info.message) {
    md.appendMarkdown(`  \n**${l10n.t("Message")}:** `);
    md.appendText(info.message.trim());
  }

  md.appendMarkdown(`\n\n---\n\n`);

  const revisionArgs = encodeURIComponent(
    JSON.stringify({
      revision: info.revision,
      ...(options.fileUri ? { file: options.fileUri.toString() } : {})
    })
  );
  md.appendMarkdown(
    `[$(git-compare) ${l10n.t("Open Revision Changes")}](command:svn.blame.openRevisionDiff?${revisionArgs})`
  );

  if (includeTraceLinks) {
    md.appendMarkdown(`  \n`);
    const traceArgs = encodeURIComponent(
      JSON.stringify({
        revision: info.revision,
        ...(options.fileUri ? { file: options.fileUri.toString() } : {})
      })
    );
    md.appendMarkdown(
      `[$(git-commit) ${l10n.t("Trace previous revision")}](command:svn.blame.traceRevision?${traceArgs})`
    );

    md.appendMarkdown(`  \n`);

    const prevRev = parseInt(info.revision, 10);
    if (!isNaN(prevRev) && prevRev > 1) {
      md.appendMarkdown(
        `[$(arrow-left) ${l10n.t("Trace from previous revision")}](command:svn.blame.tracePreviousRevision?${traceArgs})`
      );
    }
  }

  return md;
}
