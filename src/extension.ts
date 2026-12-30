import * as path from "path";
import {
  commands,
  Disposable,
  ExtensionContext,
  OutputChannel,
  Uri,
  window,
  l10n
} from "vscode";
import { registerCommands } from "./commands";
import { ConstructorPolicy } from "./common/types";
import { CheckActiveEditor } from "./contexts/checkActiveEditor";
import { OpenRepositoryCount } from "./contexts/openRepositoryCount";
import { configuration } from "./helpers/configuration";
import { SvnTimelineProvider } from "./timelineProvider";
import { getTimelineRegistrationStateForTest } from "./timelineProvider";
import * as messages from "./messages";
import { SourceControlManager } from "./source_control_manager";
import { Svn } from "./svn";
import { SvnFinder } from "./svnFinder";
import { toDisposable } from "./util";
import { BranchChangesProvider } from "./historyView/branchChangesProvider";
import { IncomingChangesProvider } from "./historyView/incomingChangesProvider";
import { RepoLogProvider } from "./historyView/repoLogProvider";
import { LogTableView } from "./historyView/logTableView";
import { IsSvn19orGreater } from "./contexts/isSvn19orGreater";
import { IsSvn18orGreater } from "./contexts/isSvn18orGreater";
import { IsSvn110orGreater } from "./contexts/isSvn110orGreater";
import { tempSvnFs } from "./temp_svn_fs";
import { SvnFileSystemProvider } from "./svnFileSystemProvider";
import { registerConfigMigration } from "./helpers/configMigration";
import { customModelStore } from "./ai/customModelStore";

// Test hook：只有测试宿主（SVN_TEST=1）才注册，不进入 package.json，
// 也不暴露给正式用户。用于在真实宿主里判断时间线 API 的注册结果。
if (process.env.SVN_TEST === "1") {
  commands.registerCommand("svn.timeline.getRegistrationForTest", () =>
    getTimelineRegistrationStateForTest()
  );
}

async function init(
  extensionContext: ExtensionContext,
  outputChannel: OutputChannel,
  disposables: Disposable[]
) {
  const pathHint = configuration.get<string>("path");
  const svnFinder = new SvnFinder();

  const info = await svnFinder.findSvn(pathHint);
  const svn = new Svn({ svnPath: info.path, version: info.version });
  const sourceControlManager = await new SourceControlManager(
    svn,
    ConstructorPolicy.Async,
    extensionContext
  );

  registerCommands(sourceControlManager, disposables);
  registerConfigMigration();

  // Each provider registers its own commands, so one that throws would take
  // out every provider constructed after it — the symptom being commands from
  // that point onwards reported as "not found" while earlier ones still work.
  // Isolate them: a broken provider costs its own feature, not the rest.
  // The dockable table and the tree share one `RepoLogProvider`: a second
  // instance would run its own `svn log` for every page and show a history
  // that could drift from the tree's. The table is therefore constructed
  // after the tree, from the instance the tree registered.
  let repoLogProvider: RepoLogProvider | undefined;

  const providers: Array<[string, () => Disposable]> = [
    ["filesystem", () => new SvnFileSystemProvider(sourceControlManager)],
    [
      "incomingChanges",
      () => new IncomingChangesProvider(sourceControlManager)
    ],
    ["timeline", () => new SvnTimelineProvider(sourceControlManager)],
    ["branchChanges", () => new BranchChangesProvider(sourceControlManager)],
    [
      "repoLog",
      () => {
        // 已加载的日志页按仓库记在全局存储里，重开窗口时大型仓库不必从
        // `svn log` 重新翻页。测试宿主没有 globalStorageUri 时自动关闭。
        repoLogProvider = new RepoLogProvider(
          sourceControlManager,
          extensionContext.globalStorageUri?.fsPath
        );
        void repoLogProvider
          .restoreStoredPages()
          .catch(error =>
            console.warn("SVN: could not restore the log cache", error)
          );
        return repoLogProvider;
      }
    ],
    [
      "repologTable",
      () => {
        if (!repoLogProvider) {
          throw new Error("the log tree provider failed to initialize");
        }
        return new LogTableView(repoLogProvider);
      }
    ],
    ["activeEditor", () => new CheckActiveEditor(sourceControlManager)],
    ["repositoryCount", () => new OpenRepositoryCount(sourceControlManager)],
    ["svn18", () => new IsSvn18orGreater(info.version)],
    ["svn19", () => new IsSvn19orGreater(info.version)],
    ["svn110", () => new IsSvn110orGreater(info.version)]
  ];

  for (const [name, construct] of providers) {
    try {
      disposables.push(construct());
    } catch (error) {
      console.error(`SVN: failed to initialize "${name}"`, error);
      outputChannel.appendLine(
        `Failed to initialize "${name}": ${
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)
        }`
      );
    }
  }

  // 按注册顺序释放：先让视图取消订阅，再关闭工作副本，避免退出时触发刷新。
  disposables.push(sourceControlManager, tempSvnFs);

  outputChannel.appendLine(`Using svn "${info.version}" from "${info.path}"`);

  const onOutput = (str: string) => outputChannel.append(str);
  svn.onOutput.addListener("log", onOutput);
  disposables.push(
    toDisposable(() => svn.onOutput.removeListener("log", onOutput))
  );
  disposables.push(toDisposable(messages.dispose));
  disposables.push(toDisposable(() => customModelStore.dispose()));
}

