import { posix as path } from "path";
import {
  commands,
  DecorationOptions,
  Disposable,
  l10n,
  MarkdownString,
  Range,
  TextEditor,
  TextEditorDecorationType,
  Uri,
  window,
  ThemeColor
} from "vscode";
import { ISvnBlameInfo, SvnUriAction } from "./common/types";
import { SourceControlManager } from "./source_control_manager";
import { toSvnUri, fromSvnUri } from "./uri";
import SvnError from "./svnError";

/**
 * Consecutive revisions alternate between a shaded and an unshaded line
 * background supplied by the theme, instead of assigning one of many
 * hard-coded colors. The revision number stays visible as text either way,
 * so the shading only has to group neighbouring lines, and it follows the
 * user's colour theme (including high contrast) for free.
 */
const BLAME_COLOR_LINE_LIMIT = 5000;

interface BlameSession {
  documentUri: Uri; // The svn:// URI of the blame document, used to re-find the editor
  blameData: ISvnBlameInfo[];
  decorationTypes: Map<string, TextEditorDecorationType>;
  fileUri: Uri;
  revision?: string;
  ready: boolean; // Whether decorations have been applied
}

export class BlameProvider implements Disposable {
  private _disposables: Disposable[] = [];
  private _sessions: Map<string, BlameSession> = new Map(); // key: document URI string
  private _restoring: Set<string> = new Set(); // URIs currently being restored
  private _sourceControlManager: SourceControlManager;
  private _applying = false; // Guard against re-entrant applyDecorations

  constructor(sourceControlManager: SourceControlManager) {
    this._sourceControlManager = sourceControlManager;

    this._disposables.push(
      window.onDidChangeActiveTextEditor(() => this.onEditorChanged()),
      window.onDidChangeVisibleTextEditors(() =>
        this.onVisibleEditorsChanged()
      ),
      window.onDidChangeTextEditorSelection(e => {
        const session = this.getSessionForEditor(e.textEditor);
        if (session) {
          this.updateStatusBar(e.textEditor, session);
        }
      })
    );
  }

  private getSessionForEditor(editor: TextEditor): BlameSession | undefined {
    return this._sessions.get(editor.document.uri.toString());
  }

  private updateStatusBar(editor: TextEditor, session: BlameSession): void {
    const line = editor.selection.active.line;
    const blameInfo = session.blameData[line];
    if (blameInfo && blameInfo.revision) {
      commands.executeCommand(
        "setContext",
        "svnBlameCurrentRevision",
        blameInfo.revision
      );
    } else {
      commands.executeCommand("setContext", "svnBlameCurrentRevision", "");
    }
  }

  /**
   * Toggle blame annotations for the active editor
   */
  public async toggleBlame(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (session) {
      this.clearSession(session.documentUri.toString());
      return;
    }

    await this.showBlame(editor.document.uri);
  }

  /**
   * Show blame for a specific file URI, optionally at a specific revision
   * @param fileUri The original file:// URI of the file to blame
   * @param blameRevision The revision range for blame (e.g. "1:123"), or undefined for HEAD
   */
  public async showBlame(fileUri: Uri, blameRevision?: string): Promise<void> {
    const repository = this._sourceControlManager.getRepository(fileUri);
    if (!repository) {
      window.showWarningMessage(
        l10n.t("No SVN repository found for this file.")
      );
      return;
    }

    // Clear existing session for this specific document if any
    // (will be replaced after opening the new tab)

    // Open in a new tab using svn:// URI with modified path (like OpenHeadFile)
    let editor: TextEditor | undefined;
    const basename = path.basename(fileUri.path);
    const basedir = path.dirname(fileUri.path);

    // Determine the revision label for the tab title
    // and the single revision for svn cat (file content display)
    let revisionLabel: string;
    let catRevision: string | undefined;
    if (blameRevision) {
      // blameRevision is like "1:123", extract the end revision
      const endRev = blameRevision.includes(":")
        ? blameRevision.split(":")[1]
        : blameRevision;
      revisionLabel = `Blame r${endRev}`;
      catRevision = endRev; // svn cat needs a single revision, not a range
    } else {
      revisionLabel = "Blame HEAD";
      catRevision = undefined;
    }

    // Use single revision for svn cat (file content), range is only for svn blame
    const svnUri = toSvnUri(
      fileUri,
      SvnUriAction.SHOW,
      catRevision ? { ref: catRevision } : {}
    );
    const uri = svnUri.with({
      path: path.join(basedir, `${basename} (${revisionLabel})`)
    });
    // Clean up existing session for the same URI (e.g. re-tracing same revision)
    const existingUriStr = uri.toString();
    const oldSession = this._sessions.get(existingUriStr);
    if (oldSession) {
      for (const [, decorationType] of oldSession.decorationTypes) {
        decorationType.dispose();
      }
      oldSession.decorationTypes.clear();
    }

    // Pre-register a placeholder session to prevent tryRestoreBlameSession from duplicating
    const session: BlameSession = {
      documentUri: uri,
      blameData: [],
      decorationTypes: new Map(),
      fileUri,
      revision: blameRevision,
      ready: false
    };
    this._sessions.set(existingUriStr, session);

    await commands.executeCommand<void>("vscode.open", uri, { preview: true });
    editor = window.activeTextEditor;

    if (!editor) {
      this._sessions.delete(uri.toString());
      return;
    }

    try {
      // Use the full range for blame, single revision for file content
      const blameData = await repository.blame(fileUri, blameRevision);

      commands.executeCommand("setContext", "svnBlameActive", true);

      session.blameData = blameData;

      this.applyDecorations(editor, blameData, session);
    } catch (err) {
      let msg: string;
      if (err instanceof SvnError) {
        msg = err.stderrFormated || err.stderr || err.message;
      } else {
        msg = err instanceof Error ? err.message : String(err);
      }
      window.showErrorMessage(l10n.t("SVN blame failed: {0}", msg));
    }
  }

