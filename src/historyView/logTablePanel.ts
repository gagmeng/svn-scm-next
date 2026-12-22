import * as crypto from "crypto";
import { Uri, WebviewPanel, window } from "vscode";
import { stylesheet } from "../webview";
import { getLogTableStrings, renderLogTableHtml } from "./logTableHtml";
import {
  IRowArgs,
  ITableState,
  LogTableController,
  logTableTitle
} from "./logTableController";
import { RepoLogProvider } from "./repoLogProvider";

/**
 * TortoiseSVN-style log table, in an editor tab.
 *
 * The tab is one of two hosts for the same table: `LogTableView` docks it in
 * the SCM container, where it sits beside the tree and the file lists. The
 * *behaviour* (selection, paging, row commands) lives in `LogTableController`
 * and is shared; this class only owns the document and the message channel.
 */
export class LogTablePanel {
  public static current: LogTablePanel | undefined;

  private readonly panel: WebviewPanel;
  private readonly controller: LogTableController;
  private readonly disposable: { dispose(): void };
  private disposed = false;

  public static show(provider: RepoLogProvider): LogTablePanel {
    if (LogTablePanel.current && !LogTablePanel.current.disposed) {
      LogTablePanel.current.panel.reveal();
      return LogTablePanel.current;
    }

    LogTablePanel.current = undefined;

    const panel = window.createWebviewPanel(
      "svnLogTable",
      logTableTitle(),
      { viewColumn: 1, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true }
    );

    LogTablePanel.current = new LogTablePanel(panel, provider);
    return LogTablePanel.current;
  }

  private constructor(panel: WebviewPanel, provider: RepoLogProvider) {
    this.panel = panel;
    this.panel.iconPath = Uri.file(
      // Reuse the activity-bar icon; a missing file only costs the tab icon.
      `${__dirname}/../icons/subversion-logo.svg`
    );

    this.controller = new LogTableController(
      provider,
      (state: ITableState) =>
        void this.panel.webview.postMessage({ command: "state", state })
    );

    this.disposable = panel.webview.onDidReceiveMessage(message =>
      this.controller.handleMessage(message)
    );

    // The page may be recreated by the editor (a reload, a moved tab), and
    // then it knows nothing; its `ready` message asks for state again.
    this.panel.webview.html = renderLogTableHtml({
      nonce: crypto.randomBytes(16).toString("hex"),
      cspSource: this.panel.webview.cspSource,
      styleUri: stylesheet(this.panel.webview, "log-table"),
      strings: getLogTableStrings()
    });

    panel.onDidDispose(() => this.dispose());
  }

  public dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    // A panel closed earlier can report its disposal after a newer one has
    // already taken over `current`; clearing it unconditionally would leave
    // the new panel unreachable.
    if (LogTablePanel.current === this) {
      LogTablePanel.current = undefined;
    }
    this.disposable.dispose();
    this.controller.dispose();
  }

  public reveal() {
    this.panel.reveal();
  }

  /**
   * The state most recently posted to the webview.
   *
   * The webview runs in its own process with no test hook back into this one,
   * so "what did the table receive" is only observable here. Tests read this
   * rather than scraping a rendered tab, which the test host does not show.
   */
  public lastStateForTest(): ITableState | undefined {
    return this.controller.lastStateForTest();
  }

  /**
   * The webview's own `runCommand` handler, invoked as if the page had sent it.
   *
   * Command wiring is the part that would silently rot if a tree command were
   * renamed; the webview side cannot prove it from its own process.
   */
  public async dispatchForTest(command: string, args: IRowArgs) {
    await this.controller.dispatchForTest(command, args);
  }
}
