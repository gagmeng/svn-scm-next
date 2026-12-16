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

export class AIProvider {
  /**
   * Generate a commit message using VS Code Language Model API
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
    const models = await this.selectModel();
    if (models.length === 0) {
      throw new Error(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }

    const model = models[0];
    progress.report({
      message: l10n.t("Generating commit message with {0}...", model.name)
    });

    const prompt = buildPrompt(diff, history);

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
   * General-purpose one-shot prompt: same model selection and response
   * cleanup as commit-message generation, for features like changelog
   * drafting and conflict explanation.
   */
  public async generateText(
    prompt: string,
    progress: Progress<{ message?: string }>,
    token: CancellationToken
  ): Promise<string> {
    if (!configuration.get<boolean>("ai.enabled", true)) {
      throw new Error(
        l10n.t("AI features are disabled in settings (svn.ai.enabled).")
      );
    }
    const models = await this.selectModel();
    if (models.length === 0) {
      throw new Error(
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
    outputChannel.info("[AI Commit] Start");

    const parallelStart = Date.now();
    const [diff, models, history] = await Promise.all([
      diffPromise,
      this.selectModel(),
      historyPromise
    ]);
    outputChannel.info(
      `[AI Commit] Diff + Model selection: ${Date.now() - parallelStart}ms (diff: ${diff.length} chars, model: ${models[0]?.name ?? "none"}, history: ${history.length})`
    );

    if (!diff || diff.trim().length === 0) {
      throw new NoStagedChangesError();
    }

    if (models.length === 0) {
      throw new Error(
        l10n.t(
          "No language model available. Please install GitHub Copilot or another LM extension."
        )
      );
    }

    const model = models[0];
    progress.report({
      message: l10n.t("Generating commit message with {0}...", model.name)
    });

    const prompt = buildPrompt(diff, history);

    const messages = [LanguageModelChatMessage.User(prompt)];

    const requestStart = Date.now();
    const response: LanguageModelChatResponse = await model.sendRequest(
      messages,
      {},
      token
    );
    outputChannel.info(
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
    outputChannel.info(
      `[AI Commit] Stream complete: ${Date.now() - streamStart}ms (${chunkCount} chunks, ${result.length} chars)`
    );
    outputChannel.info(`[AI Commit] Total: ${Date.now() - totalStart}ms`);

    return this.cleanResponse(result);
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
