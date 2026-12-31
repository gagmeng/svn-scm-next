"use strict";

import * as crypto from "crypto";
import {
  CancellationTokenSource,
  commands,
  env,
  l10n,
  Memento,
  ProgressLocation,
  Uri,
  ViewColumn,
  WebviewPanel,
  window,
  workspace
} from "vscode";
import { configuration } from "../helpers/configuration";
import { isCancellationError } from "../cancellation";
import { ISvnLogEntry } from "../common/types";
import { ensureAiDisclosure } from "../commands/generateCommitMessage";
import { IRemoteRepository } from "../remoteRepository";
import { stylesheet } from "../webview";
import { AIProvider, isModelConfigError } from "./aiProvider";
import {
  AnalysisContextCollector,
  AnalysisKind,
  AnalysisPreset,
  AnalysisUnavailableError,
  IAnalysisArgs,
  IAnalysisContext
} from "./analysisContext";
import {
  getAnalysisStrings,
  IAnalysisSessionState,
  IAnalysisTurnView,
  renderAiAnalysisHtml
} from "./analysisHtml";
import { customModelStore } from "./customModelStore";

/** Everything needed to start one analysis session. */
export interface IAiAnalysisRequest {
  readonly repo: IRemoteRepository;
  /** The log source's branch root; scopes revision and range diffs. */
  readonly logTarget: Uri;
  readonly entry: ISvnLogEntry;
  readonly kind: AnalysisKind;
  readonly preset?: AnalysisPreset;
  readonly args: IAnalysisArgs;
  /** Workspace state carrying the one-time AI disclosure acknowledgement. */
  readonly memento?: Memento;
}

type MutableTurn = {
  role: "user" | "assistant";
  text: string;
  preset?: string;
  model?: string;
  status: "streaming" | "done" | "stopped" | "error";
  error?: string;
  configError?: boolean;
};

interface IActiveSession {
  readonly request: IAiAnalysisRequest;
  readonly preset: AnalysisPreset;
  readonly context: IAnalysisContext;
  readonly turns: MutableTurn[];
  busy: boolean;
  modelName?: string;
  notice?: string;
  configError?: boolean;
  cancel?: CancellationTokenSource;
}

interface IPendingLoad {
  readonly request: IAiAnalysisRequest;
  readonly preset: AnalysisPreset;
  readonly controller: AbortController;
}

interface IChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** Throttle interval for streaming updates posted to the page. */
const STREAM_FLUSH_MS = 60;

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || String(error);
  }
  return String(error ?? "");
}

function snapshot(turn: MutableTurn): IAnalysisTurnView {
  return {
    role: turn.role,
    text: turn.text,
    preset: turn.preset,
    model: turn.model,
    status: turn.status,
    error: turn.error,
    configError: turn.configError
  };
}

const PRESET_INSTRUCTIONS: Record<AnalysisPreset, string> = {
  analyze:
    "You are a senior code reviewer. Analyze this SVN change: summarize what changed, why it likely changed, how the parts relate, and any risks or follow-ups a maintainer should know. Be concrete and reference file names and symbols from the diff.",
  review:
    "Review this SVN change for bugs, regressions, security issues, performance problems and missing edge cases. List each finding with its severity (high, medium, low), the file and hunk it refers to, and a concrete suggested fix. If nothing serious is wrong, say so briefly.",
  purpose:
    "Explain the purpose of this SVN change in plain language: what problem it solves, what behavior changes for users or developers, and how it fits the commit message. Keep it concise.",
  tests:
    "Suggest concrete tests for this SVN change: unit tests, edge cases and manual checks. For each test give the scenario, the input or setup, and the expected result. Tailor the tests to the changed code."
};

const ASK_INSTRUCTION =
  "Answer the user's question about this SVN change using the change context below. Be concrete, reference file names and code from the diff, and say when the diff does not contain enough information to answer.";

/**
 * Host side of the `SVN: AI Analysis` editor tab.
 *
 * The page only renders: every SVN read and model call happens here, so
 * collapsing or disposing the sidebar log table never interrupts generation.
 * One panel is reused across analyses; starting another analysis replaces the
 * session once its change context is ready, so a refused target (a directory,
 * an empty diff) leaves the session already on screen untouched.
 */
export class AiAnalysisPanel {
  public static current: AiAnalysisPanel | undefined;

  private readonly ai = new AIProvider();
  private readonly disposables: Array<{ dispose(): void }> = [];
  private session?: IActiveSession;
  private pending?: IPendingLoad;
  private loading = false;
  private lastError?: string;
  private disposed = false;

