"use strict";

import { ConfigurationTarget, window, l10n, lm, QuickPickItem } from "vscode";
import { Command } from "./command";
import { configuration } from "../helpers/configuration";
import {
  customModelStore,
  customModelSelectionId
} from "../ai/customModelStore";

interface ModelQuickPickItem extends QuickPickItem {
  modelId: string;
}

export class SelectAIModel extends Command {
  constructor() {
    super("svn.selectAIModel");
  }

  public async execute() {
    const models = await lm.selectChatModels();
    const customModels = customModelStore.list();

    if (models.length === 0 && customModels.length === 0) {
      window.showWarningMessage(
        l10n.t(
          "No language models available. Please install GitHub Copilot, another LM extension, or configure a custom model."
        )
      );
      return;
    }

    const currentModel = configuration.get<string>("ai.model");

    const items: ModelQuickPickItem[] = [
      {
        label: l10n.t("Auto Select"),
        description: l10n.t("Use first available model"),
        modelId: "",
        picked: !currentModel
      },
      ...models.map(model => ({
        label: model.name,
        description: `${model.vendor}/${model.family}`,
        detail: model.id,
        modelId: model.id,
        picked: currentModel === model.id
      })),
      ...customModels.map(model => {
        const selectionId = customModelSelectionId(model.id);
        return {
          label: model.displayName,
          description: l10n.t("Custom model"),
          detail: `${model.modelId} · ${model.baseUrl}`,
          modelId: selectionId,
          picked: currentModel === selectionId
        };
      })
    ];

    const selected = await window.showQuickPick<ModelQuickPickItem>(items, {
      placeHolder: l10n.t(
        "Select a language model for AI commit message generation"
      )
    });

    if (!selected) {
      return;
    }

    const value = selected.modelId || undefined;
    const target =
      configuration.inspect("ai.model")?.workspaceValue !== undefined
        ? ConfigurationTarget.Workspace
        : ConfigurationTarget.Global;

    await configuration.update("ai.model", value ?? null, target);
  }
}
