"use strict";

import { isDeepStrictEqual } from "util";
import { ConfigurationTarget, Event, EventEmitter, l10n } from "vscode";
import { configuration } from "../helpers/configuration";
import {
  CUSTOM_MODEL_CONFIG_SECTION,
  CustomModel,
  CustomModelInput,
  generateModelId,
  parseStoredCustomModels,
  resolveFallbackChain,
  toStoredCustomModel,
  validateCustomModelInput
} from "./customModels";

/** 选中的自定义模型在 `svn.ai.model` 中的标识前缀。 */
export const CUSTOM_MODEL_SELECTION_PREFIX = "custom:";

export function customModelSelectionId(id: string): string {
  return `${CUSTOM_MODEL_SELECTION_PREFIX}${id}`;
}

export function isCustomModelSelection(
  value: string | null | undefined
): boolean {
  return (
    typeof value === "string" && value.startsWith(CUSTOM_MODEL_SELECTION_PREFIX)
  );
}

export function customModelIdFromSelection(
  value: string | null | undefined
): string | undefined {
  if (!isCustomModelSelection(value)) return undefined;
  const id = value!.slice(CUSTOM_MODEL_SELECTION_PREFIX.length).trim();
  return id || undefined;
}

/** 纯函数：按 id 更新或追加，供单测与存储共用。 */
export function upsertCustomModel(
  models: CustomModel[],
  input: CustomModelInput,
  id: string | undefined,
  now = Date.now()
): { models: CustomModel[]; model: CustomModel; created: boolean } {
  const existing = id ? models.find(model => model.id === id) : undefined;
  if (existing) {
    const updated: CustomModel = {
      ...input,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: now
    };
    return {
      models: models.map(model => (model.id === existing.id ? updated : model)),
      model: updated,
      created: false
    };
  }
  const newId = id ?? generateModelId(models.map(model => model.id));
  if (models.some(model => model.id === newId)) {
    throw new Error(l10n.t("A model with this ID already exists."));
  }
  const created: CustomModel = {
    ...input,
    id: newId,
    createdAt: now,
    updatedAt: now
  };
  return { models: [...models, created], model: created, created: true };
}

