"use strict";

import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import { l10n, window } from "vscode";
import { configuration } from "./configuration";

const isWindows = process.platform === "win32";

export interface HookConfig {
  hook: string;
  command: string;
}

/** Error thrown when a hook command exits with a non-zero code. */
export class HookError extends Error {
  constructor(
    public readonly hookName: string,
    public readonly exitCode: number | undefined,
    message: string
  ) {
    super(message);
    this.name = "HookError";
  }
}

/**
 * Get all configured hooks
 */
function getHooks(): HookConfig[] {
  return configuration.get<HookConfig[]>("hooks.commands", []);
}

interface ParsedToken {
  /** Literal text and/or variable placeholders. */
  parts: Array<{ literal: string } | { variable: string }>;
}

/**
 * Split a command line into argv, honouring quotes and backslash escapes.
 *
 * `spawn` needs an array, but hooks are configured as a command *line*
 * (`npm run lint`, `"$(svn)" add "$(file).meta"`). This is a small POSIX-ish
 * tokenizer: whitespace separates words, `"`/`'` quote a region, and `\`
 * escapes the next character outside single quotes.
 *
 * Note that metacharacters like `&&`, `|` and `>` are *not* interpreted: with
 * no shell in the pipeline they are ordinary arguments. That is intentional —
 * the previous implementation ran hooks through `cp.exec`, which made every
 * file name a potential command injection.
 */
function tokenize(command: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  let parts: ParsedToken["parts"] = [];
  let literal = "";
  let quote: '"' | "'" | null = null;
  // Tracks whether the current token exists at all, so `""` produces an empty
  // argument instead of being dropped.
  let hasToken = false;
  let i = 0;

  const flushLiteral = () => {
    if (literal !== "") {
      parts.push({ literal });
      literal = "";
    }
  };
  const endToken = () => {
    flushLiteral();
    if (hasToken || parts.length > 0) {
      tokens.push({ parts });
      parts = [];
      hasToken = false;
    }
  };

  while (i < command.length) {
    const ch = command[i];

    // Variables are recognised before quote handling so `"$(file)"` still
    // yields a variable (the quotes only affected shell quoting, which no
    // longer applies).
    if (ch === "$" && command[i + 1] === "(") {
      const close = command.indexOf(")", i + 2);
      if (close !== -1) {
        const name = command.slice(i + 2, close);
        if (/^\w+$/.test(name)) {
          flushLiteral();
          parts.push({ variable: name });
          i = close + 1;
          continue;
        }
      }
    }

    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        hasToken = true;
        i++;
        continue;
      }
      if (ch === "\\") {
        // Outside quotes a backslash only escapes a few characters. It must
        // NOT escape everything: on Windows most paths contain backslashes
        // (`C:\temp\a.txt`), and eating them would corrupt every file name.
        const next = command[i + 1];
        if (next === " " || next === '"' || next === "'" || next === "\\") {
          literal += next;
          hasToken = true;
          i += 2;
          continue;
        }
        literal += ch;
        hasToken = true;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        endToken();
        i++;
        continue;
      }
      literal += ch;
      hasToken = true;
      i++;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\") {
        const next = command[i + 1];
        // Inside double quotes only `"`, `\` and `$` are escapable; anything
        // else keeps the backslash (e.g. a Windows path `C:\tmp`).
        if (next === '"' || next === "\\" || next === "$") {
          literal += next;
          i += 2;
          continue;
        }
        literal += ch;
        i++;
        continue;
      }
      literal += ch;
      i++;
      continue;
    }

    // Single quotes: everything is literal, including backslashes.
    if (ch === "'") {
      quote = null;
      i++;
      continue;
    }
    literal += ch;
    i++;
  }

  endToken();
  return tokens;
}

/**
 * Resolve a variable name to the values it stands for.
 *
 * Most variables expand to exactly one string; `$(files)` expands to one entry
 * per file so it becomes several arguments.
 */
function resolveVariable(
  name: string,
  file: string,
  allFiles: string[],
  cwd: string,
  svnPath: string
): string[] | undefined {
  const parsed = path.parse(file);

  switch (name) {
    case "file":
      return [file];
    case "fileName":
      return [parsed.base];
    case "fileBaseName":
      return [parsed.name];
    case "fileExt":
      return [parsed.ext];
    case "fileDir":
      return [parsed.dir];
    case "files":
      return allFiles;
    case "cwd":
      return [cwd];
    case "svn":
      return [svnPath];
    default:
      // Unknown variable: treat it as literal text (e.g. a shell construct the
      // user wrote) rather than silently dropping it.
      return undefined;
  }
}

