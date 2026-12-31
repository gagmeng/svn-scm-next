import * as crypto from "crypto";
import {
  CancellationToken,
  CancellationTokenSource,
  commands,
  Disposable,
  l10n,
  Memento,
  Progress,
  Uri,
  ViewColumn,
  WebviewPanel,
  window
} from "vscode";
import { configuration } from "./helpers/configuration";
import { readFile } from "./fs";
import type { CommitGroup, PlannedCommit } from "./helpers/commitPaths";
import { renderCommitMessageHtml } from "./commitMessageHtml";
import { stylesheet } from "./webview";
import {
  AIProvider,
  isModelConfigError,
  NoStagedChangesError
} from "./ai/aiProvider";
import { getCommitAiStrings, ICommitAiResult } from "./ai/commitMessageAi";
import { confirmAiDisclosure } from "./commands/generateCommitMessage";
import {
  generateCommitMessageForGroups,
  ICommitGenerationGroup,
  IGeneratedCommitMessage
} from "./commands/commitMessageGeneration";
import { isCancellationError } from "./cancellation";

/**
 * Options for the commit dialog's AI generation. The dialog knows the exact
 * commit plan (a selection, not necessarily the staged group), so the default
 * generator runs against those paths; a test can swap in its own.
 */
export interface CommitAiOptions {
  /** Workspace state carrying the one-time AI disclosure acknowledgement. */
  readonly memento?: Memento;
  readonly generate?: (
    groups: readonly ICommitGenerationGroup[],
    token: CancellationToken,
    progress: Progress<{ message?: string }>,
    onChunk?: (text: string) => void
  ) => Promise<IGeneratedCommitMessage>;
}

export function noChangesToCommit() {
  return window.showInformationMessage(
    l10n.t("There are no changes to commit.")
  );
}

let panel: WebviewPanel | undefined;
let callback: ((message: string) => void) | undefined;
// Test hook, registered only under SVN_TEST: in production builds this
// command must not exist, otherwise any script could resolve an in-progress
// commit dialog. `npm test` and the smoke runner both export SVN_TEST=1 into
// the test host.
if (process.env.SVN_TEST === "1") {
  commands.registerCommand("svn.forceCommitMessageTest", (message: string) =>
    callback?.(message)
  );
}

export function dispose() {
  panel?.dispose();
}

function repositoryOf(
  group: CommitGroup
):
  | Pick<import("./repository").Repository, "patchBuffer" | "log" | "memento">
  | undefined {
  return (group as Partial<PlannedCommit>).repository;
}

