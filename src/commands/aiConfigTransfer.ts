"use strict";

import * as path from "path";
import { homedir } from "os";
import { l10n, Uri, window, workspace } from "vscode";
import {
  CustomModel,
  parseStoredCustomModels,
  resolveRequestUrl
} from "../ai/customModels";
import {
  customModelIdFromSelection,
  customModelSelectionId,
  customModelStore,
  importSettingsSnapshot,
  ImportSettingsSnapshot,
  ImportWriteError
} from "../ai/customModelStore";
import {
  AI_CONFIG_FILE_NAME,
  AI_CONFIG_MAX_BYTES,
  ImportPlan,
  ParsedAiConfig,
  parseAiConfigFile,
  planCustomModelImport,
  previewLabel,
  sameService,
  serializeAiConfigExport
} from "../ai/customModelTransfer";

/** 备份取用户层，避免误备份当前工作区的覆盖值。 */
export async function exportAiConfiguration(
  includeApiKeys: boolean,
  backup = false
): Promise<Record<string, unknown>> {
  const command = "exportResult";
  const snapshot = importSettingsSnapshot();
  const models = backup
    ? parseStoredCustomModels(snapshot.globalModels)
    : customModelStore.list();
  const selection = backup
    ? customModelIdFromSelection(snapshot.globalSelection)
    : customModelStore.selectedModelId();
  if (!models.length)
    return { command, ok: false, error: l10n.t("No custom models to export.") };
  let text: string;
  try {
    text = serializeAiConfigExport(models, selection, { includeApiKeys });
  } catch (error) {
    return {
      command,
      ok: false,
      error:
        error instanceof Error && error.constructor === Error
          ? error.message
          : l10n.t("Could not export the AI configuration.")
    };
  }
  try {
    const fileName = backup ? "svn-ai-models-backup.json" : AI_CONFIG_FILE_NAME;
    const target = await window.showSaveDialog({
      defaultUri: Uri.file(path.join(homedir(), fileName)),
      saveLabel: l10n.t("Export AI Configuration"),
      title: l10n.t("Export AI Configuration"),
      filters: { [l10n.t("AI configuration files")]: ["json"] }
    });
    if (!target) return { command, ok: false, cancelled: true };
    await workspace.fs.writeFile(target, Buffer.from(text, "utf8"));
    return {
      command,
      ok: true,
      path: target.fsPath,
      count: models.length,
      includesApiKeys: includeApiKeys && models.some(m => !!m.apiKey)
    };
  } catch {
    return {
      command,
      ok: false,
      error: l10n.t("Could not export the AI configuration.")
    };
  }
}

// 默认模型的预览与写入共用同一套规则。工作区自带独立模型列表时不触碰它的选择。
function importPlan(
  existing: CustomModel[],
  parsed: ParsedAiConfig,
  before: ImportSettingsSnapshot,
  replace: boolean,
  useFileSelection: boolean
) {
  const fileId = useFileSelection ? parsed.selectedModelId : undefined;
  const plan = planCustomModelImport(
    existing,
    { models: parsed.models, selectedModelId: fileId },
    {
      replace,
      currentSelectionId: customModelIdFromSelection(before.globalSelection),
      autoSelectFirst:
        !before.globalSelection &&
        !(parsed.selectedModelId && !useFileSelection)
    }
  );
  const nextGlobal =
    plan.selectionAction === "keep"
      ? before.globalSelection
      : plan.nextSelectionId
        ? customModelSelectionId(plan.nextSelectionId)
        : null;
  let nextWorkspace = before.workspaceSelection;
  if (nextWorkspace !== undefined && before.workspaceModels === undefined) {
    const oldId = customModelIdFromSelection(nextWorkspace);
    if (fileId && plan.nextSelectionId === fileId) nextWorkspace = nextGlobal;
    else if (oldId && !plan.models.some(m => m.id === oldId))
      nextWorkspace = nextGlobal ?? null;
  }
  return { plan, nextGlobal, nextWorkspace };
}