async function _activate(context: ExtensionContext, disposables: Disposable[]) {
  const outputChannel = window.createOutputChannel("Svn");
  commands.registerCommand("svn.showOutput", () => outputChannel.show());
  disposables.push(outputChannel);

  const showOutput = configuration.get<boolean>("showOutput");

  if (showOutput) {
    outputChannel.show();
  }

  const tryInit = async () => {
    try {
      await init(context, outputChannel, disposables);
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : String(err);
      if (!/Svn installation not found/.test(errMessage || "")) {
        throw err;
      }

      const shouldIgnore =
        configuration.get<boolean>("ignoreMissingSvnWarning") === true;

      if (shouldIgnore) {
        return;
      }

      console.warn(errMessage);
      outputChannel.appendLine(errMessage);
      outputChannel.show();

      const findSvnExecutable = l10n.t("Find SVN executable");
      const download = l10n.t("Download SVN");
      const neverShowAgain = l10n.t("Don't Show Again");
      const choice = await window.showWarningMessage(
        l10n.t(
          "SVN not found. Install it or configure it using the 'svn.path' setting."
        ),
        findSvnExecutable,
        download,
        neverShowAgain
      );

      if (choice === findSvnExecutable) {
        let filters: { [name: string]: string[] } | undefined;

        // For windows, limit to executable files
        if (path.sep === "\\") {
          filters = {
            svn: ["exe", "bat"]
          };
        }

        const executable = await window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          filters
        });

        if (executable && executable[0]) {
          const file = executable[0].fsPath;

          outputChannel.appendLine(`Updated "svn.path" with "${file}"`);

          await configuration.update("path", file);

          // Try Re-init after select the executable
          await tryInit();
        }
      } else if (choice === download) {
        commands.executeCommand(
          "vscode.open",
          Uri.parse("https://subversion.apache.org/packages.html")
        );
      } else if (choice === neverShowAgain) {
        await configuration.update("ignoreMissingSvnWarning", true);
      }
    }
  };

  await tryInit();
}

export async function activate(context: ExtensionContext) {
  const disposables: Disposable[] = [];
  context.subscriptions.push(
    new Disposable(() => Disposable.from(...disposables).dispose())
  );

  await _activate(context, disposables).catch(err => console.error(err));
}

// this method is called when your extension is deactivated
function deactivate() {}
exports.deactivate = deactivate;