/**
 * Expand a parsed token into the argv entries it produces.
 *
 * A token that is a single variable may expand to zero or many arguments
 * (`$(files)` with an empty list). A token mixing literals and variables
 * (`"$(file).meta"`) always produces exactly one argument.
 */
export function expandToken(
  token: ParsedToken,
  file: string,
  allFiles: string[],
  cwd: string,
  svnPath: string
): string[] {
  const only = token.parts.length === 1 ? token.parts[0] : undefined;

  if (only && "variable" in only) {
    const values = resolveVariable(only.variable, file, allFiles, cwd, svnPath);
    if (values !== undefined) {
      return values;
    }
  }

  let text = "";
  for (const part of token.parts) {
    if ("literal" in part) {
      text += part.literal;
      continue;
    }
    const values = resolveVariable(part.variable, file, allFiles, cwd, svnPath);
    // Join multi-valued variables with a space when embedded in a longer word.
    text += values === undefined ? `$(${part.variable})` : values.join(" ");
  }
  return [text];
}

/**
 * Build the argv array for one hook invocation.
 *
 * Exported for tests: the security property that matters is that no variable
 * value is ever spliced into a shell command line.
 */
export function buildCommandArgs(
  command: string,
  file: string,
  allFiles: string[],
  cwd: string,
  svnPath: string
): string[] {
  const argv: string[] = [];
  for (const token of tokenize(command)) {
    argv.push(...expandToken(token, file, allFiles, cwd, svnPath));
  }
  return argv;
}

/**
 * Is this a Windows batch shim (`.cmd`/`.bat`)?
 *
 * `spawn` cannot execute these directly — Node rejects them with `EINVAL`
 * because they are scripts, not executables. They must be run by `cmd.exe`.
 */
function isBatchShim(exe: string): boolean {
  return /\.(cmd|bat)$/i.test(exe);
}

/**
 * Quote a value for `cmd.exe`'s own parser.
 *
 * Only used for the `.cmd`/`.bat` path, where a batch file forces us through
 * cmd. Everywhere else values are passed as real argv entries and never reach
 * a shell at all.
 *
 * Double quotes make cmd's metacharacters (`&`, `|`, `<`, `>`, `^`, `(`, `)`)
 * inert, and an embedded `"` is doubled. That covers every input that could
 * change *which command runs*.
 *
 * `%` is the one case that cannot be represented exactly: cmd expands `%VAR%`
 * during argument expansion, and there is no quoting that suppresses it for a
 * batch script's arguments (`%%` is a batch-file-only escape and does not
 * round-trip here). A file name containing `%` therefore arrives with any
 * matching variable expanded. This affects the value only — it cannot cause a
 * command to execute — so it is left as a documented limitation rather than
 * risking a broken escape.
 */
export function quoteForCmd(value: string): string {
  if (!/[\s"&|<>^()%]/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Build the single command-line string used for a batch shim.
 *
 * `cmd /c` re-parses its argument as a command line, so the program and its
 * arguments have to be joined here rather than passed as separate argv
 * entries.
 */
export function buildBatchCommandLine(file: string, args: string[]): string {
  return [quoteForCmd(file), ...args.map(quoteForCmd)].join(" ");
}

/**
 * Find the on-disk file for a bare command name, honouring PATHEXT.
 *
 * Only needed on Windows: elsewhere the OS does the lookup for us.
 */
function resolveWindowsExecutable(command: string): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    return undefined;
  }

  const pathExt = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  const dirs = (process.env.PATH || "").split(path.delimiter);

  for (const dir of dirs) {
    if (!dir) {
      continue;
    }
    for (const ext of pathExt) {
      const candidate = path.join(dir, command + ext);
      try {
        // `existsSync` is enough here: the child process will report a real
        // permission error if the file is not runnable.
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      } catch {
        // Ignore unreadable PATH entries.
      }
    }
  }
  return undefined;
}

/**
 * Execute a hook command without a shell.
 *
 * Arguments reach the program as a real argv array, so file names containing
 * `&`, `|`, `^`, `%`, `"` or `$(...)` cannot be interpreted as syntax.
 */
function execCommand(argv: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (argv.length === 0) {
      resolve();
      return;
    }

    let file = argv[0];
    let args = argv.slice(1);
    // Set for the batch-shim path only; see the spawn call.
    let windowsVerbatimArguments = false;

    if (isWindows) {
      const resolved = resolveWindowsExecutable(file);
      if (resolved !== undefined) {
        file = resolved;
      }

      if (isBatchShim(file)) {
        // A batch file can only be run by cmd.exe. `/d /s /c` followed by one
        // double-quoted string is the documented form, and
        // `windowsVerbatimArguments` stops Node from re-quoting the argument
        // (its CommandLineToArgvW rules disagree with cmd's, which broke every
        // path containing a space when this was tried without that flag).
        args = ["/d", "/s", "/c", `"${buildBatchCommandLine(file, args)}"`];
        file = process.env.COMSPEC || "cmd.exe";
        windowsVerbatimArguments = true;
      }
    }

    let settled = false;
    const finish = (error?: HookError) => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    let child: cp.ChildProcess;
    try {
      child = cp.spawn(file, args, {
        cwd,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsVerbatimArguments
      });
    } catch (error) {
      finish(
        new HookError(
          "unknown",
          undefined,
          error instanceof Error ? error.message : String(error)
        )
      );
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", d => (stdout += d));
    child.stderr?.on("data", d => (stderr += d));

    const timer = setTimeout(() => {
      // Match the previous `cp.exec` timeout so a hanging hook cannot wedge the
      // extension host. `kill` alone may leave grandchildren alive on Windows;
      // `taskkill /T` handles the tree.
      const pid = child.pid;
      if (pid !== undefined && isWindows) {
        try {
          cp.spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
            windowsHide: true
          });
        } catch {
          // Already gone.
        }
      } else {
        child.kill("SIGKILL");
      }
      finish(
        new HookError("unknown", undefined, `Hook timed out after 30000ms`)
      );
    }, 30000);

    child.on("error", error => {
      clearTimeout(timer);
      finish(new HookError("unknown", undefined, error.message));
    });

    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) {
        finish();
        return;
      }
      const output = [stdout, stderr].filter(Boolean).join("\n").trim();
      finish(
        new HookError(
          "unknown",
          code === null ? undefined : code,
          output || `Hook exited with code ${code}`
        )
      );
    });
  });
}

