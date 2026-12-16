import { ISvnLogEntry } from "../common/types";

/**
 * On-disk memory of log pages, so a large history repository does not start
 * from `svn log` again every time the window reloads.
 *
 * Only paged reads are cached: the entries a source has already fetched and
 * the revision the walk had reached. Nothing about *unfetched* ranges is
 * remembered, which is what makes the cache safe to reuse — SVN never
 * renumbers a revision, so a revision once read keeps its content, while a
 * page nobody fetched may have changed shape since (new commits at the top).
 */

/** What one source persists. `entries` is newest-first, as `svn log` returns. */
export interface IStoredLogPage {
  readonly entries: ISvnLogEntry[];
  /** Revision the source started from (`HEAD` or an explicit revision). */
  readonly commitFrom: string;
  /** If the walk reached revision 1 (or a short page), the log is complete. */
  readonly isComplete: boolean;
  /** When the page was written, in epoch milliseconds. */
  readonly savedAt: number;
}

/** Version the store was written with; a mismatch discards the whole store. */
export const LOG_CACHE_VERSION = 1;

/**
 * A stable file name for a log source.
 *
 * The source key is a repository URL, which contains characters Windows file
 * names cannot hold (`:`, `/`, `?`, `%`). Hashing keeps the mapping total and
 * one-to-one, so two sources can never collide on one file. `crypto.createHash`
 * is not imported here to keep this module free of Node built-ins and testable
 * in the webview-less unit tests; the caller passes a hash function.
 */
export function logCacheFileName(hash: string): string {
  return `log-${hash}.json`;
}

/**
 * Whether a stored page still describes the same log as the current one.
 *
 * A source can be re-added with a different starting revision (`HEAD` vs
 * `r100`), in which case the stored page means something else and must not be
 * reused. Changes on the server do not matter: `commitFrom: HEAD` with entries
 * down to r90 is still a valid prefix of today's log, because everything that
 * was at r91..HEAD when it was written is still exactly there.
 */
export function storedPageMatches(
  stored: IStoredLogPage | undefined,
  commitFrom: string
): boolean {
  return stored !== undefined && stored.commitFrom === commitFrom;
}

/**
 * Join a freshly fetched first page with the page remembered from last time.
 *
 * Both come from the same walk: the stored page starts at the newest revision
 * that existed when it was written, the fresh page starts at today's `HEAD`
 * and goes `limit` entries down. New commits therefore only push the stored
 * rows lower in the walk; their content never changes.
 *
 * The two can be joined only when no revision falls between them. Revisions
 * are integers, so "no revision in between" is exactly `newestStored + 1 >=
 * oldestFresh`. A larger hole means the fresh page stopped above the stored
 * range and the revisions in between were never fetched; keeping the stored
 * rows would draw that hole as continuous history, and paging (which resumes
 * below the oldest loaded row) would skip it for good. In that case the fresh
 * page wins and the next page request refills from its bottom.
 */
export function mergeFreshPage(
  stored: ISvnLogEntry[],
  fresh: ISvnLogEntry[]
): ISvnLogEntry[] {
  if (fresh.length === 0) {
    return [...stored];
  }
  if (stored.length === 0) {
    return [...fresh];
  }

  if (!freshJoinsStored(stored, fresh)) {
    return [...fresh];
  }

  const oldestFresh = Number(fresh[fresh.length - 1].revision);

  return [
    ...fresh,
    ...stored.filter(item => Number(item.revision) < oldestFresh)
  ];
}

/**
 * Whether the fresh page connects to the stored rows with no unfetched
 * revisions in between.
 *
 * Only when this holds may the merged list inherit the stored page's
 * completeness flag: with a gap the stored rows are dropped, so "the old
 * walk once reached revision 1" says nothing about the rows that remain.
 */
export function freshJoinsStored(
  stored: ISvnLogEntry[],
  fresh: ISvnLogEntry[]
): boolean {
  if (fresh.length === 0 || stored.length === 0) {
    return true;
  }

  const oldestFresh = Number(fresh[fresh.length - 1].revision);
  const newestStored = Number(stored[0].revision);

  return newestStored + 1 >= oldestFresh;
}

/**
 * Total revisions the page holds — the number the view reports as "loaded",
 * useful when deciding whether restoring is worth it at all.
 */
export function pageSize(page: IStoredLogPage | undefined): number {
  return page ? page.entries.length : 0;
}
