"use strict";

import {
  CancellationToken,
  LanguageModelChat,
  LanguageModelChatMessage,
  LanguageModelChatResponse,
  Progress,
  lm,
  l10n,
  env,
  window
} from "vscode";
import { configuration } from "../helpers/configuration";
import {
  CustomModel,
  CustomModelInput,
  describeModelEndpoint,
  isSensitiveHeader,
  redactSecrets
} from "./customModels";
import { streamModelText } from "./customModelClient";
import { customModelStore } from "./customModelStore";

const outputChannel = window.createOutputChannel("SVN AI Commit", {
  log: true
});

const DEFAULT_PROMPT =
  "Generate a concise and clear commit message for the following SVN diff. " +
  "Use the conventional commit format if appropriate (e.g., feat:, fix:, refactor:, etc.). " +
  "Write the commit message in the language matching the locale code: {language}. " +
  "Output ONLY the plain text commit message. Do NOT use markdown formatting, code blocks, or any wrapping:{history}\n\n{diff}";

/**
 * Typed error for "nothing staged". Callers route on the class, not on an
 * English substring of a localized message — under a non-English locale the
 * substring never matches and the user got a generic "failed, retry" instead
 * of being told to stage files.
 */
export class NoStagedChangesError extends Error {
  readonly code = "no-staged-changes";
  constructor() {
    super(l10n.t("No staged changes to generate commit message from."));
  }
}

/**
 * The configured model cannot be used until the user fixes the AI settings —
 * either the selected custom model was deleted, or no language model is
 * available at all. Callers (the AI analysis panel) surface a button that
 * opens Configure AI Models instead of just printing the error.
 */
export class ModelUnavailableError extends Error {
  readonly code = "model-unavailable";
  constructor(message: string) {
    super(message);
  }
}

/** Whether `error` should lead the user to the AI model configuration. */
export function isModelConfigError(error: unknown): boolean {
  return (
    error instanceof ModelUnavailableError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "model-unavailable")
  );
}

/**
 * Build the prompt from the configured template. `{history}` is optional in
 * custom templates: when it is absent the style examples are appended so the
 * feature still works for templates written before it existed.
 */
function buildPrompt(diff: string, history: string[]): string {
  const promptTemplate =
    configuration.get<string>("ai.prompt") || DEFAULT_PROMPT;
  const language = env.language;

  let historySection = "";
  if (history.length > 0) {
    historySection =
      "\n\nRecent commit messages from this repository " +
      "(match their language and writing style):\n" +
      history.map(message => `- ${message}`).join("\n");
  }

  let prompt = promptTemplate
    .replace("{language}", language)
    .replace("{diff}", diff)
    .replace("{history}", historySection);

  if (!promptTemplate.includes("{history}") && historySection) {
    prompt += historySection;
  }

  return prompt;
}

/**
 * AI 输出通道统一脱敏：任何可能来自服务端的文本在写入日志前都清理 API Key
 * 与自定义头中的敏感值。
 */
function secretsOf(model: CustomModelInput): string[] {
  const secrets: string[] = [];
  if (model.apiKey && model.apiKey.trim().length >= 4) {
    secrets.push(model.apiKey.trim());
  }
  if (model.customHeadersEnabled) {
    for (const [name, value] of Object.entries(model.customHeaders)) {
      if (
        isSensitiveHeader(name) &&
        typeof value === "string" &&
        value.trim().length >= 4
      ) {
        secrets.push(value.trim());
      }
    }
  }
  return secrets;
}

function logLine(line: string, model?: CustomModelInput): void {
  outputChannel.info(model ? redactSecrets(line, secretsOf(model)) : line);
}

/**
 * 仅用于日志与进度条的模型描述：显示名称 + 模型 ID + 请求地址，
 * 不包含任何凭据。
 */
function describeForLog(model: CustomModelInput): string {
  const name = model.displayName || model.modelId;
  let endpoint = model.baseUrl;
  try {
    endpoint = describeModelEndpoint(model);
  } catch {
    // 保留原始地址作为日志描述。
  }
  return `${name} (${model.modelId}) → ${endpoint}`;
}

