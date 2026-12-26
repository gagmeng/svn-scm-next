import {
  DecorationOptions,
  Disposable,
  l10n,
  Range,
  StatusBarAlignment,
  StatusBarItem,
  TextEditor,
  TextEditorDecorationType,
  ThemeColor,
  Uri,
  window,
  workspace
} from "vscode";
import { ISvnBlameInfo } from "./common/types";
import { SourceControlManager } from "./source_control_manager";
import { configuration } from "./helpers/configuration";
import { createBlameHover } from "./blameHover";
import { applyLineChanges, newLineMap, lineDelta } from "./lineMapping";
import type { Repository } from "./repository";

const DEBOUNCE_MS = 200;

/**
 * GitLens-style inline blame: shows `author • r123` at the end of the line
 * the cursor is on, inside ordinary file editors (complementing the separate
 * blame tab). Blame data is fetched lazily once per file and cached until the
 * file is saved.
 */
export class InlineBlameProvider implements Disposable {
  private _disposables: Disposable[] = [];
  private _cache = new Map<string, ISvnBlameInfo[]>(); // key: fsPath
  private _pending = new Set<string>(); // fsPath with blame fetch in flight
  private _failed = new Set<string>(); // fsPath whose blame failed once — don't retry-loop
  // Bumped on every save: a fetch started before the save must not write its
  // now-stale result into the cache when it lands.
  private _generation = new Map<string, number>();
  // Unsaved edits shift line numbers away from the cached blame (which
  // describes the saved file). For each tracked file, `_lineMap` maps a
  // current line index to the line index it had when the file was last
  // saved. It is tracked from the first edit on, even before blame loads.
  private _lineMap = new Map<string, number[]>();
  private _decorationType: TextEditorDecorationType;
  private _debounceTimer: NodeJS.Timeout | undefined;
  private _disposed = false;
  private _sourceControlManager: SourceControlManager;
  /** Commit messages keyed by repository root + revision. */
  private _messageCache = new Map<string, string>();
  /** Failed lookup marker: revision has no message or the log call failed. */
  private _messageFailures = new Set<string>();
  /** Current-line blame (`author • rN`) shown in the window status bar. */
  private _statusBarItem: StatusBarItem;