  /**
   * Trace (blame) at a specific revision from the current blame view
   */
  public async traceRevision(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (!session) {
      return;
    }

    const line = editor.selection.active.line;
    const blameInfo = session.blameData[line];

    if (!blameInfo || !blameInfo.revision) {
      window.showInformationMessage(l10n.t("No revision info for this line."));
      return;
    }

    const revision = blameInfo.revision;

    if (revision === "1" || revision === "0") {
      window.showInformationMessage(
        l10n.t("Already at the earliest revision.")
      );
      return;
    }

    // Blame the file up to this revision (full file content at that revision)
    await this.showBlame(session.fileUri, `1:${revision}`);
  }

  /**
   * Trace from the previous revision of the selected line
   * e.g. line is r123 → blame up to r122 (see what the file looked like before r123 changed it)
   */
  public async tracePreviousRevision(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (!session) {
      return;
    }

    const line = editor.selection.active.line;
    const blameInfo = session.blameData[line];

    if (!blameInfo || !blameInfo.revision) {
      window.showInformationMessage(l10n.t("No revision info for this line."));
      return;
    }

    const revision = parseInt(blameInfo.revision, 10);

    if (isNaN(revision) || revision <= 1) {
      window.showInformationMessage(
        l10n.t("Already at the earliest revision.")
      );
      return;
    }

    // Blame up to revision-1 (the state before this revision's changes)
    await this.showBlame(session.fileUri, `1:${revision - 1}`);
  }