/**
 * Variables that expand to a property of one specific file. A hook command
 * referencing any of them means something different for every file and must
 * run once per file; a command using only `$(files)`/`$(cwd)`/`$(svn)` (or no
 * variables) is identical for every file and runs once per operation.
 */
const PER_FILE_VARIABLES = new Set([
  "file",
  "fileName",
  "fileBaseName",
  "fileExt",
  "fileDir"
]);

export function usesPerFileVariables(command: string): boolean {
  for (const token of tokenize(command)) {
    for (const part of token.parts) {
      if ("variable" in part && PER_FILE_VARIABLES.has(part.variable)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Run hooks for a given SVN command timing (pre/post) and command name.
 * @param timing - "pre" or "post"
 * @param svnCommand - SVN command name (e.g., "add", "remove", "commit")
 * @param files - Array of file paths involved
 * @param cwd - Working directory
 * @param svnPath - SVN executable path
 */
export async function runHook(
  timing: "pre" | "post",
  svnCommand: string,
  files: string[],
  cwd: string,
  svnPath: string = "svn"
): Promise<void> {
  const hookName = `${timing}${svnCommand.charAt(0).toUpperCase()}${svnCommand.slice(1)}`;
  const hooks = getHooks().filter(h => h.hook === hookName);

  const invoke = async (command: string, file: string) => {
    const argv = buildCommandArgs(command, file, files, cwd, svnPath);
    try {
      await execCommand(argv, cwd);
    } catch (error) {
      if (error instanceof HookError) {
        // Re-throw with the real hook name so callers can identify which
        // hook aborted the operation.
        throw new HookError(hookName, error.exitCode, error.message);
      }
      console.error(`SVN Hook [${hookName}] failed for file "${file}":`, error);
      throw error;
    }
  };

  for (const hook of hooks) {
    if (!hook.command) {
      continue;
    }

    if (usesPerFileVariables(hook.command)) {
      for (const file of files) {
        await invoke(hook.command, file);
      }
    } else {
      // One run for the whole operation; `$(files)` still receives the full
      // list. `file` is only used for variables this command does not have.
      await invoke(hook.command, files[0] ?? "");
    }
  }
}

/**
 * Run post-operation hooks without letting their failure escape.
 *
 * A post hook runs *after* the SVN operation succeeded. Throwing its failure
 * up the call stack makes the command layer report "SVN operation failed" for
 * an operation that actually completed — after a commit this invites the user
 * to retry and commit twice. Surface it as a warning instead; only pre hooks
 * are gates.
 */
export async function runPostHook(
  svnCommand: string,
  files: string[],
  cwd: string,
  svnPath: string = "svn"
): Promise<void> {
  try {
    await runHook("post", svnCommand, files, cwd, svnPath);
  } catch (error) {
    console.error(`SVN Hook [post${svnCommand}] failed:`, error);
    window.showWarningMessage(
      l10n.t(
        "Post-{0} hook failed (the SVN operation itself succeeded): {1}",
        svnCommand,
        error instanceof Error ? error.message : String(error)
      )
    );
  }
}
