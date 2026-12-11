import { commands, l10n, window, workspace } from "vscode";
import { configuration } from "./configuration";

/**
 * Known configuration renames across extension versions.
 * Maps old key → new key. Values are migrated on first activation.
 */
const CONFIG_RENAMES: Record<string, string> = {
  // Example: "svn.oldKey": "svn.newKey"
  // Add entries here as configurations evolve.
};

/**
 * Migrate deprecated configuration keys to their current names.
 *
 * Runs once per workspace on activation. Shows a notification when migrations
 * are applied so the user knows their settings were updated.
 */
export async function migrateConfigurations(): Promise<void> {
  const migrated: string[] = [];

  for (const [oldKey, newKey] of Object.entries(CONFIG_RENAMES)) {
    const oldValue = configuration.get<unknown>(oldKey);
    if (oldValue === undefined) {
      continue;
    }

    const newValue = configuration.get<unknown>(newKey);
    if (newValue !== undefined) {
      // User already has the new key set; do not overwrite.
      continue;
    }

    await configuration.update(newKey, oldValue);
    migrated.push(`${oldKey} → ${newKey}`);
  }

  if (migrated.length > 0) {
    window.showInformationMessage(
      l10n.t("SVN settings migrated: {0}", migrated.join(", "))
    );
  }
}

/** Export all svn.* settings to a JSON file. */
export async function exportSettings(): Promise<void> {
  const config = workspace.getConfiguration("svn");
  const settings: Record<string, unknown> = {};

  // Collect all keys under the svn namespace
  for (const key of Object.keys(config)) {
    if (typeof (config as any)[key] !== "function") {
      settings[key] = config.get(key);
    }
  }

  const uri = await window.showSaveDialog({
    filters: { JSON: ["json"] },
    defaultUri: undefined
  });

  if (!uri) {
    return;
  }

  await workspace.fs.writeFile(
    uri,
    Buffer.from(JSON.stringify(settings, null, 2), "utf8")
  );

  window.showInformationMessage(
    l10n.t("SVN settings exported to {0}", uri.fsPath)
  );
}

/** Import svn.* settings from a JSON file. */
export async function importSettings(): Promise<void> {
  const uris = await window.showOpenDialog({
    filters: { JSON: ["json"] },
    canSelectMany: false
  });

  if (!uris || uris.length === 0) {
    return;
  }

  try {
    const content = await workspace.fs.readFile(uris[0]);
    const settings = JSON.parse(Buffer.from(content).toString("utf8"));

    for (const [key, value] of Object.entries(settings)) {
      await configuration.update(key, value);
    }

    window.showInformationMessage(
      l10n.t("SVN settings imported successfully.")
    );
  } catch (error) {
    window.showErrorMessage(
      l10n.t("Failed to import settings: {0}", String(error))
    );
  }
}

/** Register migration and import/export commands. */
export function registerConfigMigration(): void {
  commands.registerCommand("svn.exportSettings", exportSettings);
  commands.registerCommand("svn.importSettings", importSettings);

  // Run migration on activation (fire-and-forget)
  migrateConfigurations().catch(err =>
    console.warn("SVN: config migration failed", err)
  );
}