  /**
   * Apply blame decorations to the editor
   */
  private applyDecorations(
    editor: TextEditor,
    blameData: ISvnBlameInfo[],
    session: BlameSession
  ): void {
    if (!blameData.length || this._applying) {
      return;
    }

    this._applying = true;
    try {
      // If decoration types already exist, reuse them (just re-set decorations)
      // This avoids flickering when switching tabs
      if (session.decorationTypes.size > 0) {
        this.reapplyDecorations(editor, blameData, session);
        return;
      }

      // First time: create decoration types
      // Calculate max widths for alignment
      let maxAuthorLen = 0;
      for (const info of blameData) {
        if (info.author && info.author.length > maxAuthorLen) {
          maxAuthorLen = info.author.length;
        }
      }

      // --- Decoration 1: Revision column ---
      // Every line starts with `r123` in the line-number colour, so the column
      // reads as an extension of the gutter rather than a second foreground.
      const revDecoType = window.createTextEditorDecorationType({
        before: {
          contentText: "",
          color: new ThemeColor("editorLineNumber.foreground"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__rev__", revDecoType);

      const revDecorations: DecorationOptions[] = blameData.map((info, i) => ({
        range: new Range(i, 0, i, 0),
        hoverMessage: this.createHoverMessage(info.revision, info.author),
        renderOptions: {
          before: {
            contentText: info.revision ? `r${info.revision}` : "–"
          }
        }
      }));
      editor.setDecorations(revDecoType, revDecorations);

      // --- Decoration 2: Author column (fixed width) ---
      // Descriptions sit a step back from the revision so the eye follows
      // revision → author → code. Long names are clipped; the full author is
      // in the hover.
      const authorDecoType = window.createTextEditorDecorationType({
        before: {
          width: `${Math.max(4, Math.min(20, maxAuthorLen))}ch`,
          contentText: "",
          color: new ThemeColor("descriptionForeground"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__author__", authorDecoType);

      const authorDecorations: DecorationOptions[] = blameData.map(
        (info, i) => ({
          range: new Range(i, 0, i, 0),
          renderOptions: {
            before: {
              contentText: info.author
                ? info.author.length > 20
                  ? `${info.author.slice(0, 19)}…`
                  : info.author
                : ""
            }
          }
        })
      );
      editor.setDecorations(authorDecoType, authorDecorations);

      // --- Decoration 3: Separator column ---
      // A thin rule in the indent-guide colour marks where the code starts.
      const sepDecoType = window.createTextEditorDecorationType({
        before: {
          contentText: "",
          color: new ThemeColor("editorIndentGuide.background1"),
          margin: "0 8px 0 0"
        }
      });
      session.decorationTypes.set("__sep__", sepDecoType);

      const sepDecorations: DecorationOptions[] = blameData.map((_, i) => ({
        range: new Range(i, 0, i, 0),
        renderOptions: {
          before: {
            contentText: "\u2502"
          }
        }
      }));
      editor.setDecorations(sepDecoType, sepDecorations);

      // --- Decoration 4: Line shading per revision group ---
      // Skipped for very large files: shading each group is cheap, but the
      // thousands of DecorationOptions it implies do not scale.
      if (blameData.length <= BLAME_COLOR_LINE_LIMIT) {
        const stripeDecoType = window.createTextEditorDecorationType({
          isWholeLine: true,
          backgroundColor: new ThemeColor("tree.tableOddRowsBackground")
        });
        session.decorationTypes.set("__stripe__", stripeDecoType);

        const stripes: Range[] = [];
        let shaded = false;
        blameData.forEach((info, i) => {
          if (i > 0 && blameData[i - 1].revision !== info.revision) {
            shaded = !shaded;
          }
          if (shaded) {
            stripes.push(new Range(i, 0, i, 0));
          }
        });
        editor.setDecorations(stripeDecoType, stripes);
      }

      session.ready = true;
    } finally {
      this._applying = false;
    }
  }

  /**
   * Re-apply decorations using existing decoration types (no dispose/create cycle)
   * Called when VSCode loses decorations after tab switch
   */
  private reapplyDecorations(
    editor: TextEditor,
    blameData: ISvnBlameInfo[],
    session: BlameSession
  ): void {
    // Re-apply revision decorations
    const revDecoType = session.decorationTypes.get("__rev__");
    if (revDecoType) {
      const revDecorations: DecorationOptions[] = blameData.map((info, i) => ({
        range: new Range(i, 0, i, 0),
        hoverMessage: this.createHoverMessage(info.revision, info.author),
        renderOptions: {
          before: {
            contentText: info.revision ? `r${info.revision}` : "–"
          }
        }
      }));
      editor.setDecorations(revDecoType, revDecorations);
    }

    // Re-apply author decorations
    const authorDecoType = session.decorationTypes.get("__author__");
    if (authorDecoType) {
      const authorDecorations: DecorationOptions[] = blameData.map(
        (info, i) => ({
          range: new Range(i, 0, i, 0),
          renderOptions: {
            before: {
              contentText: info.author
                ? info.author.length > 20
                  ? `${info.author.slice(0, 19)}…`
                  : info.author
                : ""
            }
          }
        })
      );
      editor.setDecorations(authorDecoType, authorDecorations);
    }

    // Re-apply separator decorations
    const sepDecoType = session.decorationTypes.get("__sep__");
    if (sepDecoType) {
      const sepDecorations: DecorationOptions[] = blameData.map((_, i) => ({
        range: new Range(i, 0, i, 0),
        renderOptions: {
          before: {
            contentText: "\u2502"
          }
        }
      }));
      editor.setDecorations(sepDecoType, sepDecorations);
    }

    // Re-apply group shading (skipped for large files, as in applyDecorations)
    const stripeDecoType = session.decorationTypes.get("__stripe__");
    if (stripeDecoType) {
      const stripes: Range[] = [];
      let shaded = false;
      blameData.forEach((info, i) => {
        if (i > 0 && blameData[i - 1].revision !== info.revision) {
          shaded = !shaded;
        }
        if (shaded) {
          stripes.push(new Range(i, 0, i, 0));
        }
      });
      editor.setDecorations(stripeDecoType, stripes);
    }
  }

  /**
   * Create a hover message with command links
   */
  private createHoverMessage(
    revision: string | undefined,
    author: string | undefined
  ): MarkdownString {
    const md = new MarkdownString(undefined, true);
    // Only the two blame commands are trusted; arbitrary content in the
    // revision or author fields can never turn into a command link.
    md.isTrusted = {
      enabledCommands: [
        "svn.blame.traceRevision",
        "svn.blame.tracePreviousRevision"
      ]
    };

    if (!revision) {
      md.appendMarkdown(`$(info) ${l10n.t("No blame info available")}`);
      return md;
    }

    md.appendMarkdown(`**${l10n.t("Revision")}:** r${revision}`);
    if (author) {
      md.appendMarkdown(`  \n**${l10n.t("Author")}:** `);
      md.appendText(author);
    }

    md.appendMarkdown(`\n\n---\n\n`);

    const traceArgs = encodeURIComponent(JSON.stringify({ revision }));
    md.appendMarkdown(
      `[$(git-commit) ${l10n.t("Trace previous revision")}](command:svn.blame.traceRevision?${traceArgs})`
    );

    md.appendMarkdown(`  \n`);

    const prevRev = parseInt(revision, 10);
    if (!isNaN(prevRev) && prevRev > 1) {
      const prevArgs = encodeURIComponent(JSON.stringify({ revision }));
      md.appendMarkdown(
        `[$(arrow-left) ${l10n.t("Trace from previous revision")}](command:svn.blame.tracePreviousRevision?${prevArgs})`
      );
    }

    return md;
  }

  /**
   * Clear a specific blame session by document URI
   */
  private clearSession(docUriStr: string): void {
    const session = this._sessions.get(docUriStr);
    if (session) {
      for (const [, decorationType] of session.decorationTypes) {
        decorationType.dispose();
      }
      session.decorationTypes.clear();
      this._sessions.delete(docUriStr);
    }

    this.updateBlameContext();
  }

  /**
   * Clear all blame decorations
   */
  public clearBlame(): void {
    for (const [, session] of this._sessions) {
      for (const [, decorationType] of session.decorationTypes) {
        decorationType.dispose();
      }
      session.decorationTypes.clear();
    }
    this._sessions.clear();

    this.updateBlameContext();
  }

  private updateBlameContext(): void {
    const active = this._sessions.size > 0;
    commands.executeCommand("setContext", "svnBlameActive", active);
    if (!active) {
      commands.executeCommand("setContext", "svnBlameCurrentRevision", "");
    }
  }

  private onEditorChanged(): void {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }

    const session = this.getSessionForEditor(editor);
    if (session) {
      // Always re-apply when switching back (VSCode may have lost decorations)
      this.applyDecorations(editor, session.blameData, session);
    } else {
      this.tryRestoreBlameSession(editor);
    }
  }

  private onVisibleEditorsChanged(): void {
    if (this._applying) {
      return;
    }

    for (const editor of window.visibleTextEditors) {
      const session = this.getSessionForEditor(editor);
      if (session) {
        // Always re-apply when becoming visible (VSCode may have lost decorations)
        this.applyDecorations(editor, session.blameData, session);
      } else {
        this.tryRestoreBlameSession(editor);
      }
    }
  }

  /**
   * Try to restore a blame session for an un-restored blame tab
   */
  private async tryRestoreBlameSession(editor: TextEditor): Promise<void> {
    const uri = editor.document.uri;
    if (uri.scheme !== "svn" || !uri.path.includes("(Blame")) {
      return;
    }

    const uriStr = uri.toString();
    // Skip if already has a session or is currently being restored
    if (this._sessions.has(uriStr) || this._restoring.has(uriStr)) {
      return;
    }

    this._restoring.add(uriStr);
    try {
      // Wait for SVN to be ready before attempting restore
      await this._sourceControlManager.isInitialized;

      // Double-check after await
      if (this._sessions.has(uriStr)) {
        return;
      }

      const params = fromSvnUri(uri);
      if (params.action !== SvnUriAction.SHOW) {
        return;
      }

      const fileUri = Uri.file(params.fsPath);
      const repository = this._sourceControlManager.getRepository(fileUri);
      if (!repository) {
        return;
      }

      const catRevision = params.extra?.ref;
      let blameRevision: string | undefined;
      if (catRevision) {
        blameRevision = `1:${catRevision}`;
      }

      const blameData = await repository.blame(fileUri, blameRevision);

      // Triple-check after await
      if (this._sessions.has(uriStr)) {
        return;
      }

      const session: BlameSession = {
        documentUri: uri,
        blameData,
        decorationTypes: new Map(),
        fileUri,
        revision: blameRevision,
        ready: false
      };
      this._sessions.set(uriStr, session);

      this.applyDecorations(editor, blameData, session);
      commands.executeCommand("setContext", "svnBlameActive", true);
    } catch {
      // Silently skip tabs that can't be restored
    } finally {
      this._restoring.delete(uriStr);
    }
  }

  public get isBlameActive(): boolean {
    return this._sessions.size > 0;
  }

  public get activeSession(): BlameSession | undefined {
    const editor = window.activeTextEditor;
    if (!editor) {
      return undefined;
    }
    return this.getSessionForEditor(editor);
  }

  public dispose(): void {
    this.clearBlame();
    this._disposables.forEach(d => d.dispose());
    this._disposables = [];
  }
}
