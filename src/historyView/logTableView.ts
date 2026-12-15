import * as crypto from "crypto";
import {
  commands,
  Disposable,
  WebviewView,
  WebviewViewProvider,
  window
} from "vscode";
import { dispose } from "../util";
import { stylesheet } from "../webview";
import { getLogTableStrings, renderLogTableHtml } from "./logTableHtml";
import {
  IRowArgs,
  ITableState,
  LogTableController
} from "./logTableController";
import { RepoLogProvider } from "./repoLogProvider";

/**
 * The log table as a dockable view in the SCM container.
 *
 * Same table, same data and same row commands as the editor tab
 * (`LogTablePanel`); the difference is placement. A view is where someone who
 * lives in the sidebar wants it: beside the tree, beside the changes list,
 * and remembered across window reloads by the workbench.
 *
 * A view's webview is destroyed when it is hidden and its `resolveWebviewView`
 * runs again when it comes back, so the controller posts the current state on
 * every `ready` rather than assuming one long-lived document.
 */
export class LogTableView implements WebviewViewProvider, Disposable {
  private view: WebviewView | undefined;
  private controller: LogTableController | undefined;
  private readonly disposables: Disposable[] = [];
  /**
   * Subscriptions of the document currently on screen.
   *
   * A view is resolved again every time it is shown, and the old document's
   * message handler is not disposed by the workbench — it keeps the old
   * `WebviewView` (and its controller) alive. Draining this on every resolve
   * is what stops the stale document from still answering for the new one,
   * which showed up as two `loadMore` calls for one click.
   */
  private documentDisposables: Disposable[] = [];

  /**
   * @param viewId the contributed view id. Overridable only so tests can
   *   drive a second instance: the workbench allows one provider per id, and
   *   the extension under test already owns the real one.
   * @param registerCommands register the title-button command. Off for a
   *   test instance, which would otherwise collide with the real one.
   */
  constructor(
    private readonly provider: RepoLogProvider,
    viewId = "repologTable",
    registerCommands = true
  ) {
    this.disposables.push(
      window.registerWebviewViewProvider(viewId, this, {
        // Re-create the document rather than keeping a hidden one alive: a
        // long log is not worth holding in memory while the view is hidden.
        webviewOptions: { retainContextWhenHidden: false }
      })
    );

    if (!registerCommands) {
      return;
    }

    this.disposables.push(
      // The docked view's title button: same table, full width, in an editor
      // tab. `openTableInEditor` is registered by `RepoLogProvider` (which
      // owns the tab), so this command only forwards to it — and the two are
      // deliberately distinct ids: the title button in package.json names
      // this one, so the view does not have to know where the tab lives.
      commands.registerCommand("svn.repolog.viewInEditor", () =>
        commands.executeCommand("svn.repolog.openTableInEditor")
      )
    );
  }

  public dispose() {
    dispose(this.disposables);
    dispose(this.documentDisposables);
    this.controller?.dispose();
  }

  public resolveWebviewView(view: WebviewView): void {
    dispose(this.documentDisposables);
    this.documentDisposables = [];

    this.view = view;

    view.webview.options = { enableScripts: true };

    this.controller?.dispose();
    this.controller = new LogTableController(this.provider, state =>
      this.post(state)
    );

    this.documentDisposables.push(
      view.webview.onDidReceiveMessage(message =>
        this.controller?.handleMessage(message)
      ),
      // The document goes away with the view; the controller is re-created on
      // the next resolve, so nothing needs to survive it here.
      view.onDidDispose(() => {
        this.view = undefined;
        this.controller?.dispose();
        this.controller = undefined;
      })
    );
    view.webview.html = renderLogTableHtml({
      nonce: crypto.randomBytes(16).toString("hex"),
      cspSource: view.webview.cspSource,
      styleUri: stylesheet(view.webview, "log-table"),
      sidebar: true,
      strings: getLogTableStrings()
    });
  }

  /**
   * Post a state, if the view currently has a document.
   *
   * A hidden view's webview is gone; `postMessage` there resolves to `false`
   * and the state would be dropped — which is fine, because the next `ready`
   * (when the view is shown again) pulls the current state from the provider.
   */
  private post(state: ITableState) {
    if (this.view !== undefined) {
      void this.view.webview.postMessage({ command: "state", state });
    }
  }

  /** Test hook: the state most recently handed to the view's webview. */
  public lastStateForTest(): ITableState | undefined {
    return this.controller?.lastStateForTest();
  }

  public async dispatchForTest(command: string, args: IRowArgs) {
    await this.controller?.dispatchForTest(command, args);
  }

  /** Whether the workbench has ever asked this provider to draw the view. */
  public get isResolved(): boolean {
    return this.view !== undefined;
  }
}