interface SelectedModel {
  /** 自定义模型通道（`ai.model` 为 `custom:<id>` 且配置存在）。 */
  custom?: CustomModel;
  /** 内置语言模型通道。 */
  builtin?: LanguageModelChat[];
}

/**
 * Build the commit-message prompt for an explicit change context: either a
 * unified diff, or a readable list of paths when every change was binary.
 * `{history}` and `{language}` behave exactly as in the diff prompt, so a
 * custom `svn.ai.prompt` template works for the commit dialog too.
 */
export function buildCommitMessagePrompt(
  diff: string,
  history: string[] = [],
  files: readonly string[] = []
): string {
  let base = diff;
  if (!diff.trim() && files.length > 0) {
    const listed = files.map(line => `- ${line}`).join("\n");
    base =
      "The following files changed, but their changes are binary or have no textual diff:\n" +
      listed +
      "\n";
  }
  return buildPrompt(base, history);
}

export class AIProvider {
  /**
   * Resolve the configured model before any network or diff work:
   * - `ai.model` 为 `custom:<id>` 时只走自定义模型通道（含失败转移链）；
   * - 否则走 VS Code Language Model API，自定义模型不影响内置选择逻辑。
   */
  private async resolveSelection(): Promise<SelectedModel> {
    if (customModelStore.selectedModelId()) {
      const selected = customModelStore.selectedModel();
      if (selected) {
        return { custom: selected };
      }
      // 指向已删除的自定义模型：不静默回退到其它服务，直接给出明确错误。
      throw new ModelUnavailableError(
        l10n.t(
          "The selected custom model no longer exists. Choose another model in Configure AI Models."
        )
      );
    }
    const models = await this.selectModel();
    return { builtin: models };
  }

  /**
   * Generate a commit message using the configured model (custom or built-in).
   */
  public async generateCommitMessage(
    diff: string,
    progress: Progress<{ message?: string }>,
    token: CancellationToken,
    history: string[] = []
  ): Promise<string> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      throw new Error(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
    }
    const selection = await this.resolveSelection();
    const prompt = buildPrompt(diff, history);

    if (selection.custom) {
      progress.report({
        message: l10n.t(
          "Generating commit message with {0}...",
          selection.custom.displayName
        )
      });
      return this.generateWithCustomModel(selection.custom, prompt, token);
    }

    const models = selection.builtin ?? [];
    if (models.length === 0) {
      throw new ModelUnavailableError(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }

    const model = models[0];
    progress.report({
      message: l10n.t("Generating commit message with {0}...", model.name)
    });

    const messages = [LanguageModelChatMessage.User(prompt)];

    const response: LanguageModelChatResponse = await model.sendRequest(
      messages,
      {},
      token
    );

    let result = "";
    for await (const chunk of response.text) {
      result += chunk;
    }

    return this.cleanResponse(result);
  }

