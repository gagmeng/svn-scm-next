import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { ISvnLogEntry } from "../common/types";
import {
  IStoredLogPage,
  LOG_CACHE_VERSION,
  logCacheFileName
} from "./logCacheStore";

/** Everything the store keeps on disk, under one file. */
interface IStoreFile {
  version: number;
  pages: { [key: string]: IStoredLogPage };
}

/** Sources kept on disk; the oldest are dropped beyond this. */
const MAX_SOURCES = 20;

/**
 * Persist the log pages a source has fetched, so reopening a large repository
 * shows its history immediately instead of running `svn log` from scratch.
 *
 * The store is deliberately dumb: it holds exactly the entries the view had
 * loaded, and the view decides what to do with them (`mergeFreshPage`). Writes
 * are debounced and best-effort — a read-only or full disk must never turn a
 * working log view into an error.
 */
export class LogPageStorage {
  private file: string | undefined;
  private pages: { [key: string]: IStoredLogPage } = {};
  private loaded = false;
  private writeTimer: NodeJS.Timeout | undefined;
  private writing: Promise<void> | undefined;

  /**
   * @param storageDir The extension's `globalStorageUri.fsPath`, or undefined
   * when the host has none (tests). Without it the store is a no-op.
   */
  constructor(storageDir: string | undefined) {
    if (storageDir) {
      this.file = path.join(storageDir, logCacheFileName("pages"));
    }
  }

  /** Load the file once, tolerating every failure as "nothing stored". */
  public async load(): Promise<void> {
    if (this.loaded || this.file === undefined) {
      return;
    }
    this.loaded = true;
    try {
      const text = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(text) as IStoreFile;
      if (parsed && parsed.version === LOG_CACHE_VERSION && parsed.pages) {
        this.pages = parsed.pages;
      }
    } catch {
      // Missing, corrupt, or from an older version: start empty.
      this.pages = {};
    }
  }

  /** The stored page for a source, or undefined when there is none. */
  public get(sourceKey: string): IStoredLogPage | undefined {
    return this.pages[this.key(sourceKey)];
  }

  /**
   * Remember a source's currently loaded entries.
   *
   * Empty pages are not stored: a source that never loaded anything has
   * nothing worth restoring, and keeping the entry would grow the file with
   * sources the user only opened once.
   */
  public put(
    sourceKey: string,
    commitFrom: string,
    entries: ISvnLogEntry[],
    isComplete: boolean
  ): void {
    if (this.file === undefined) {
      return;
    }
    if (entries.length === 0) {
      this.remove(sourceKey);
      return;
    }

    this.pages[this.key(sourceKey)] = {
      entries,
      commitFrom,
      isComplete,
      savedAt: Date.now()
    };
    this.trim();
    this.scheduleWrite();
  }

  public remove(sourceKey: string): void {
    if (this.file === undefined) {
      return;
    }
    if (this.pages[this.key(sourceKey)] !== undefined) {
      delete this.pages[this.key(sourceKey)];
      this.scheduleWrite();
    }
  }

  /** Write now and wait for it; also flushes a pending debounced write. */
  public async flush(): Promise<void> {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    await this.write();
  }

  private key(sourceKey: string): string {
    return createHash("sha256").update(sourceKey).digest("hex").slice(0, 32);
  }

  /**
   * Keep the newest MAX_SOURCES pages. Restoring an ancient source is worth
   * less than staying bounded on disk; the view refetches what it needs.
   */
  private trim(): void {
    const keys = Object.keys(this.pages);
    if (keys.length <= MAX_SOURCES) {
      return;
    }
    const oldest = keys
      .sort((a, b) => this.pages[a].savedAt - this.pages[b].savedAt)
      .slice(0, keys.length - MAX_SOURCES);
    for (const key of oldest) {
      delete this.pages[key];
    }
  }

  /**
   * Coalesce writes: paging fires once per page, and serializing a 20 000-entry
   * page on each would stall the extension host.
   */
  private scheduleWrite(): void {
    if (this.writeTimer !== undefined) {
      return;
    }
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      void this.write();
    }, 1500);
    this.writeTimer.unref?.();
  }

  private async write(): Promise<void> {
    if (this.file === undefined) {
      return;
    }
    // A write already in flight may be writing older content; let it finish,
    // then write again so the newest state wins.
    if (this.writing) {
      await this.writing;
    }

    const payload: IStoreFile = {
      version: LOG_CACHE_VERSION,
      pages: this.pages
    };

    this.writing = (async () => {
      try {
        await fs.mkdir(path.dirname(this.file!), { recursive: true });
        // Write beside the target and rename: a crash mid-write leaves the
        // previous good file rather than a truncated one.
        const temp = this.file! + ".tmp";
        await fs.writeFile(temp, JSON.stringify(payload), "utf8");
        await fs.rename(temp, this.file!);
      } catch (error) {
        console.warn("SVN: could not save the log cache", error);
      } finally {
        this.writing = undefined;
      }
    })();

    await this.writing;
  }
}
