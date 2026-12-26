import {
  FileSystemProvider,
  workspace,
  Disposable,
  FileStat,
  Uri,
  FileSystemError,
  FileType,
  FileChangeEvent,
  EventEmitter,
  Event,
  window,
  FileChangeType
} from "vscode";
import { isUtf8 } from "buffer";
import { decodeText } from "./encoding";
import { SourceControlManager } from "./source_control_manager";
import { fromSvnUri } from "./uri";
import { SvnUriAction, RepositoryChangeEvent } from "./common/types";
import { debounce, throttle } from "./decorators";
import {
  filterEvent,
  eventToPromise,
  isDescendant,
  pathEquals,
  EmptyDisposable
} from "./util";

const THREE_MINUTES = 1000 * 60 * 3;
const FIVE_MINUTES = 1000 * 60 * 5;

/**
 * Hard cap on cached virtual documents. The time-based cleanup runs every five
 * minutes, but a user scrolling through a long history can open hundreds of
 * diff editors in that window; without a size cap the cache grows unbounded.
 */
const MAX_CACHE_SIZE = 1000;

interface CacheRow {
  uri: Uri;
  timestamp: number;
}

export class SvnFileSystemProvider implements FileSystemProvider, Disposable {
  private disposables: Disposable[] = [];
  private cache = new Map<string, CacheRow>();

  private _onDidChangeFile = new EventEmitter<FileChangeEvent[]>();
  readonly onDidChangeFile: Event<FileChangeEvent[]> =
    this._onDidChangeFile.event;

  private changedRepositoryRoots = new Set<string>();
  private cleanupInterval?: ReturnType<typeof setInterval>;

  constructor(private sourceControlManager: SourceControlManager) {
    this.disposables.push(
      sourceControlManager.onDidChangeRepository(
        this.onDidChangeRepository,
        this
      ),
      workspace.registerFileSystemProvider("svn", this, {
        isReadonly: true,
        isCaseSensitive: true
      })
    );

    // Keep the handle: without it the timer outlives dispose() and pins this
    // provider in memory after the extension is deactivated.
    this.cleanupInterval = setInterval(() => this.cleanup(), FIVE_MINUTES);
  }

  private onDidChangeRepository({ repository }: RepositoryChangeEvent): void {
    this.changedRepositoryRoots.add(repository.root);
    this.eventuallyFireChangeEvents();
  }

  @debounce(1100)
  private eventuallyFireChangeEvents(): void {
    this.fireChangeEvents();
  }

  @throttle
  private async fireChangeEvents(): Promise<void> {
    if (!window.state.focused) {
      const onDidFocusWindow = filterEvent(
        window.onDidChangeWindowState,
        e => e.focused
      );
      await eventToPromise(onDidFocusWindow);
    }

    const events: FileChangeEvent[] = [];

    for (const { uri } of this.cache.values()) {
      const fsPath = uri.fsPath;

      for (const root of this.changedRepositoryRoots) {
        if (isDescendant(root, fsPath)) {
          events.push({ type: FileChangeType.Changed, uri });
          break;
        }
      }
    }

    if (events.length > 0) {
      this._onDidChangeFile.fire(events);
    }

    this.changedRepositoryRoots.clear();
  }

  watch(): Disposable {
    return EmptyDisposable;
  }

  async stat(uri: Uri): Promise<FileStat> {
    await this.sourceControlManager.isInitialized;

    const { fsPath } = fromSvnUri(uri);

    const repository = this.sourceControlManager.getRepository(fsPath);

    if (!repository) {
      throw FileSystemError.FileNotFound;
    }

    // Avoid `svn list` here. VS Code may call stat() multiple times when
    // opening a diff, and `svn list` can be very slow on large working copies.
    //
    // The virtual SVN document does not require an accurate size/mtime for
    // diff rendering. If metadata becomes necessary, prefer a cheaper local
    // source (for example `svn info`) or cache the result instead of calling
    // `svn list` on every stat().

    return { type: FileType.File, size: 0, mtime: 0, ctime: 0 };
  }

  readDirectory(): Thenable<[string, FileType][]> {
    throw new Error("readDirectory is not implemented");
  }

  createDirectory(): void {
    throw new Error("createDirectory is not implemented");
  }

  async readFile(uri: Uri): Promise<Uint8Array> {
    await this.sourceControlManager.isInitialized;

    const { fsPath, extra, action } = fromSvnUri(uri);

    const repository = this.sourceControlManager.getRepository(fsPath);

    if (!repository) {
      throw FileSystemError.FileNotFound();
    }

    const cacheKey = uri.toString();
    const timestamp = new Date().getTime();
    const cacheValue: CacheRow = { uri: uri, timestamp };

    this.cache.set(cacheKey, cacheValue);

    try {
      if (action === SvnUriAction.SHOW) {
        return await repository.showBuffer(fsPath, extra.ref);
      }
      let log: Buffer | undefined;
      if (action === SvnUriAction.LOG) {
        log = await repository.plainLogBuffer();
      } else if (action === SvnUriAction.LOG_REVISION && extra.revision) {
        log = await repository.plainLogByRevisionBuffer(extra.revision);
      } else if (action === SvnUriAction.LOG_SEARCH && extra.search) {
        log = await repository.plainLogByTextBuffer(extra.search);
      }
      if (log) {
        // 非 XML 日志含本地代码页的日期，虚拟文档统一提供 UTF-8。
        // 文件内容和补丁仍须保留原始字节。
        return isUtf8(log) ? log : Buffer.from(decodeText(log), "utf8");
      }
      if (action === SvnUriAction.PATCH) {
        return await repository.patchBuffer([fsPath]);
      }
    } catch (error) {
      // Returning an empty buffer here would make VS Code treat the original
      // side as an empty file, so a failed `svn cat` would render as "every
      // line deleted". Surface the failure instead.
      console.error("SVN: unable to read virtual file", error);
      throw FileSystemError.FileNotFound(uri);
    }

    throw FileSystemError.FileNotFound(uri);
  }

  writeFile(): void {
    throw new Error("writeFile is not implemented");
  }

  delete(): void {
    throw new Error("delete is not implemented");
  }

  rename(): void {
    throw new Error("rename is not implemented");
  }

  private cleanup(): void {
    const now = new Date().getTime();
    const cache = new Map<string, CacheRow>();

    for (const row of this.cache.values()) {
      const { fsPath } = fromSvnUri(row.uri);
      const isOpen = workspace.textDocuments
        .filter(d => d.uri.scheme === "file")
        .some(d => pathEquals(d.uri.fsPath, fsPath));

      if (isOpen || now - row.timestamp < THREE_MINUTES) {
        cache.set(row.uri.toString(), row);
      } else {
        // TODO: should fire delete events?
      }
    }

    // LRU eviction: if the time-based pass still left too many entries, drop
    // the oldest ones. Open documents are never evicted.
    if (cache.size > MAX_CACHE_SIZE) {
      const sorted = [...cache.values()].sort(
        (a, b) => a.timestamp - b.timestamp
      );
      for (const row of sorted) {
        if (cache.size <= MAX_CACHE_SIZE) {
          break;
        }
        const { fsPath } = fromSvnUri(row.uri);
        const isOpen = workspace.textDocuments
          .filter(d => d.uri.scheme === "file")
          .some(d => pathEquals(d.uri.fsPath, fsPath));
        if (!isOpen) {
          cache.delete(row.uri.toString());
        }
      }
    }

    this.cache = cache;
  }

  dispose(): void {
    if (this.cleanupInterval !== undefined) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }

    this.disposables.forEach(d => d.dispose());
  }
}