/** 归一化批量添加的模型 ID：去空、去重并保持原顺序。 */
export function normalizeBatchModelIds(modelIds: unknown): string[] {
  const ids: string[] = [];
  if (!Array.isArray(modelIds)) return ids;
  const seen = new Set<string>();
  for (const item of modelIds) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * 纯函数：用同一份表单配置为每个模型 ID 各创建一条记录。
 * 每条记录的显示名称取模型 ID，失败转移引用清空。
 */
export function createCustomModelsBatch(
  models: CustomModel[],
  baseInput: CustomModelInput,
  ids: string[],
  now = Date.now()
): { models: CustomModel[]; created: CustomModel[] } {
  let next = models;
  const created: CustomModel[] = [];
  for (const modelId of ids) {
    const input = validateCustomModelInput({
      ...baseInput,
      modelId,
      displayName: modelId,
      fallbackModelId: null
    });
    const result = upsertCustomModel(next, input, undefined, now);
    next = result.models;
    created.push(result.model);
  }
  return { models: next, created };
}

/** 删除模型，同时解除其它模型对它的失败转移引用。 */
export function removeCustomModel(
  models: CustomModel[],
  id: string
): CustomModel[] {
  return models
    .filter(model => model.id !== id)
    .map(model =>
      model.fallbackModelId === id ? { ...model, fallbackModelId: null } : model
    );
}

/** 生成不重名的副本名称：`名称 副本`、`名称 副本 2`… */
export function uniqueCopyName(
  name: string,
  existingNames: Iterable<string>
): string {
  const used = new Set(existingNames);
  const base = `${name} 副本`;
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base} ${Date.now()}`;
}

/** 复制一个模型草稿（新 id、新名称、清空失败转移）。 */
export function duplicateCustomModel(
  models: CustomModel[],
  id: string,
  now = Date.now()
): CustomModel | undefined {
  const source = models.find(model => model.id === id);
  if (!source) return undefined;
  const copy: CustomModel = {
    ...source,
    displayName: uniqueCopyName(
      source.displayName,
      models.map(model => model.displayName)
    ),
    fallbackModelId:
      source.fallbackModelId && source.fallbackModelId !== id
        ? source.fallbackModelId
        : null,
    id: generateModelId(models.map(model => model.id)),
    createdAt: now,
    updatedAt: now
  };
  return copy;
}

/** 保存原始值以支持精确回滚，不能把工作区生效值写回用户设置。 */
export function importSettingsSnapshot() {
  const models = configuration.inspect(CUSTOM_MODEL_CONFIG_SECTION);
  const selection = configuration.inspect("ai.model");
  return {
    globalModels: models?.globalValue,
    workspaceModels: models?.workspaceValue,
    globalSelection: selection?.globalValue as string | null | undefined,
    workspaceSelection: selection?.workspaceValue as string | null | undefined
  };
}
export type ImportSettingsSnapshot = ReturnType<typeof importSettingsSnapshot>;

export class ImportWriteError extends Error {}

/**
 * 自定义模型的配置读写与事件封装。
 *
 * 所有写操作都经过 `validateCustomModelInput`，并且不会在日志或错误消息中
 * 暴露明文 API Key。
 */
export class CustomModelStore {
  private readonly _onDidChange = new EventEmitter<void>();

  public readonly onDidChange: Event<void> = this._onDidChange.event;

  private readonly changeListener: { dispose(): void };

  constructor() {
    this.changeListener = configuration.onDidChange(() => {
      this._onDidChange.fire();
    });
  }

  public dispose(): void {
    this.changeListener.dispose();
    this._onDidChange.dispose();
  }

  public list(): CustomModel[] {
    const stored = configuration.get<unknown>(CUSTOM_MODEL_CONFIG_SECTION, []);
    return parseStoredCustomModels(stored);
  }

  public get(id: string): CustomModel | undefined {
    return this.list().find(model => model.id === id);
  }

  public selectedModelId(): string | undefined {
    return customModelIdFromSelection(configuration.get<string>("ai.model"));
  }

  /** 当前选择的自定义模型（若用户在设置中选择了 custom:<id>）。 */
  public selectedModel(): CustomModel | undefined {
    const id = this.selectedModelId();
    if (!id) return undefined;
    return this.get(id);
  }

  /** 按失败转移链排好的尝试顺序：首选模型后接最多 4 跳转移目标。 */
  public resolveAttemptChain(model: CustomModel): CustomModel[] {
    return [model, ...resolveFallbackChain(this.list(), model.id, 4)];
  }

  /**
   * 写入 `ai.model` 时优先沿用已有的工作区覆盖值，否则写入用户（Global）设置，
   * 避免把选择状态写进仓库的 `.vscode/settings.json`。
   */
  private selectionTarget(): ConfigurationTarget {
    return configuration.inspect("ai.model")?.workspaceValue !== undefined
      ? ConfigurationTarget.Workspace
      : ConfigurationTarget.Global;
  }

  private updateSelection(value: string | null): Thenable<void> {
    return configuration.update("ai.model", value, this.selectionTarget());
  }

  /**
   * 自定义模型配置包含 API Key，只能写入用户（Global）设置。
   * 不传 target 时 VS Code 默认写入当前工作区的 `.vscode/settings.json`，
   * 会把明文密钥写进可能被提交的仓库文件。
   */
  private updateSetting(section: string, value: unknown): Thenable<void> {
    return configuration.update(section, value, ConfigurationTarget.Global);
  }

  private async write(models: CustomModel[]): Promise<void> {
    await this.updateSetting(
      CUSTOM_MODEL_CONFIG_SECTION,
      models.map(toStoredCustomModel)
    );
  }

  /** 新增或更新模型；`id` 存在则更新，否则新建。 */
  public async save(
    rawInput: unknown,
    id?: string
  ): Promise<{ model: CustomModel; created: boolean }> {
    const input = validateCustomModelInput(rawInput);
    const models = this.list();
    const result = upsertCustomModel(models, input, id);
    await this.write(result.models);
    // 第一个自定义模型在“未选择模型”时自动成为当前模型，减少一步操作。
    const current = configuration.get<string | null>("ai.model");
    if (result.created && (!current || current === "")) {
      await this.updateSelection(customModelSelectionId(result.model.id));
    }
    return { model: result.model, created: result.created };
  }

  /**
   * 用共享的表单配置一次创建多个模型：每个模型 ID 生成一条独立记录，
   * 显示名称取各自的模型 ID，只写入设置一次。重复的模型 ID 会被去重。
   */
  public async saveMany(
    rawInput: unknown,
    modelIds: unknown
  ): Promise<{ models: CustomModel[]; created: number }> {
    const ids = normalizeBatchModelIds(modelIds);
    if (ids.length === 0) {
      throw new Error(l10n.t("Select at least one model."));
    }
    // 批量添加时模型名称与显示名称来自每个勾选项，表单里可以留空；
    // 用一个占位名称校验其余共享字段，再逐项覆盖模型 ID 与显示名称。
    const base = validateCustomModelInput({
      ...(rawInput && typeof rawInput === "object"
        ? (rawInput as Record<string, unknown>)
        : {}),
      modelId: "__batch__",
      displayName: "__batch__",
      fallbackModelId: null
    });
    const result = createCustomModelsBatch(this.list(), base, ids);
    await this.write(result.models);
    const current = configuration.get<string | null>("ai.model");
    if (result.created.length > 0 && (!current || current === "")) {
      await this.updateSelection(customModelSelectionId(result.created[0].id));
    }
    return { models: result.created, created: result.created.length };
  }

  public async remove(id: string): Promise<void> {
    const models = this.list();
    if (!models.some(model => model.id === id)) {
      return;
    }
    await this.write(removeCustomModel(models, id));
    if (this.selectedModelId() === id) {
      const remaining = removeCustomModel(models, id);
      const next = remaining[0];
      await this.updateSelection(next ? customModelSelectionId(next.id) : null);
    }
  }

  public async duplicate(id: string): Promise<CustomModel | undefined> {
    const models = this.list();
    const copy = duplicateCustomModel(models, id);
    if (!copy) return undefined;
    await this.write([...models, copy]);
    return copy;
  }

  public async setDefault(id: string): Promise<void> {
    await this.updateSelection(customModelSelectionId(id));
  }

  public async clearDefault(): Promise<void> {
    await this.updateSelection(null);
  }

  /** 不同作用域的写入独立执行，失败时按相反顺序撤销本次操作。 */
  public async importModels(
    models: CustomModel[],
    selectionAction: "keep" | "set" | "clear",
    nextSelectionId: string | null,
    before = importSettingsSnapshot(),
    workspaceSelection = before.workspaceSelection
  ): Promise<void> {
    if (!isDeepStrictEqual(before, importSettingsSnapshot())) {
      throw new ImportWriteError(
        l10n.t("AI settings changed after the preview. Choose the file again.")
      );
    }
    const undo: Array<() => Thenable<void>> = [];
    const update = async (
      section: string,
      target: ConfigurationTarget,
      value: unknown,
      original: unknown
    ) => {
      if (isDeepStrictEqual(value, original)) return;
      await configuration.update(section, value, target);
      undo.push(() => configuration.update(section, original, target));
    };
    try {
      await update(
        CUSTOM_MODEL_CONFIG_SECTION,
        ConfigurationTarget.Global,
        models.map(toStoredCustomModel),
        before.globalModels
      );
      if (selectionAction !== "keep") {
        await update(
          "ai.model",
          ConfigurationTarget.Global,
          selectionAction === "set" && nextSelectionId
            ? customModelSelectionId(nextSelectionId)
            : null,
          before.globalSelection
        );
      }
      await update(
        "ai.model",
        ConfigurationTarget.Workspace,
        workspaceSelection,
        before.workspaceSelection
      );
    } catch {
      let incomplete = false;
      for (const restore of undo.reverse()) {
        try {
          await restore();
        } catch {
          incomplete = true;
        }
      }
      throw new ImportWriteError(
        incomplete
          ? l10n.t(
              "Some changes could not be rolled back. Check your AI settings before importing again."
            )
          : l10n.t(
              "Could not save the import. Your original settings were preserved."
            )
      );
    }
  }
}

export const customModelStore = new CustomModelStore();
