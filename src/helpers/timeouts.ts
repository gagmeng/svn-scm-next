import { configuration } from "./configuration";

export type SvnTimeoutKind = "local" | "network" | "status";

const DEFAULT_TIMEOUTS: Record<SvnTimeoutKind, number> = {
  local: 120000,
  network: 300000,
  status: 120000
};

/**
 * SVN sub-commands that talk to the repository server. They get the more
 * generous "network" budget; a hung connection must still eventually be killed
 * so the operation counter does not stay stuck for the rest of the session.
 */
const NETWORK_COMMANDS = new Set([
  "update",
  "up",
  "commit",
  "ci",
  "checkout",
  "co",
  "switch",
  "sw",
  "merge",
  "log",
  "blame",
  "annotate",
  "praise",
  "cat",
  "export",
  "import",
  "copy",
  "cp",
  "move",
  "mv",
  "delete",
  "del",
  "rm",
  "mkdir",
  "lock",
  "unlock",
  "relocate",
  "list",
  "ls"
]);

/** Background/working-copy scans, including `--show-updates` remote checks. */
const STATUS_COMMANDS = new Set(["status", "stat", "st"]);

export function classifySvnCommand(args: readonly string[]): SvnTimeoutKind {
  const command = (args[0] || "").toLowerCase();
  if (STATUS_COMMANDS.has(command)) {
    return "status";
  }
  if (NETWORK_COMMANDS.has(command)) {
    return "network";
  }
  return "local";
}

export function getSvnTimeout(kind: SvnTimeoutKind): number {
  const defaultValue = DEFAULT_TIMEOUTS[kind];
  const configured = configuration.get<number>(`timeout.${kind}`, defaultValue);
  if (
    typeof configured !== "number" ||
    !isFinite(configured) ||
    configured < 0
  ) {
    return defaultValue;
  }
  // 0 explicitly disables the timeout for this category.
  return Math.floor(configured);
}

/**
 * Effective timeout for a spawned `svn` invocation. Explicit `options.timeout`
 * still wins in `Svn.exec`/`execBuffer`; this is only the default when the
 * caller did not pass one.
 */
export function resolveSvnTimeout(args: readonly string[]): number {
  return getSvnTimeout(classifySvnCommand(args));
}