  constructor(sourceControlManager: SourceControlManager) {
    this._sourceControlManager = sourceControlManager;

    this._decorationType = window.createTextEditorDecorationType({
      after: {
        color: new ThemeColor("descriptionForeground"),
        fontStyle: "italic",
        margin: "0 0 0 2em"
      }
    });
    this._disposables.push(this._decorationType);

    this._statusBarItem = window.createStatusBarItem(
      "svn.inlineBlame.currentLine",
      StatusBarAlignment.Right,
      100
    );
    this._disposables.push(this._statusBarItem);

    this._disposables.push(
      window.onDidChangeActiveTextEditor(editor => this.onEditorChange(editor)),
      window.onDidChangeTextEditorSelection(e =>
        this.onSelectionChange(e.textEditor)
      ),
      workspace.onDidSaveTextDocument(doc => this.onDocumentSaved(doc.uri)),
      workspace.onDidChangeTextDocument(e => this.onDocumentChanged(e)),
      workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("svn.inlineBlame.enabled")) {
          this.refreshAll();
        }
      })
    );

    this.onEditorChange(window.activeTextEditor);
  }

  private isEnabled(): boolean {
    return configuration.get<boolean>("inlineBlame.enabled", true);
  }

  private onEditorChange(editor: TextEditor | undefined): void {
    // A pending selection refresh from the previous editor must not fire
    // after the switch and bring that editor's blame back into the status bar.
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = undefined;
    }
    if (!editor) {
      this._statusBarItem.hide();
      return;
    }
    this.ensureBlame(editor);
    this.updateDecoration(editor, true);
  }

  private onSelectionChange(editor: TextEditor): void {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = undefined;
      if (
        editor !== window.activeTextEditor &&
        !window.visibleTextEditors.includes(editor)
      ) {
        return;
      }
      this.updateDecoration(editor, editor === window.activeTextEditor);
    }, DEBOUNCE_MS);
  }

  private onDocumentChanged(e: import("vscode").TextDocumentChangeEvent): void {
    const fsPath = e.document.uri.fsPath;
    if (e.document.uri.scheme !== "file" || e.contentChanges.length === 0) {
      return;
    }

    // The map is seeded on the first edit after a save. `document.lineCount`
    // is already the post-edit count, so the pre-edit count is recovered by
    // subtracting the net line delta of this event. Edits made before blame
    // data is cached are tracked too: the fetch may land afterwards.
    let map = this._lineMap.get(fsPath);
    if (!map) {
      let delta = 0;
      for (const change of e.contentChanges) {
        delta += lineDelta(change as any);
      }
      map = newLineMap(Math.max(1, e.document.lineCount - delta));
    }

    this._lineMap.set(fsPath, applyLineChanges(map, e.contentChanges as any));
  }

  /**
   * Map a current editor line back to the line it was on when the file was
   * last saved (which is what the cached blame describes), or `-1` for a
   * line the unsaved edits created — it has no committed author and must say
   * so instead of borrowing a neighbor's.
   */
  private savedLine(fsPath: string, currentLine: number): number {
    const map = this._lineMap.get(fsPath);
    if (!map || currentLine < 0 || currentLine >= map.length) {
      return currentLine;
    }
    return map[currentLine];
  }

  private onDocumentSaved(uri: Uri): void {
    if (uri.scheme !== "file") {
      return;
    }
    // Contents changed — cached blame line numbers no longer match.
    this._cache.delete(uri.fsPath);
    this._failed.delete(uri.fsPath);
    this._lineMap.delete(uri.fsPath);
    this._generation.set(
      uri.fsPath,
      (this._generation.get(uri.fsPath) ?? 0) + 1
    );
    const editor = window.visibleTextEditors.find(
      e => e.document.uri.toString() === uri.toString()
    );
    if (editor) {
      this.ensureBlame(editor);
      this.updateDecoration(editor, editor === window.activeTextEditor);
    }
  }

  /**
   * Fire-and-forget blame fetch for the editor's file. Decorations refresh
   * when the data lands, so typing is never blocked by the svn round-trip.
   */
  private ensureBlame(editor: TextEditor): void {
    const doc = editor.document;
    if (
      !this.isEnabled() ||
      doc.uri.scheme !== "file" ||
      this._pending.has(doc.uri.fsPath) ||
      this._failed.has(doc.uri.fsPath)
    ) {
      return;
    }
    if (this._cache.has(doc.uri.fsPath)) {
      return;
    }

    const fsPath = doc.uri.fsPath;
    this._pending.add(fsPath);
    const gen = this._generation.get(fsPath) ?? 0;
    (async () => {
      try {
        await this._sourceControlManager.isInitialized;
        if (this._disposed) return;
        const repository = this._sourceControlManager.getRepository(doc.uri);
        if (!repository) {
          this._failed.add(fsPath);
          return;
        }
        const blameData = await repository.blame(doc.uri);
        if (this._disposed || (this._generation.get(fsPath) ?? 0) !== gen) {
          // Saved mid-flight — the data describes pre-save line numbers.
          return;
        }
        this._cache.set(fsPath, blameData);
        // Refresh whichever visible editor is showing this file
        for (const visible of window.visibleTextEditors) {
          if (visible.document.uri.fsPath === fsPath) {
            this.updateDecoration(visible, visible === window.activeTextEditor);
          }
        }
        this.enrichMessages(fsPath, blameData, repository);
      } catch {
        this._failed.add(fsPath);
      } finally {
        this._pending.delete(fsPath);
        if (!this._disposed && (this._generation.get(fsPath) ?? 0) !== gen) {
          // The save-time ensureBlame() was short-circuited by this very
          // in-flight fetch; re-trigger now that the slot is free.
          this._failed.delete(fsPath);
          const visible = window.visibleTextEditors.find(
            e => e.document.uri.fsPath === fsPath
          );
          if (visible) {
            this.ensureBlame(visible);
          }
        }
      }
    })();
  }

  /**
   * Fetch commit messages for the revisions in this file once, so the inline
   * hover and the status bar tooltip show the same Message as the blame tab.
   */
  private enrichMessages(
    fsPath: string,
    blameData: ISvnBlameInfo[],
    repository: Repository
  ): void {
    const revisions = new Set<string>();
    for (const info of blameData) {
      if (!info.revision) {
        continue;
      }
      const key = this.messageKey(repository, info.revision);
      if (!this._messageCache.has(key) && !this._messageFailures.has(key)) {
        revisions.add(info.revision);
      }
    }
    if (revisions.size === 0) {
      return;
    }

    const list = [...revisions];
    (async () => {
      try {
        const entries = await repository.logRevisions(
          list,
          repository.getRepositoryRoot() ?? undefined
        );
        const found = new Set<string>();
        for (const entry of entries) {
          this._messageCache.set(
            this.messageKey(repository, entry.revision),
            entry.msg ?? ""
          );
          found.add(entry.revision);
        }
        for (const revision of list) {
          if (!found.has(revision)) {
            this._messageFailures.add(this.messageKey(repository, revision));
          }
        }
      } catch {
        for (const revision of list) {
          this._messageFailures.add(this.messageKey(repository, revision));
        }
      }

      // 日志查询结束时，行内装饰和状态栏可能已被释放，不能再绘制。
      if (this._disposed) return;
      for (const visible of window.visibleTextEditors) {
        if (visible.document.uri.fsPath === fsPath) {
          this.updateDecoration(visible, visible === window.activeTextEditor);
        }
      }
    })();
  }

  private messageKey(repository: Repository, revision: string): string {
    return `${repository.root}\u0000${revision}`;
  }

  private withMessage(info: ISvnBlameInfo, uri: Uri): ISvnBlameInfo {
    if (info.message !== undefined || !info.revision) {
      return info;
    }
    const repository = this._sourceControlManager.getRepository(uri);
    if (!repository) {
      return info;
    }
    const cached = this._messageCache.get(
      this.messageKey(repository, info.revision)
    );
    if (cached === undefined) {
      return info;
    }
    return { ...info, message: cached };
  }

  private updateDecoration(editor: TextEditor, updateStatusBar: boolean): void {
    const doc = editor.document;
    if (!this.isEnabled() || doc.uri.scheme !== "file") {
      editor.setDecorations(this._decorationType, []);
      if (updateStatusBar) {
        this.hideStatusBar();
      }
      return;
    }

    const blameData = this._cache.get(doc.uri.fsPath);
    if (!blameData) {
      editor.setDecorations(this._decorationType, []);
      if (updateStatusBar) {
        this.hideStatusBar();
      }
      return;
    }

    const line = editor.selection.active.line;
    const mapped = this.savedLine(doc.uri.fsPath, line);
    const info = mapped >= 0 ? blameData[mapped] : undefined;

    let text: string;
    if (!info || !info.revision) {
      // A line written by the in-flight edits (mapped < 0), or a committed
      // file's locally modified line whose blame entry has no `<commit>`:
      // attributing it to whoever committed neighboring code would be a lie.
      text = l10n.t("Not committed yet");
      if (updateStatusBar) {
        this.updateStatusBar(undefined, doc.uri);
      }
    } else {
      text = info.author
        ? `${info.author} • r${info.revision}`
        : `r${info.revision}`;
      if (updateStatusBar) {
        this.updateStatusBar(info, doc.uri);
      }
    }

    let lineEnd: Range;
    try {
      const docLine = doc.lineAt(line);
      lineEnd = new Range(
        line,
        docLine.range.end.character,
        line,
        docLine.range.end.character
      );
    } catch {
      editor.setDecorations(this._decorationType, []);
      if (updateStatusBar) {
        this.hideStatusBar();
      }
      return;
    }

    const decoration: DecorationOptions = {
      range: lineEnd,
      renderOptions: {
        after: {
          contentText: text
        }
      }
    };
    if (info && info.revision) {
      decoration.hoverMessage = createBlameHover(
        this.withMessage(info, doc.uri),
        {
          fileUri: doc.uri,
          includeTraceLinks: false
        }
      );
    }
    editor.setDecorations(this._decorationType, [decoration]);
  }

  /**
   * Reflect the current line's blame in the global status bar, e.g.
   * `$(person) alice • r123`. Clicking opens the diff that revision made to
   * this file.
   */
  private updateStatusBar(info: ISvnBlameInfo | undefined, uri: Uri): void {
    if (!info || !info.revision) {
      this._statusBarItem.text = `$(person) ${l10n.t("Not committed yet")}`;
      this._statusBarItem.tooltip = l10n.t(
        "This line has no committed revision yet."
      );
      this._statusBarItem.command = undefined;
      this._statusBarItem.show();
      return;
    }

    const label = info.author
      ? `${info.author} • r${info.revision}`
      : `r${info.revision}`;
    this._statusBarItem.text = `$(person) ${label}`;
    this._statusBarItem.command = {
      command: "svn.blame.openRevisionDiff",
      title: l10n.t("Open Revision Changes"),
      arguments: [{ revision: info.revision, file: uri.toString() }]
    };

    this._statusBarItem.tooltip = createBlameHover(
      this.withMessage(info, uri),
      {
        fileUri: uri,
        includeTraceLinks: false
      }
    );
    this._statusBarItem.show();
  }

  private hideStatusBar(): void {
    this._statusBarItem.hide();
  }

  private refreshAll(): void {
    if (!this.isEnabled()) {
      for (const editor of window.visibleTextEditors) {
        editor.setDecorations(this._decorationType, []);
      }
      this.hideStatusBar();
      return;
    }
    for (const editor of window.visibleTextEditors) {
      this.ensureBlame(editor);
      this.updateDecoration(editor, editor === window.activeTextEditor);
    }
    if (!window.activeTextEditor) {
      this.hideStatusBar();
    }
  }

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }
    this._statusBarItem.hide();
    this._disposables.forEach(d => d.dispose());
  }
}