  /**
   * Open (or reveal) the analysis tab and start a session for `request`.
   * Returns undefined when AI features are disabled, so no empty tab is
   * created for a feature the user turned off.
   */
  public static open(request: IAiAnalysisRequest): AiAnalysisPanel | undefined {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      window.showErrorMessage(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
      return undefined;
    }
    if (AiAnalysisPanel.current && !AiAnalysisPanel.current.disposed) {
      const panel = AiAnalysisPanel.current.panel;
      panel.reveal(ViewColumn.Active, false);
      void AiAnalysisPanel.current.load(request);
      return AiAnalysisPanel.current;
    }
    const webviewPanel = window.createWebviewPanel(
      "svnAiAnalysis",
      l10n.t("SVN: AI Analysis"),
      { viewColumn: ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    AiAnalysisPanel.current = new AiAnalysisPanel(webviewPanel);
    void AiAnalysisPanel.current.load(request);
    return AiAnalysisPanel.current;
  }

  private constructor(private readonly panel: WebviewPanel) {
    this.panel.iconPath = Uri.file(`${__dirname}/../icons/subversion-logo.svg`);
    this.panel.webview.html = renderAiAnalysisHtml({
      nonce: crypto.randomBytes(16).toString("hex"),
      cspSource: this.panel.webview.cspSource,
      styleUri: stylesheet(this.panel.webview, "ai-analysis")
    });
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(message => {
        void this.handleMessage(message).catch(() => undefined);
      }),
      customModelStore.onDidChange(() => {
        void this.refreshModelName();
      }),
      this.panel.onDidDispose(() => this.dispose())
    );
  }

  /** Session state most recently posted; used by tests and `ready`. */
  private post(message: Record<string, unknown>): void {
    if (this.disposed) return;
    void Promise.resolve(this.panel.webview.postMessage(message)).catch(() => {
      // The tab may already be gone; dropping the message is expected.
    });
  }

  private postState(): void {
    if (this.disposed) return;
    const state = this.session ? this.buildState(this.session) : null;
    this.post({
      command: "session",
      state,
      loading: this.loading,
      error: state ? undefined : this.lastError
    });
  }

  private buildState(session: IActiveSession): IAnalysisSessionState {
    const context = session.context;
    const strings = getAnalysisStrings();
    const last = session.turns[session.turns.length - 1];
    let error: string | undefined;
    if (session.configError) {
      error = strings.modelSettingsHint;
    } else if (last && last.role === "assistant" && last.status === "error") {
      error = last.error || strings.requestFailed;
    } else if (last && last.role === "assistant" && last.status === "stopped") {
      error = session.notice || strings.stopped;
    }
    return {
      kind: context.kind,
      label: context.label,
      chips: context.chips,
      diff: context.diff,
      truncated: context.truncated,
      skippedBinary: context.skippedBinary,
      meta: context.meta,
      modelName: session.modelName,
      busy: session.busy,
      turns: session.turns.map(snapshot),
      notice: session.notice,
      error,
      configError: session.configError
    };
  }

  /**
   * Collect the change context and start the first turn. The previous
   * session stays visible while the new context is prepared; a refused
   * target reports itself with a notification and keeps that session.
   */
  public async load(request: IAiAnalysisRequest): Promise<void> {
    if (this.disposed) return;
    if (!configuration.get<boolean>("ai.enabled", true)) {
      window.showErrorMessage(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
      return;
    }
    if (request.memento) {
      const agreed = await ensureAiDisclosure(request.memento);
      if (!agreed || this.disposed) {
        return;
      }
    }

    this.cancelPending();
    this.cancelStream();
    const controller = new AbortController();
    const pending: IPendingLoad = {
      request,
      preset: request.preset ?? "analyze",
      controller
    };
    this.pending = pending;
    this.loading = true;
    this.lastError = undefined;
    this.postState();

    try {
      const collector = new AnalysisContextCollector(
        request.repo,
        request.logTarget
      );
      const context = await collector.collect(
        request.kind,
        request.entry,
        request.args,
        controller.signal
      );
      if (this.disposed || this.pending !== pending) {
        return;
      }
      const modelName = await this.ai.currentModelLabel();
      if (this.disposed || this.pending !== pending) {
        return;
      }
      this.pending = undefined;
      this.loading = false;
      const session: IActiveSession = {
        request,
        preset: pending.preset,
        context,
        turns: [],
        busy: false,
        modelName
      };
      this.session = session;
      this.postState();
      await this.runTurn(session);
    } catch (error) {
      if (this.disposed || this.pending !== pending) {
        return;
      }
      this.pending = undefined;
      this.loading = false;
      if (controller.signal.aborted || isCancellationError(error)) {
        this.lastError = getAnalysisStrings().cancelledNotice;
        this.postState();
        return;
      }
      if (error instanceof AnalysisUnavailableError) {
        window.showInformationMessage(error.message);
        this.lastError = error.message;
      } else {
        logAnalysisError(error);
        window.showErrorMessage(
          l10n.t("AI analysis failed: {0}", errorText(error))
        );
        this.lastError = errorText(error);
      }
      this.postState();
    }
  }

  /**
   * A follow-up question in the current session. Messages are built from the
   * visible turn history, so the model sees the same conversation the user
   * does.
   */
  public async ask(question: string): Promise<void> {
    const session = this.session;
    const text = question.trim();
    if (!session || session.busy || !text) {
      return;
    }
    await this.runTurn(session, text);
  }

  /** Re-run the last failed or stopped answer from the same user turn. */
  public async retry(): Promise<void> {
    const session = this.session;
    if (!session || session.busy) {
      return;
    }
    const turns = session.turns;
    const lastIndex = turns.length - 1;
    const last = turns[lastIndex];
    if (!last || last.role !== "assistant") {
      return;
    }
    if (last.status !== "error" && last.status !== "stopped") {
      return;
    }
    const userTurn = turns[lastIndex - 1];
    if (!userTurn || userTurn.role !== "user") {
      return;
    }
    turns.length = lastIndex - 1;
    const isFirst = turns.length === 0;
    const question =
      isFirst && session.context.kind !== "ask"
        ? undefined
        : userTurn.text || undefined;
    await this.runTurn(session, question);
  }

  /** Cancel a pending context load or an in-flight answer. */
  public stop(): void {
    if (this.pending) {
      this.pending.controller.abort();
    }
    this.session?.cancel?.cancel();
  }

  private cancelPending(): void {
    if (this.pending) {
      const pending = this.pending;
      this.pending = undefined;
      this.loading = false;
      pending.controller.abort();
    }
  }

  private cancelStream(): void {
    const session = this.session;
    if (session?.cancel) {
      session.cancel.cancel();
    }
  }

  private presetLabel(
    preset: AnalysisPreset,
    context: IAnalysisContext
  ): string {
    switch (preset) {
      case "review":
        return l10n.t("Review this change");
      case "purpose":
        return l10n.t("Explain the change's purpose");
      case "tests":
        return l10n.t("Suggest tests for this change");
      default:
        if (context.kind === "file") {
          return l10n.t("Analyze this file change");
        }
        if (context.kind === "range") {
          return l10n.t("Analyze this revision range");
        }
        if (context.kind === "ask") {
          return l10n.t("Question");
        }
        return l10n.t("Analyze this revision");
    }
  }

  private firstUserText(session: IActiveSession, question?: string): string {
    const context = session.context;
    if (context.kind === "ask") {
      return (question ?? context.meta.question ?? "").trim();
    }
    return this.presetLabel(session.preset, context);
  }

  private async runTurn(
    session: IActiveSession,
    question?: string
  ): Promise<void> {
    if (this.disposed || this.session !== session || session.busy) {
      return;
    }
    const isFirst = session.turns.length === 0;
    const userText = isFirst
      ? this.firstUserText(session, question)
      : (question ?? "").trim();
    if (!isFirst && !userText) {
      return;
    }

    const userTurn: MutableTurn = {
      role: "user",
      text: userText,
      status: "done"
    };
    const assistantTurn: MutableTurn = {
      role: "assistant",
      text: "",
      model: session.modelName,
      status: "streaming"
    };
    session.turns.push(userTurn, assistantTurn);
    const index = session.turns.length - 1;
    session.busy = true;
    session.notice = undefined;
    session.configError = false;
    const messages = this.buildMessages(session);
    const source = new CancellationTokenSource();
    session.cancel = source;
    this.postState();

    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastPost = 0;
    const postTurn = () => {
      if (this.disposed || this.session !== session) return;
      this.post({ command: "turn", index, turn: snapshot(assistantTurn) });
    };
    const flushTurn = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      postTurn();
    };

    try {
      const result = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: l10n.t("AI analysis"),
          cancellable: true
        },
        async (progress, token) => {
          const forward = token.onCancellationRequested(() => source.cancel());
          try {
            return await this.ai.generateChat(
              messages,
              progress,
              source.token,
              text => {
                assistantTurn.text = text;
                const now = Date.now();
                if (now - lastPost >= STREAM_FLUSH_MS) {
                  lastPost = now;
                  flushTurn();
                } else if (timer === undefined) {
                  timer = setTimeout(() => {
                    timer = undefined;
                    lastPost = Date.now();
                    postTurn();
                  }, STREAM_FLUSH_MS);
                }
              }
            );
          } finally {
            forward.dispose();
          }
        }
      );
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      assistantTurn.text = result || assistantTurn.text;
      if (!assistantTurn.text.trim()) {
        assistantTurn.text = getAnalysisStrings().emptyAnswer;
      }
      assistantTurn.status = "done";
      session.notice = undefined;
    } catch (error) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (source.token.isCancellationRequested || isCancellationError(error)) {
        if (!assistantTurn.text.trim()) {
          assistantTurn.text = "";
        }
        assistantTurn.status = "stopped";
        session.notice = getAnalysisStrings().cancelledNotice;
      } else if (isModelConfigError(error)) {
        assistantTurn.status = "error";
        assistantTurn.configError = true;
        assistantTurn.error = errorText(error);
        session.configError = true;
      } else {
        logAnalysisError(error);
        assistantTurn.status = "error";
        assistantTurn.error = errorText(error);
      }
    } finally {
      source.dispose();
      if (session.cancel === source) {
        session.cancel = undefined;
      }
      session.busy = false;
      if (!this.disposed) {
        this.postState();
      }
    }
  }

  private buildMessages(session: IActiveSession): IChatMessage[] {
    const messages: IChatMessage[] = [];
    let first = true;
    for (const turn of session.turns) {
      if (turn.role === "user") {
        if (first) {
          messages.push({
            role: "user",
            content: this.buildFirstPrompt(session, turn.text)
          });
          first = false;
        } else if (turn.text.trim()) {
          messages.push({ role: "user", content: turn.text });
        }
        continue;
      }
      if (turn.status === "streaming") continue;
      if (!turn.text.trim()) continue;
      messages.push({ role: "assistant", content: turn.text });
    }
    return messages;
  }

  private buildFirstPrompt(
    session: IActiveSession,
    firstUserText: string
  ): string {
    const context = session.context;
    const meta = context.meta;
    const instruction =
      context.kind === "ask"
        ? ASK_INSTRUCTION
        : PRESET_INSTRUCTIONS[session.preset];
    const lines: string[] = [];
    lines.push(instruction);
    lines.push("");
    lines.push(
      `Answer in the language matching the locale code: ${env.language}. Use Markdown.`
    );
    lines.push("");
    lines.push("Change context:");
    if (
      context.kind === "range" &&
      meta.from !== undefined &&
      meta.to !== undefined
    ) {
      lines.push(`- Revision range: r${meta.from}..r${meta.to}`);
    } else {
      lines.push(`- Revision: r${meta.revision}`);
    }
    if (meta.path) {
      lines.push(`- File: ${meta.path}`);
    }
    if (meta.author) {
      lines.push(`- Author: ${meta.author}`);
    }
    if (meta.date) {
      lines.push(`- Date: ${meta.date}`);
    }
    if (meta.message && meta.message.trim()) {
      lines.push(`- Commit message: ${meta.message.trim()}`);
    }
    if (context.kind === "ask") {
      const question = (meta.question || firstUserText || "").trim();
      lines.push(`- Question: ${question}`);
    }
    if (context.truncated) {
      lines.push(
        "- Note: the diff was long; only its beginning and end are included, with the cut marked as ... (truncated) ...."
      );
    }
    if (context.skippedBinary.length > 0) {
      lines.push(
        `- Note: binary files were skipped: ${context.skippedBinary.join(", ")}.`
      );
    }
    lines.push("");
    lines.push("Unified diff:");
    lines.push("```diff");
    lines.push(
      context.diff.trim()
        ? context.diff
        : "(no textual diff; binary-only change)"
    );
    lines.push("```");
    return lines.join("\n");
  }

  /** The conversation as Markdown, for Copy and Export. */
  public transcriptMarkdown(
    session: IActiveSession | undefined = this.session
  ): string {
    if (!session) {
      return "";
    }
    const context = session.context;
    const strings = getAnalysisStrings();
    const lines: string[] = [];
    lines.push(`# ${strings.title} — ${context.label}`);
    const meta = context.meta;
    if (meta.author) {
      lines.push(`- ${strings.author}: ${meta.author}`);
    }
    if (meta.date) {
      lines.push(`- ${strings.date}: ${meta.date}`);
    }
    if (meta.message && meta.message.trim()) {
      lines.push(`- ${strings.message}: ${meta.message.trim()}`);
    }
    lines.push("");
    for (const turn of session.turns) {
      if (turn.role === "user") {
        lines.push(`## ${strings.you}`);
        lines.push("");
        lines.push(turn.text);
        lines.push("");
      } else {
        lines.push(
          `## ${strings.assistant}${turn.model ? ` (${turn.model})` : ""}`
        );
        lines.push("");
        if (turn.text.trim()) {
          lines.push(turn.text);
        } else if (turn.status === "error" && turn.error) {
          lines.push(`> ${turn.error}`);
        } else if (turn.status === "stopped") {
          lines.push(`> ${strings.stopped}`);
        }
        if (turn.status === "error" && turn.text.trim() && turn.error) {
          lines.push("");
          lines.push(`> ${turn.error}`);
        }
        lines.push("");
      }
    }
    return lines.join("\n").trimEnd() + "\n";
  }

  private async copy(): Promise<void> {
    const markdown = this.transcriptMarkdown();
    if (!markdown) return;
    try {
      await env.clipboard.writeText(markdown);
      this.post({ command: "copyResult", ok: true });
    } catch {
      this.post({ command: "copyResult", ok: false });
    }
  }

  private async exportMarkdown(): Promise<void> {
    const markdown = this.transcriptMarkdown();
    if (!markdown) return;
    const strings = getAnalysisStrings();
    const folder = workspace.workspaceFolders?.[0]?.uri;
    // File name, not UI text: identical in every locale on purpose.
    const fileName = "ai-analysis.md";
    const defaultUri = folder
      ? Uri.joinPath(folder, fileName)
      : Uri.file(fileName);
    let target: Uri | undefined;
    try {
      target = await window.showSaveDialog({
        defaultUri,
        saveLabel: strings.exportDoc,
        filters: { [l10n.t("Markdown files")]: ["md"] }
      });
    } catch {
      target = undefined;
    }
    if (!target) {
      this.post({ command: "exportResult", ok: false, cancelled: true });
      return;
    }
    try {
      await workspace.fs.writeFile(target, Buffer.from(markdown, "utf8"));
      this.post({ command: "exportResult", ok: true, path: target.fsPath });
    } catch (error) {
      logAnalysisError(error);
      window.showErrorMessage(l10n.t("Export failed: {0}", errorText(error)));
      this.post({
        command: "exportResult",
        ok: false,
        error: errorText(error)
      });
    }
  }

  private async openSettings(): Promise<void> {
    try {
      await commands.executeCommand("svn.configureAIModels");
    } catch {
      // The settings command may not be registered in a bare test host.
    }
  }

  private async refreshModelName(): Promise<void> {
    if (this.disposed) return;
    const label = await this.ai.currentModelLabel();
    if (this.disposed) return;
    if (this.session) {
      if (this.session.modelName === label) return;
      this.session.modelName = label;
      this.postState();
    }
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== "object") return;
    const event = message as Record<string, unknown>;
    if (typeof event.command !== "string") return;
    switch (event.command) {
      case "ready":
        this.postState();
        return;
      case "ask":
        if (typeof event.question === "string") {
          await this.ask(event.question);
        }
        return;
      case "retry":
        await this.retry();
        return;
      case "stop":
        this.stop();
        return;
      case "copy":
        await this.copy();
        return;
      case "export":
        await this.exportMarkdown();
        return;
      case "openSettings":
        await this.openSettings();
        return;
      default:
        return;
    }
  }

  /** Test hook: invoke the page's message handler as if it sent `message`. */
  public async dispatchForTest(
    message: Record<string, unknown>
  ): Promise<void> {
    await this.handleMessage(message);
  }

  /** Test hook: the last session state built for the page. */
  public currentStateForTest(): IAnalysisSessionState | undefined {
    return this.session ? this.buildState(this.session) : undefined;
  }

  public get isBusy(): boolean {
    return Boolean(this.session?.busy || this.loading);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPending();
    this.cancelStream();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    if (AiAnalysisPanel.current === this) {
      AiAnalysisPanel.current = undefined;
    }
  }
}

function logAnalysisError(error: unknown): void {
  console.error("SVN: AI analysis failed", error);
}