function previewAddress(model: CustomModel): string {
  const url = new URL(resolveRequestUrl(model));
  // 只展示来源与路径，去除用户信息、查询串和重复出现在路径中的认证值。
  const route = previewLabel(decodePath(url.pathname), model);
  return url.origin + (route || "/…");
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function previewName(model: CustomModel): string {
  return (
    previewLabel(model.displayName, model) ||
    previewLabel(model.modelId, model) ||
    l10n.t("Model")
  );
}

function previewSelection(
  value: string | null | undefined,
  models: CustomModel[]
) {
  const id = customModelIdFromSelection(value);
  if (!id) return value ? l10n.t("Built-in model") : l10n.t("Auto select");
  const model = models.find(m => m.id === id);
  return model
    ? `${previewName(model)} · ${new URL(model.baseUrl).origin}`
    : l10n.t("Model not found.");
}

export function buildImportPreview(
  parsed: ParsedAiConfig,
  before: ImportSettingsSnapshot
) {
  const existing = parseStoredCustomModels(before.globalModels);
  const previous = new Map(existing.map(m => [m.id, m]));
  const merge = importPlan(existing, parsed, before, false, false);
  const replace = importPlan(existing, parsed, before, true, false);
  const incoming = new Set(replace.plan.models.map(m => m.id));
  const fileDefault =
    parsed.selectedModelId && incoming.has(parsed.selectedModelId)
      ? parsed.selectedModelId
      : undefined;
  const rows = replace.plan.models.map((model, index) => {
    const old = previous.get(model.id);
    const addressChanged =
      !!old && resolveRequestUrl(old) !== resolveRequestUrl(model);
    const key = parsed.models[index].input.apiKey
      ? "provided"
      : model.apiKey
        ? "kept"
        : old?.apiKey && !sameService(old, model)
          ? "cleared"
          : "missing";
    return {
      name: previewName(model),
      address: previewAddress(model),
      oldAddress: addressChanged && old ? previewAddress(old) : undefined,
      action: old ? "update" : "add",
      key
    };
  });
  const removed = existing
    .filter(m => !incoming.has(m.id))
    .map(model => ({
      name: previewName(model),
      address: previewAddress(model),
      action: "remove",
      key: "removed"
    }));
  const choices = (result: ReturnType<typeof importPlan>) => ({
    global: previewSelection(result.nextGlobal, result.plan.models),
    workspace:
      result.nextWorkspace !== undefined && before.workspaceModels === undefined
        ? previewSelection(result.nextWorkspace, result.plan.models)
        : undefined
  });
  return {
    rows,
    removed,
    added: merge.plan.added,
    updated: merge.plan.updated,
    existing: existing.length,
    workspaceOverride: before.workspaceModels !== undefined,
    current: previewSelection(before.globalSelection, existing),
    fileDefault: fileDefault
      ? previewSelection(
          customModelSelectionId(fileDefault),
          replace.plan.models
        )
      : undefined,
    merge: choices(merge),
    replace: choices(replace),
    selected: fileDefault
      ? choices(importPlan(existing, parsed, before, true, true))
      : undefined
  };
}

export async function pickAiConfigurationImport(
  fileSystem: Pick<typeof workspace.fs, "stat" | "readFile"> = workspace.fs
): Promise<{
  reply: Record<string, unknown>;
  parsed?: ParsedAiConfig;
  snapshot?: ImportSettingsSnapshot;
}> {
  const command = "importPreview";
  const failure = (error: string) => ({ reply: { command, ok: false, error } });
  let uri: Uri;
  let bytes: Uint8Array;
  try {
    const uris = await window.showOpenDialog({
      canSelectMany: false,
      openLabel: l10n.t("Import AI Configuration"),
      title: l10n.t("Import AI Configuration"),
      filters: {
        [l10n.t("AI configuration files")]: ["json"],
        [l10n.t("All files")]: ["*"]
      }
    });
    if (!uris?.length)
      return { reply: { command, ok: false, cancelled: true } };
    uri = uris[0];
    if ((await fileSystem.stat(uri)).size > AI_CONFIG_MAX_BYTES)
      return failure(l10n.t("The selected file is too large to import."));
    bytes = await fileSystem.readFile(uri);
    if (bytes.byteLength > AI_CONFIG_MAX_BYTES)
      return failure(l10n.t("The selected file is too large to import."));
  } catch {
    return failure(l10n.t("Could not read the AI configuration file."));
  }
  try {
    const parsed = parseAiConfigFile(Buffer.from(bytes).toString("utf8"));
    const snapshot = importSettingsSnapshot();
    const preview = buildImportPreview(parsed, snapshot);
    return {
      parsed,
      snapshot,
      reply: {
        command,
        ok: true,
        fileName: path.basename(uri.fsPath),
        total: parsed.total,
        valid: parsed.models.length,
        invalid: parsed.invalid.slice(0, 50),
        skipped: parsed.invalid.length,
        includesApiKeys: parsed.includesApiKeys,
        preview
      }
    };
  } catch (error) {
    return failure(
      error instanceof Error && error.constructor === Error
        ? error.message
        : l10n.t("Could not import the AI configuration.")
    );
  }
}

export async function applyAiConfigurationImport(
  parsed: ParsedAiConfig | undefined,
  replace: boolean,
  before = importSettingsSnapshot(),
  useFileSelection = true
): Promise<{
  reply: Record<string, unknown>;
  applied: boolean;
  plan?: ImportPlan;
}> {
  const command = "importResult";
  const failure = (error: string) => ({
    applied: false,
    reply: { command, ok: false, error }
  });
  if (!parsed)
    return failure(
      l10n.t(
        "No AI configuration file is ready to import. Choose a file and try again."
      )
    );
  if (!parsed.models.length)
    return failure(l10n.t("The selected file contains no custom models."));
  try {
    const { plan, nextWorkspace } = importPlan(
      parseStoredCustomModels(before.globalModels),
      parsed,
      before,
      replace,
      useFileSelection
    );
    await customModelStore.importModels(
      plan.models,
      plan.selectionAction,
      plan.nextSelectionId,
      before,
      nextWorkspace
    );
    return {
      applied: true,
      plan,
      reply: {
        command,
        ok: true,
        added: plan.added,
        updated: plan.updated,
        removed: plan.removed,
        skipped: parsed.invalid.length,
        total: plan.added + plan.updated,
        replace
      }
    };
  } catch (error) {
    return failure(
      error instanceof ImportWriteError
        ? error.message
        : l10n.t("Could not import the AI configuration.")
    );
  }
}