  /**
   * 当前生效的模型显示名，仅供面板标题与日志表状态展示：
   * 自定义模型取 displayName；内置通道取 `ai.model` 匹配到的模型名或首个模型名；
   * 都没有时返回 undefined（由界面回退为“自动选择”）。
   */
  public async currentModelLabel(): Promise<string | undefined> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      return undefined;
    }
    try {
      const selection = await this.resolveSelection();
      if (selection.custom) {
        return selection.custom.displayName || selection.custom.modelId;
      }
      const model = selection.builtin?.[0];
      return model
        ? model.name || `${model.vendor}/${model.family}`
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * General-purpose one-shot prompt: same model selection and response
   * cleanup as commit-message generation, for features like changelog
   * drafting and conflict explanation. When `onChunk` is given, partial
   * cleaned text is reported as it streams in.
   */
  public async generateText(
    prompt: string,
    progress: Progress<{ message?: string }>,
    token: CancellationToken,
    onChunk?: (text: string) => void
  ): Promise<string> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      throw new Error(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
    }
    const selection = await this.resolveSelection();

    if (selection.custom) {
      progress.report({
        message: l10n.t("Asking {0}...", selection.custom.displayName)
      });
      return this.generateCustomWithFallback(
        selection.custom,
        prompt,
        token,
        onChunk
      );
    }

    const models = selection.builtin ?? [];
    if (models.length === 0) {
      throw new ModelUnavailableError(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }
    const model = models[0];
    progress.report({ message: l10n.t("Asking {0}...", model.name) });

    const messages = [LanguageModelChatMessage.User(prompt)];
    const response: LanguageModelChatResponse = await model.sendRequest(
      messages,
      {},
      token
    );
    let result = "";
    for await (const chunk of response.text) {
      result += chunk;
      if (onChunk) {
        onChunk(this.cleanResponse(result));
      }
    }
    return this.cleanResponse(result);
  }

  /**
   * Multi-turn chat variant of `generateText` for the analysis panel.
   *
   * Both channels keep real user/assistant roles: the custom-model path posts
   * the transcript as role-tagged `{ role, content }` messages through
   * `streamModelText` (Chat Completions, Responses and Anthropic Messages each
   * accept string content), and the built-in channel passes
   * `LanguageModelChatMessage.User` / `.Assistant`. Both stream partial
   * cleaned text through `onChunk`.
   */
  public async generateChat(
    messages: readonly { role: "user" | "assistant"; content: string }[],
    progress: Progress<{ message?: string }>,
    token: CancellationToken,
    onChunk?: (text: string) => void
  ): Promise<string> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      throw new Error(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
    }
    const selection = await this.resolveSelection();

    if (selection.custom) {
      progress.report({
        message: l10n.t("Asking {0}...", selection.custom.displayName)
      });
      return this.generateCustomWithFallback(
        selection.custom,
        messages,
        token,
        onChunk
      );
    }

    const models = selection.builtin ?? [];
    if (models.length === 0) {
      throw new ModelUnavailableError(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }
    const model = models[0];
    progress.report({ message: l10n.t("Asking {0}...", model.name) });

    const chatMessages = messages.map(message =>
      message.role === "user"
        ? LanguageModelChatMessage.User(message.content)
        : LanguageModelChatMessage.Assistant(message.content)
    );
    const response: LanguageModelChatResponse = await model.sendRequest(
      chatMessages,
      {},
      token
    );
    let result = "";
    for await (const chunk of response.text) {
      result += chunk;
      if (onChunk) {
        onChunk(this.cleanResponse(result));
      }
    }
    return this.cleanResponse(result);
  }

  /**
   * Select model and collect diff in parallel, then stream response to inputBox
   */
  public async prepareAndGenerate(
    diffPromise: Promise<string>,
    progress: Progress<{ message?: string }>,
    token: CancellationToken,
    onChunk?: (text: string) => void,
    historyPromise: Promise<string[]> = Promise.resolve([])
  ): Promise<string> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      throw new Error(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
    }
    const totalStart = Date.now();
    logLine("[AI Commit] Start");

    const parallelStart = Date.now();
    const [diff, selection, history] = await Promise.all([
      diffPromise,
      this.resolveSelection(),
      historyPromise
    ]);

    if (selection.custom) {
      logLine(
        `[AI Commit] Diff + Model selection: ${Date.now() - parallelStart}ms (diff: ${diff.length} chars, model: ${describeForLog(selection.custom)}, history: ${history.length})`,
        selection.custom
      );
    } else {
      const models = selection.builtin ?? [];
      logLine(
        `[AI Commit] Diff + Model selection: ${Date.now() - parallelStart}ms (diff: ${diff.length} chars, model: ${models[0]?.name ?? "none"}, history: ${history.length})`
      );
    }

    if (!diff || diff.trim().length === 0) {
      throw new NoStagedChangesError();
    }

    const prompt = buildPrompt(diff, history);

    if (selection.custom) {
      progress.report({
        message: l10n.t(
          "Generating commit message with {0}...",
          selection.custom.displayName
        )
      });
      const result = await this.generateCustomWithFallback(
        selection.custom,
        prompt,
        token,
        onChunk
      );
      logLine(`[AI Commit] Total: ${Date.now() - totalStart}ms`);
      return result;
    }

    const models = selection.builtin ?? [];
    if (models.length === 0) {
      throw new ModelUnavailableError(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }

    const model = models[0];
    progress.report({
      message: l10n.t("Generating commit message with {0}...", model.name)
    });

    const messages = [LanguageModelChatMessage.User(prompt)];

    const requestStart = Date.now();
    const response: LanguageModelChatResponse = await model.sendRequest(
      messages,
      {},
      token
    );
    logLine(
      `[AI Commit] sendRequest connected: ${Date.now() - requestStart}ms`
    );

    let result = "";
    let chunkCount = 0;
    const streamStart = Date.now();
    for await (const chunk of response.text) {
      result += chunk;
      chunkCount++;
      if (onChunk) {
        onChunk(this.cleanResponse(result));
      }
    }
    logLine(
      `[AI Commit] Stream complete: ${Date.now() - streamStart}ms (${chunkCount} chunks, ${result.length} chars)`
    );
    logLine(`[AI Commit] Total: ${Date.now() - totalStart}ms`);

    return this.cleanResponse(result);
  }

  /**
   * 非流式自定义模型请求：changelog、冲突解释等一次性提示词场景。
   */
  private async generateWithCustomModel(
    model: CustomModel,
    prompt: string,
    token: CancellationToken
  ): Promise<string> {
    return this.generateCustomWithFallback(model, prompt, token);
  }

  /**
   * 自定义模型流式生成：按失败转移链依次尝试，直到某个模型产出文本。
   * 一旦已经向调用方输出过内容，后续流错误直接上报，避免把已展示的文本
   * 替换成另一个模型的回答。
   */
  private async generateCustomWithFallback(
    primary: CustomModel,
    prompt: string | readonly { role: "user" | "assistant"; content: string }[],
    token: CancellationToken,
    onChunk?: (text: string) => void
  ): Promise<string> {
    const chain = customModelStore.resolveAttemptChain(primary);
    const errors: string[] = [];
    for (let index = 0; index < chain.length; index++) {
      if (token.isCancellationRequested) {
        throw new Error(l10n.t("Operation cancelled."));
      }
      const model = chain[index];
      const controller = new AbortController();
      const cancelListener = token.onCancellationRequested(() =>
        controller.abort()
      );
      let producedText = false;
      const started = Date.now();
      try {
        const result = await streamModelText(model, prompt, {
          signal: controller.signal,
          onChunk: (delta, accumulated) => {
            if (!producedText) {
              producedText = delta.length > 0;
            }
            if (onChunk) {
              onChunk(this.cleanResponse(accumulated));
            }
          }
        });
        logLine(
          `[AI Commit] Custom model stream complete: ${Date.now() - started}ms (${result.text.length} chars, ${describeForLog(model)})`,
          model
        );
        return this.cleanResponse(result.text);
      } catch (error) {
        if (token.isCancellationRequested) {
          throw new Error(l10n.t("Operation cancelled."));
        }
        logLine(
          `[AI Commit] Custom model attempt failed: ${describeForLog(model)}: ${error instanceof Error ? error.message : String(error)}`,
          model
        );
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${model.displayName}: ${message}`);
        if (producedText) {
          // 已经输出过部分内容，交给上层报错并保留现有草稿保护逻辑。
          throw error;
        }
        const next = chain[index + 1];
        if (next) {
          logLine(`[AI Commit] Falling back to ${describeForLog(next)}`, next);
        }
      } finally {
        cancelListener.dispose();
      }
    }
    throw new Error(
      errors.length > 0
        ? errors.join("; ")
        : l10n.t("No custom model is configured for fallback.")
    );
  }

  /**
   * Clean AI response: remove markdown code blocks and extra formatting
   */
  private cleanResponse(text: string): string {
    let cleaned = text.trim();
    // Remove markdown code block wrapping (```text ... ``` or ``` ... ```)
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```$/, "");
    return cleaned.trim();
  }

  /**
   * Select language model based on user configuration
   */
  private async selectModel(): Promise<LanguageModelChat[]> {
    const modelConfig = configuration.get<string>("ai.model");
    const allModels = await lm.selectChatModels();

    if (modelConfig) {
      // Accept both shapes: the exact `model.id` that "Select AI Model"
      // stores, and the documented `vendor/family` form (e.g.
      // `copilot/gpt-4o`). A hand-configured vendor/family silently matching
      // nothing was a documented-but-broken path.
      const matched = allModels.filter(
        m => m.id === modelConfig || `${m.vendor}/${m.family}` === modelConfig
      );
      if (matched.length > 0) {
        return matched;
      }
    }

    return allModels;
  }
}
