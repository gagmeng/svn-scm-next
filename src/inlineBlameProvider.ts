import {
  DecorationOptions,
  Disposable,
  l10n,
  Range,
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
import { applyLineChanges, newLineMap, lineDelta } from "./lineMapping";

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
  private _sourceControlManager: SourceControlManager;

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
    if (!editor) {
      return;
    }
    this.ensureBlame(editor);
    this.updateDecoration(editor);
  }

  private onSelectionChange(editor: TextEditor): void {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = setTimeout(() => {
      this.updateDecoration(editor);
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
      this.updateDecoration(editor);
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
        const repository = this._sourceControlManager.getRepository(doc.uri);
        if (!repository) {
          this._failed.add(fsPath);
          return;
        }
        const blameData = await repository.blame(doc.uri);
        if ((this._generation.get(fsPath) ?? 0) !== gen) {
          // Saved mid-flight — the data describes pre-save line numbers.
          return;
        }
        this._cache.set(fsPath, blameData);
        // Refresh whichever visible editor is showing this file
        for (const visible of window.visibleTextEditors) {
          if (visible.document.uri.fsPath === fsPath) {
            this.updateDecoration(visible);
          }
        }
      } catch {
        this._failed.add(fsPath);
      } finally {
        this._pending.delete(fsPath);
        if ((this._generation.get(fsPath) ?? 0) !== gen) {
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

  private updateDecoration(editor: TextEditor): void {
    const doc = editor.document;
    if (!this.isEnabled() || doc.uri.scheme !== "file") {
      editor.setDecorations(this._decorationType, []);
      return;
    }

    const blameData = this._cache.get(doc.uri.fsPath);
    if (!blameData) {
      editor.setDecorations(this._decorationType, []);
      return;
    }

    const line = editor.selection.active.line;
    const mapped = this.savedLine(doc.uri.fsPath, line);

    let text: string;
    if (mapped < 0) {
      // A line written by the in-flight edits: attributing it to whoever
      // committed the neighboring code is a lie.
      text = l10n.t("Not committed yet");
    } else {
      const info = blameData[mapped];
      if (!info || !info.revision) {
        editor.setDecorations(this._decorationType, []);
        return;
      }
      text = info.author
        ? `${info.author} • r${info.revision}`
        : `r${info.revision}`;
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
    editor.setDecorations(this._decorationType, [decoration]);
  }

  private refreshAll(): void {
    if (!this.isEnabled()) {
      for (const editor of window.visibleTextEditors) {
        editor.setDecorations(this._decorationType, []);
      }
      return;
    }
    for (const editor of window.visibleTextEditors) {
      this.ensureBlame(editor);
      this.updateDecoration(editor);
    }
  }

  public dispose(): void {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }
    this._disposables.forEach(d => d.dispose());
  }
}
