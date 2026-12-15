import {
  FileSystemProvider,
  Event,
  FileChangeEvent,
  EventEmitter,
  Uri,
  Disposable,
  FileStat,
  FileType,
  FileSystemError,
  FileChangeType,
  workspace
} from "vscode";
import * as path from "path";
import * as crypto from "crypto";
import { iconv } from "./vscodeModules";
import { configuredEncoding } from "./encoding";

export class File implements FileStat {
  type: FileType;
  ctime: number;
  mtime: number;
  size: number;
  name: string;
  data?: Uint8Array;

  constructor(name: string) {
    this.type = FileType.File;
    this.ctime = Date.now();
    this.mtime = Date.now();
    this.size = 0;
    this.name = name;
  }
}

export class Directory implements FileStat {
  type: FileType;
  ctime: number;
  mtime: number;
  size: number;

  name: string;
  entries: Map<string, File | Directory>;

  constructor(name: string) {
    this.type = FileType.Directory;
    this.ctime = Date.now();
    this.mtime = Date.now();
    this.size = 0;
    this.name = name;
    this.entries = new Map();
  }
}

export type Entry = File | Directory;

class TempSvnFs implements FileSystemProvider, Disposable {
  private _emitter = new EventEmitter<FileChangeEvent[]>();
  private _bufferedEvents: FileChangeEvent[] = [];
  private _fireSoonHandler?: ReturnType<typeof setTimeout>;
  private _root = new Directory("");
  private _disposables: Disposable[] = [];

  readonly onDidChangeFile: Event<FileChangeEvent[]> = this._emitter.event;

  constructor() {
    try {
      this._disposables.push(
        workspace.registerFileSystemProvider("tempsvnfs", this, {
          isCaseSensitive: true
        })
      );
    } catch {
      // The scheme is already registered. That happens when the extension
      // host loads the production bundle and the test run then requires the
      // compiled sources too: both build a module-level instance, and VS Code
      // allows one provider per scheme. The bundle's instance serves the
      // scheme; this one still creates temp files (it just is not the
      // registered reader), so a diff opened through it still resolves. Not
      // rethrowing keeps the import from aborting the whole extension.
    }
    this._disposables.push(
      workspace.onDidCloseTextDocument(event => {
        if (event.uri.scheme === "tempsvnfs") {
          this.delete(event.uri);
        }
      })
    );
  }

  watch(_resource: Uri): Disposable {
    return new Disposable(() => {});
  }

  stat(uri: Uri): FileStat {
    return this._lookup(uri, false);
  }

  readDirectory(uri: Uri): [string, FileType][] {
    const entry = this._lookupAsDirectory(uri, false);
    const result: [string, FileType][] = [];
    for (const [name, child] of entry.entries) {
      result.push([name, child.type]);
    }

    return result;
  }

  createDirectory(uri: Uri): void {
    const basename = path.posix.basename(uri.path);
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    const parent = this._lookupAsDirectory(dirname, false);

    const entry = new Directory(basename);
    parent.entries.set(entry.name, entry);
    parent.mtime = Date.now();
    parent.size += 1;

    this._fireSoon(
      { type: FileChangeType.Changed, uri: dirname },
      { type: FileChangeType.Created, uri }
    );
  }

  readFile(uri: Uri): Uint8Array {
    const data = this._lookupAsFile(uri, false).data;
    if (data) {
      return data;
    }

    throw FileSystemError.FileNotFound();
  }