async function showCommitInput(
  message: string | undefined,
  groups: readonly CommitGroup[],
  ai: CommitAiOptions = {}
): Promise<string | undefined> {
  // A second invocation must not dispose an unrelated, unsaved draft.
  if (panel) {
    panel.reveal();
    return undefined;
  }

  const firstRepository = groups
    .map(repositoryOf)
    .find(repository => repository !== undefined);
  const memento = ai.memento ?? firstRepository?.memento;

  return new Promise<string | undefined>(resolve => {
    const allowed = new Map(
      groups.flatMap(group =>
        group.paths.map(file => [file, group.root] as const)
      )
    );
    const current = window.createWebviewPanel(
      "svnCommitMessage",
      l10n.t("Commit message"),
      ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel = current;
    let picking = false;
    let previewed = false;
    let activeGeneration:
      | { requestId?: number; source: CancellationTokenSource }
      | undefined;
    let aiEnabled: boolean | undefined;
    let stateVersion = 0;
    let configSubscription: Disposable | undefined;
    let disposed = false;

    const restorePreviewFocus = () => {
      if (panel === current && current.active && previewed) {
        previewed = false;
        void current.webview.postMessage({ command: "restorePreviewFocus" });
      }
    };
    current.onDidChangeViewState(restorePreviewFocus);

    const postAi = (payload: Record<string, unknown>) => {
      if (disposed || panel !== current) return;
      try {
        const result = current.webview.postMessage?.(payload);
        void Promise.resolve(result).catch(() => undefined);
      } catch {
        // The panel may have been disposed while a request was finishing.
      }
    };

    const cancelGeneration = () => {
      // 先释放本轮，再通知取消。旧生成器可能同步回调，也可能迟迟不返回。
      const previous = activeGeneration;
      activeGeneration = undefined;
      previous?.source.cancel();
    };

    const publishAiState = (enabled: boolean, modelName?: string) => {
      if (disposed || panel !== current) return;
      if (aiEnabled === undefined) {
        current.webview.html = renderCommitMessageHtml({
          message,
          groups,
          nonce: crypto.randomBytes(16).toString("hex"),
          cspSource: current.webview.cspSource,
          styleUri: stylesheet(current.webview, "commit-message"),
          aiEnabled: enabled,
          modelName
        });
      } else {
        postAi({
          command: "aiState",
          enabled,
          modelName,
          version: stateVersion
        });
      }
      aiEnabled = enabled;
    };

    const syncAiState = async (): Promise<void> => {
      // 初始渲染和后续刷新共用版本号，慢查询不能把已关闭的功能重新打开。
      const version = ++stateVersion;
      if (!configuration.get<boolean>("ai.enabled", true)) {
        cancelGeneration();
        publishAiState(false);
        return;
      }
      // 重新启用时无需等待模型查询即可发起下一轮。
      if (aiEnabled === false) publishAiState(true, "");
      let label: string | undefined;
      try {
        label = await new AIProvider().currentModelLabel();
      } catch {
        label = undefined;
      }
      if (version === stateVersion) publishAiState(true, label);
    };

    const finish = (value?: string) => {
      if (panel !== current) return;
      disposed = true;
      cancelGeneration();
      configSubscription?.dispose();
      configSubscription = undefined;
      resolve(value);
      current.dispose();
    };
    callback = finish;
    current.onDidDispose(() => {
      disposed = true;
      if (panel === current) {
        panel = undefined;
        callback = undefined;
      }
      cancelGeneration();
      configSubscription?.dispose();
      configSubscription = undefined;
      resolve(undefined);
    });
    configSubscription = configuration.onDidChange(() => {
      if (panel === current) void syncAiState();
    });

    const sources: ICommitGenerationGroup[] = groups
      .filter(group => group.paths.length > 0)
      .map(group => ({
        root: group.root,
        paths: group.paths,
        repository: repositoryOf(group)
      }));

    const disabledResult = (): ICommitAiResult => ({
      status: "error",
      error: l10n.t("AI features are disabled in settings (svn.ai.enabled).")
    });

    const runGeneration = async (requestId?: number) => {
      if (activeGeneration || disposed) return;
      if (!configuration.get<boolean>("ai.enabled", true)) {
        postAi({ command: "aiDone", requestId, result: disabledResult() });
        return;
      }
      // 从等待披露确认起就占用本轮，失效的确认也不能替后续请求记录同意。
      const source = new CancellationTokenSource();
      const generation = { requestId, source };
      activeGeneration = generation;
      const strings = getCommitAiStrings();
      let result: ICommitAiResult | undefined;
      try {
        const agreed = await confirmAiDisclosure(
          memento && {
            get: memento.get.bind(memento),
            keys: () => memento.keys(),
            update: (key, value) =>
              source.token.isCancellationRequested
                ? Promise.resolve()
                : memento.update(key, value)
          }
        );
        if (activeGeneration !== generation) return;
        if (!agreed || source.token.isCancellationRequested) {
          result = { status: "stopped" };
          return;
        }
        if (!configuration.get<boolean>("ai.enabled", true)) {
          result = disabledResult();
          return;
        }
        const runner = ai.generate ?? generateCommitMessageForGroups;
        const generated = await runner(
          sources,
          source.token,
          { report: () => {} },
          text => {
            if (
              activeGeneration === generation &&
              !source.token.isCancellationRequested
            ) {
              postAi({ command: "aiChunk", requestId, text });
            }
          }
        );
        if (source.token.isCancellationRequested) {
          result = { status: "stopped" };
        } else if (!generated.message.trim()) {
          result = {
            status: "error",
            modelName: generated.modelName,
            error: strings.noText
          };
        } else {
          result = {
            status: "done",
            text: generated.message,
            modelName: generated.modelName,
            truncated: generated.truncated,
            skippedBinary: generated.skippedBinary
          };
        }
      } catch (error) {
        if (
          source.token.isCancellationRequested ||
          isCancellationError(error)
        ) {
          result = { status: "stopped" };
        } else if (isModelConfigError(error)) {
          result = {
            status: "error",
            configError: true,
            error: strings.modelSettingsHint
          };
        } else if (
          error instanceof NoStagedChangesError ||
          (typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === "no-staged-changes")
        ) {
          result = {
            status: "error",
            error: l10n.t("No staged changes to generate commit message from.")
          };
        } else {
          const detail =
            error instanceof Error ? error.message : String(error ?? "");
          result = {
            status: "error",
            error: detail || strings.requestFailed
          };
        }
      } finally {
        source.dispose();
        // 只允许当前轮次释放占用、回传结果和刷新模型状态。
        if (activeGeneration === generation) {
          activeGeneration = undefined;
          if (result) {
            postAi({ command: "aiDone", requestId, result });
            void syncAiState();
          }
        }
      }
    };

    current.webview.onDidReceiveMessage(async event => {
      if (panel !== current || !event) return;
      if (event.command === "ready") {
        void syncAiState();
      } else if (event.command === "generateAiCommitMessage") {
        void runGeneration(event.requestId);
      } else if (event.command === "stopAiCommitMessage") {
        if (
          activeGeneration &&
          activeGeneration.requestId === event.requestId
        ) {
          activeGeneration.source.cancel();
        }
      } else if (event.command === "openAiSettings") {
        void Promise.resolve(
          commands.executeCommand("svn.configureAIModels")
        ).catch(() => undefined);
      } else if (event.command === "pickCommitMessage" && !picking) {
        picking = true;
        let previous: string | undefined;
        try {
          const root =
            groups.length > 1
              ? await window.showQuickPick(
                  groups.map(group => group.root),
                  {
                    placeHolder: l10n.t(
                      "Select a working copy for message history"
                    )
                  }
                )
              : groups[0]?.root;
          if (root && panel === current) {
            previous = await commands.executeCommand<string>(
              "svn.pickCommitMessage",
              root,
              "selectOnly"
            );
          }
        } finally {
          picking = false;
          // Also signal dismissal, so the editor can re-enable its controls.
          if (panel === current) {
            await current.webview.postMessage({
              command: "setMessage",
              message: previous
            });
          }
        }
      } else if (
        event.command === "previewFile" &&
        !previewed &&
        allowed.has(event.file)
      ) {
        previewed = true;
        let opened: boolean | undefined;
        try {
          opened = await commands.executeCommand<boolean>(
            "svn.previewCommitFile",
            event.file,
            allowed.get(event.file)
          );
        } finally {
          // An empty diff or error may not take focus away from this panel.
          // For a real document wait for the next activation, not showTextDocument.
          if (!opened) restorePreviewFocus();
        }
      } else if (
        event.command === "commit" &&
        !picking &&
        allowed.size > 0 &&
        typeof event.message === "string"
      ) {
        finish(event.message);
      } else if (event.command === "cancel") {
        finish();
      }
    });
    void syncAiState();
  });
}

/**
 * Resolve the commit template, if configured.
 *
 * `svn.commit.template` accepts either an inline string or a `file://` URI
 * pointing at a template file. The template is only used when the input box
 * is empty, so it never overwrites a message the user already typed.
 */
async function resolveCommitTemplate(): Promise<string | undefined> {
  const template = configuration.get<string>("commit.template");
  if (!template) {
    return undefined;
  }

  if (template.startsWith("file://")) {
    try {
      const filePath = Uri.parse(template).fsPath;
      return await readFile(filePath, { encoding: "utf8" });
    } catch (error) {
      console.warn("SVN: unable to read commit template file", error);
      return undefined;
    }
  }

  return template;
}

export async function inputCommitMessage(
  message?: string,
  promptNew: boolean = true,
  groups: readonly CommitGroup[] = [],
  ai?: CommitAiOptions
): Promise<string | undefined> {
  // Pre-fill from the commit template when the input box is empty. Assigning
  // the result unconditionally used to turn an empty box into `undefined`
  // when no template is configured — indistinguishable from a cancel, so the
  // "commit without a message" warning below was never reached.
  let templateApplied = false;
  if (!message) {
    const template = await resolveCommitTemplate();
    if (template !== undefined) {
      message = template;
      templateApplied = true;
    }
  }

  // A template the user never saw must not be committed verbatim (the SCM
  // input-box path never shows it): open the editor panel for review.
  if (promptNew || templateApplied) {
    message = await showCommitInput(message, groups, ai);
  }

  const checkEmptyMessage = configuration.get<boolean>(
    "commit.checkEmptyMessage",
    true
  );

  if (message === "" && checkEmptyMessage) {
    const confirm = l10n.t("Commit anyway");
    const allowEmpty = await window.showWarningMessage(
      l10n.t("Commit without a message?"),
      { modal: true },
      confirm
    );

    if (allowEmpty === confirm) {
      return "";
    } else {
      return undefined;
    }
  }
  return message;
}
