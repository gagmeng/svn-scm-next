"use strict";

import * as cp from "child_process";
import * as path from "path";
import { configuration } from "./configuration";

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

/**
 * Escape a value for safe interpolation into a shell command.
 *
 * The hook command is executed through `cp.exec`, which on Windows goes via
 * `cmd.exe` and elsewhere via `/bin/sh`. A file name containing `"`, `$`, or
 * backticks would otherwise break out of the surrounding quotes and let a
 * maliciously-named file run arbitrary commands.
 */
function shellEscape(value: string): string {
  if (process.platform === "win32") {
    // cmd.exe: `"` inside a quoted string is escaped by doubling it; `%` is
    // escaped by doubling it as well so environment expansion cannot trigger.
    return value.replace(/"/g, '""').replace(/%/g, "%%");
  }
  // POSIX sh: single quotes preserve everything except a single quote itself.
  return value.replace(/'/g, "'\\''");
}

/** Quote a value for the current platform's shell. */
function shellQuote(value: string): string {
  if (process.platform === "win32") {
    return `"${shellEscape(value)}"`;
  }
  return `'${shellEscape(value)}'`;
}

/**
 * Replace variables in command string for a given file
 * Variables:
 *   $(file)         - Full file path
 *   $(fileName)     - File name with extension
 *   $(fileBaseName) - File name without extension
 *   $(fileExt)      - File extension (with dot)
 *   $(fileDir)      - Directory of the file
 *   $(files)        - All file paths joined by space
 *   $(cwd)          - Working directory
 *   $(svn)      - SVN executable path
 */
export function replaceVariables(
  command: string,
  file: string,
  allFiles: string[],
  cwd: string,
  svnPath: string
): string {
  const parsed = path.parse(file);
  return command
    .replace(/\$\(file\)/g, shellEscape(file))
    .replace(/\$\(fileName\)/g, shellEscape(parsed.base))
    .replace(/\$\(fileBaseName\)/g, shellEscape(parsed.name))
    .replace(/\$\(fileExt\)/g, shellEscape(parsed.ext))
    .replace(/\$\(fileDir\)/g, shellEscape(parsed.dir))
    .replace(/\$\(files\)/g, allFiles.map(f => shellQuote(f)).join(" "))
    .replace(/\$\(cwd\)/g, shellEscape(cwd))
    .replace(/\$\(svn\)/g, shellEscape(svnPath));
}

/**
 * Execute a shell command
 */
function execCommand(command: string, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    cp.exec(command, { cwd, timeout: 30000 }, (error, stdout, stderr) => {
      if (error) {
        const exitCode = (error as any).code as number | undefined;
        const output = [stdout, stderr].filter(Boolean).join("\n").trim();
        reject(new HookError("unknown", exitCode, output || error.message));
      } else {
        resolve();
      }
    });
  });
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

  for (const hook of hooks) {
    if (!hook.command) {
      continue;
    }

    for (const file of files) {
      const resolvedCommand = replaceVariables(
        hook.command,
        file,
        files,
        cwd,
        svnPath
      );
      try {
        await execCommand(resolvedCommand, cwd);
      } catch (error) {
        if (error instanceof HookError) {
          // Re-throw with the real hook name so callers can identify which
          // hook aborted the operation.
          throw new HookError(hookName, error.exitCode, error.message);
        }
        console.error(
          `SVN Hook [${hookName}] failed for file "${file}":`,
          error
        );
        throw error;
      }
    }
  }
}