  writeFile(
    uri: Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean }
  ): void {
    const basename = path.posix.basename(uri.path);
    const parent = this._lookupParentDirectory(uri);
    let entry = parent.entries.get(basename);
    if (entry instanceof Directory) {
      throw FileSystemError.FileIsADirectory(uri);
    }

    if (!entry && !options.create) {
      throw FileSystemError.FileNotFound(uri);
    }

    if (entry && options.create && !options.overwrite) {
      throw FileSystemError.FileExists(uri);
    }

    if (!entry) {
      entry = new File(basename);
      parent.entries.set(basename, entry);
      this._fireSoon({ type: FileChangeType.Created, uri });
    }

    entry.mtime = Date.now();
    entry.size = content.byteLength;
    entry.data = content;

    this._fireSoon({ type: FileChangeType.Changed, uri });
  }

  delete(uri: Uri): void {
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    const basename = path.posix.basename(uri.path);
    const parent = this._lookupAsDirectory(dirname, false);
    if (!parent.entries.has(basename)) {
      throw FileSystemError.FileNotFound(uri);
    }
    parent.entries.delete(basename);
    parent.mtime = Date.now();
    parent.size -= 1;

    this._fireSoon(
      { type: FileChangeType.Changed, uri: dirname },
      { type: FileChangeType.Deleted, uri }
    );
  }

  rename(oldUri: Uri, newUri: Uri, options: { overwrite: boolean }): void {
    if (!options.overwrite && this._lookup(newUri, true)) {
      throw FileSystemError.FileExists(newUri);
    }

    const entry = this._lookup(oldUri, false);
    const oldParent = this._lookupParentDirectory(oldUri);

    const newParent = this._lookupParentDirectory(newUri);
    const newName = path.posix.basename(newUri.path);

    oldParent.entries.delete(entry.name);
    entry.name = newName;
    newParent.entries.set(newName, entry);

    this._fireSoon(
      { type: FileChangeType.Deleted, uri: oldUri },
      { type: FileChangeType.Created, uri: newUri }
    );
  }

  /**
   * A one-off text document under `tempsvnfs`, for content that has no file
   * on disk: a commit preview, a revision range diff.
   *
   * The name carries a counter so repeated previews in one session open as
   * separate documents instead of overwriting the tab behind the user.
   */
  private tempDocumentCount = 0;

  public createTempDocument(folder: string, name: string, content: string) {
    const dir = `doc-${folder}-${++this.tempDocumentCount}`;
    if (!this._root.entries.has(dir)) {
      this.createDirectory(Uri.parse(`tempsvnfs:/${dir}`));
    }
    const uri = Uri.parse(`tempsvnfs:/${dir}/${name}`, true);
    this.writeFile(uri, encodeForEditor(content, uri), {
      create: true,
      overwrite: true
    });
    return uri;
  }

  async createTempSvnRevisionFile(
    svnUri: Uri,
    revision: string,
    content: string
  ) {
    const fname = `r${revision}_${path.basename(svnUri.fsPath)}`;
    const hash = crypto.createHash("md5");
    const filePathHash = hash.update(svnUri.path).digest("hex");

    if (!this._root.entries.has(filePathHash)) {
      this.createDirectory(Uri.parse(`tempsvnfs:/${filePathHash}`));
    }

    const uri = Uri.parse(`tempsvnfs:/${filePathHash}/${fname}`, true);

    this.writeFile(uri, encodeForEditor(content, uri), {
      create: true,
      overwrite: true
    });

    return uri;
  }

  dispose(): void {
    this._disposables.forEach(disposable => disposable.dispose());
    this._disposables = [];

    for (const [name] of this.readDirectory(Uri.parse("tempsvnfs:/"))) {
      this.delete(Uri.parse(`tempsvnfs:/${name}`));
    }
  }

  private _lookup(uri: Uri, silent: false): Entry;
  private _lookup(uri: Uri, silent: boolean): Entry | undefined;
  private _lookup(uri: Uri, silent: boolean): Entry | undefined {
    const parts = uri.path.split("/");
    let entry: Entry = this._root;

    for (const part of parts) {
      if (!part) {
        continue;
      }

      let child: Entry | undefined;
      if (entry instanceof Directory) {
        child = entry.entries.get(part);
      }

      if (!child) {
        if (!silent) {
          throw FileSystemError.FileNotFound(uri);
        } else {
          return undefined;
        }
      }

      entry = child;
    }

    return entry;
  }

  private _lookupAsDirectory(uri: Uri, silent: boolean): Directory {
    const entry = this._lookup(uri, silent);
    if (entry instanceof Directory) {
      return entry;
    }

    throw FileSystemError.FileNotADirectory(uri);
  }

  private _lookupAsFile(uri: Uri, silent: boolean): File {
    const entry = this._lookup(uri, silent);
    if (entry instanceof File) {
      return entry;
    }

    throw FileSystemError.FileIsADirectory(uri);
  }

  private _lookupParentDirectory(uri: Uri): Directory {
    const dirname = uri.with({ path: path.posix.dirname(uri.path) });
    return this._lookupAsDirectory(dirname, false);
  }

  private _fireSoon(...events: FileChangeEvent[]): void {
    this._bufferedEvents.push(...events);

    if (this._fireSoonHandler) {
      clearTimeout(this._fireSoonHandler);
    }

    this._fireSoonHandler = setTimeout(() => {
      this._emitter.fire(this._bufferedEvents);
      this._bufferedEvents.length = 0;
    }, 1);
  }
}

/**
 * Encode revision content the way the editor will decode it on open.
 *
 * The content is already decoded text: `svn cat` output went through `exec`,
 * which detected and removed the source file's encoding. It has to be turned
 * back into bytes for the file system, and the editor reads those bytes back
 * with `files.encoding` — resolved for the document URI exactly as it will be
 * when the file opens, language-specific `[lang].files.encoding` included.
 * Writing UTF-8 into a file the editor then reads as GBK, or the reverse,
 * garbles every non-ASCII character, which is what a Chinese commit viewed
 * from the log used to look like.
 *
 * `svn.default.encoding` is deliberately not consulted: it names the encoding
 * of SVN's *output*, which `show()` has already undone by this point.
 */
export function encodeForEditor(content: string, uri: Uri): Buffer {
  const encoding = configuredEncoding(uri);

  if (encoding && iconv.encodingExists(encoding)) {
    return Buffer.from(iconv.encode(content, encoding));
  }

  return Buffer.from(content);
}

export const tempSvnFs = new TempSvnFs();
