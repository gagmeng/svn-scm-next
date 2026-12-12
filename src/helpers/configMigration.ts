import {
  commands,
  ConfigurationTarget,
  extensions,
  l10n,
  window,
  workspace
} from "vscode";
import { configuration } from "./configuration";

/**
 * Known configuration renames across extension versions.
 * Maps old key → new key. Values are migrated on first activation.
 */
const CONFIG_RENAMES: Record<string, string> = {
  // Example: "svn.oldKey": "svn.newKey"
  // Add entries here as configurations evolve.
};

const SVN_SECTION = "svn.";

/**
 * Strip the `svn.` prefix, yielding the key that `WorkspaceConfiguration`
 * methods expect.
 *
 * `configuration` is `workspace.getConfiguration("svn")`, so `inspect` and
 * `update` take relative keys (`autorefresh`), while the manifest and the
 * exported file both use fully-qualified names (`svn.autorefresh`). Passing the
 * fully-qualified name here would look up `svn.svn.autorefresh` and silently
 * find nothing.
 */
export function toRelativeKey(key: string): string {
  return key.startsWith(SVN_SECTION) ? key.slice(SVN_SECTION.length) : key;
}

/**
 * Map an exported scope name back to a `ConfigurationTarget`.
 *
 * Defaults to `Global`: a settings file the user exports is their own, and
 * writing it into the currently-open folder instead would be surprising.
 */
function targetForScope(scope: unknown): ConfigurationTarget {
  switch (scope) {
    case "workspace":
      return ConfigurationTarget.Workspace;
    case "workspaceFolder":
      return ConfigurationTarget.WorkspaceFolder;
    default:
      return ConfigurationTarget.Global;
  }
}

/**
 * Migrate deprecated configuration keys to their current names.
 *
 * Runs once per workspace on activation. Shows a notification when migrations
 * are applied so the user knows their settings were updated.
 */
export async function migrateConfigurations(): Promise<void> {
  const migrated: string[] = [];

  for (const [oldKey, newKey] of Object.entries(CONFIG_RENAMES)) {
    const oldValue = configuration.get<unknown>(toRelativeKey(oldKey));
    if (oldValue === undefined) {
      continue;
    }

    const newValue = configuration.get<unknown>(toRelativeKey(newKey));
    if (newValue !== undefined) {
      // User already has the new key set; do not overwrite.
      continue;
    }

    await configuration.update(toRelativeKey(newKey), oldValue);
    migrated.push(`${oldKey} → ${newKey}`);
  }

  if (migrated.length > 0) {
    window.showInformationMessage(
      l10n.t("SVN settings migrated: {0}", migrated.join(", "))
    );
  }
}

/**
 * The configuration keys this extension declares, in `svn.<key>` form.
 *
 * `WorkspaceConfiguration` has no enumerable own properties, so the keys have to
 * come from the extension manifest (`contributes.configuration.properties`),
 * which is what `extensions.getExtension(...).packageJSON` exposes.
 */
export function getDeclaredConfigKeys(): string[] {
  try {
    const extension = extensions.getExtension("gagmeng.svn-scm-next");
    const contributes = extension?.packageJSON?.contributes?.configuration;
    const properties = Array.isArray(contributes)
      ? contributes.reduce(
          (acc: Record<string, unknown>, cur: any) => ({
            ...acc,
            ...(cur?.properties || {})
          }),
          {}
        )
      : contributes?.properties || {};

    return Object.keys(properties);
  } catch (error) {
    console.warn("SVN: unable to read declared configuration keys", error);
    return [];
  }
}

/** Export all svn.* settings to a JSON file. */
export async function exportSettings(): Promise<void> {
  const keys = getDeclaredConfigKeys();

  if (keys.length === 0) {
    window.showWarningMessage(
      l10n.t("Unable to read the extension's configuration keys.")
    );
    return;
  }

  const settings: Record<string, unknown> = {};
  const scope: Record<string, string> = {};

  // Only export keys the user actually set, at any scope. Exporting every
  // default would be noise and would silently override future defaults on
  // import.
  for (const key of keys) {
    const inspected = configuration.inspect(toRelativeKey(key));
    if (!inspected) {
      continue;
    }

    // Keep the scope the value came from: a workspace setting is not the same
    // thing as a global one, and flattening them would move the user's
    // project-specific choices into their personal settings on import.
    if (inspected.workspaceFolderValue !== undefined) {
      scope[key] = "workspaceFolder";
      settings[key] = inspected.workspaceFolderValue;
    } else if (inspected.workspaceValue !== undefined) {
      scope[key] = "workspace";
      settings[key] = inspected.workspaceValue;
    } else if (inspected.globalValue !== undefined) {
      scope[key] = "global";
      settings[key] = inspected.globalValue;
    }
  }

  if (Object.keys(settings).length === 0) {
    window.showInformationMessage(
      l10n.t("No SVN settings have been customized; nothing to export.")
    );
    return;
  }

  const uri = await window.showSaveDialog({
    filters: { JSON: ["json"] },
    defaultUri: undefined
  });

  if (!uri) {
    return;
  }

  // Store as `{ values, scope }` so import can restore each value to the
  // scope it came from. Plain `{key: value}` files remain importable.
  await workspace.fs.writeFile(
    uri,
    Buffer.from(JSON.stringify({ values: settings, scope }, null, 2), "utf8")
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
    const parsed = JSON.parse(Buffer.from(content).toString("utf8")) as Record<
      string,
      unknown
    >;

    // Accept both the `{ values, scope }` shape written by `exportSettings`
    // and a plain `{ key: value }` object (e.g. a hand-written file).
    const hasEnvelope =
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.values === "object" &&
      parsed.values !== null;
    const settings = (hasEnvelope ? parsed.values : parsed) as Record<
      string,
      unknown
    >;
    const scope = (
      hasEnvelope && typeof parsed.scope === "object" ? parsed.scope : {}
    ) as Record<string, unknown>;

    const declared = new Set(getDeclaredConfigKeys());
    const applied: string[] = [];
    const ignored: string[] = [];

    for (const [key, value] of Object.entries(settings)) {
      // Refuse unknown keys: `configuration.update` would happily write an
      // arbitrary key into settings.json, which is both useless and a way to
      // smuggle settings past the user's review.
      if (!declared.has(key)) {
        ignored.push(key);
        continue;
      }

      // Restore to the scope the value was exported from. Without an explicit
      // target `update` defaults to *workspace* settings, which would move a
      // user's personal settings into `.vscode/settings.json` of whatever
      // folder happens to be open — wrong scope, and liable to be committed.
      //
      // The non-global targets throw when no workspace/folder is open, or when
      // the configuration object is not resource-scoped (it is not). Falling
      // back to Global keeps the remaining keys importable instead of aborting
      // the whole loop on the first one.
      const target = targetForScope(scope[key]);
      try {
        await configuration.update(toRelativeKey(key), value, target);
      } catch (error) {
        if (target === ConfigurationTarget.Global) {
          throw error;
        }
        await configuration.update(
          toRelativeKey(key),
          value,
          ConfigurationTarget.Global
        );
      }
      applied.push(key);
    }

    if (ignored.length > 0) {
      window.showWarningMessage(
        l10n.t(
          "Imported {0} setting(s); ignored {1} unknown key(s): {2}",
          applied.length,
          ignored.length,
          ignored.join(", ")
        )
      );
    } else {
      window.showInformationMessage(
        l10n.t("Imported {0} SVN setting(s).", applied.length)
      );
    }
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
