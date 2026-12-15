import * as fs from "fs";
import * as path from "path";

/**
 * Where the test host and the packaged extension live.
 *
 * Both used to be literal paths with the VS Code build and the extension
 * version baked in (`.vscode-test/vscode-win32-x64-archive-1.150.0`,
 * `.verify/extensions/gagmeng.svn-scm-next-2.24.0`). Every VS Code update and
 * every version bump silently broke the smoke run with "missing Code.exe",
 * which reads as a packaging failure rather than a stale constant.
 *
 * The layout `@vscode/test-electron` and `vsce` produce is stable, so the
 * paths are found by that layout instead:
 *
 * - `.vscode-test/vscode-<platform>-<arch>-archive-<version>/Code.exe`
 * - `.verify/extensions/gagmeng.svn-scm-next-<version>` (the unpacked VSIX)
 */

export interface ITestHost {
  /** The VS Code executable to launch. */
  readonly codeExe: string;
  /** The unpacked extension as installed from the VSIX. */
  readonly packagedExtension: string;
}

/** The extension this repository packages, as `publisher.name`. */
export const EXTENSION_ID = "gagmeng.svn-scm-next";

function readPackageVersion(repoRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")
    ) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

function directoriesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return [];
  }
}

/**
 * Find the VS Code test host, newest first when several versions were
 * downloaded over time. An explicit `VERIFY_CODE_EXE` wins, so a machine with
 * an unusual layout can point at its own build.
 */
export function findCodeExe(repoRoot: string): string | undefined {
  if (process.env.VERIFY_CODE_EXE) {
    return process.env.VERIFY_CODE_EXE;
  }

  const base = path.join(repoRoot, ".vscode-test");
  const candidates = directoriesIn(base)
    .filter(name => /^vscode-.*-archive-/.test(name))
    // The version sorts lexicographically for the same major; that is enough
    // to pick the most recent download.
    .sort()
    .reverse()
    .map(name => path.join(base, name, "Code.exe"));

  return candidates.find(candidate => fs.existsSync(candidate));
}

/**
 * Find the unpacked packaged extension. When several versions are installed
 * side by side the one matching `package.json` wins; otherwise the newest
 * `gagmeng.svn-scm-next-*` directory is used, and the caller reports the
 * mismatch rather than testing a stale build under the current version's name.
 */
export function findPackagedExtension(repoRoot: string): string | undefined {
  if (process.env.VERIFY_EXT) {
    return process.env.VERIFY_EXT;
  }

  const installed = directoriesIn(path.join(repoRoot, ".verify", "extensions"))
    .filter(name => name.startsWith(`${EXTENSION_ID}-`))
    .map(name => path.join(repoRoot, ".verify", "extensions", name));

  if (installed.length === 0) {
    return undefined;
  }

  const currentVersion = readPackageVersion(repoRoot);
  const exact = currentVersion
    ? installed.find(dir => dir.endsWith(`-${currentVersion}`))
    : undefined;

  return exact ?? installed.sort().reverse()[0];
}

/**
 * Resolve both, or explain every path that was expected.
 *
 * Returns `undefined` after printing the expectation instead of throwing:
 * the caller is a script whose only useful behaviour on failure is exiting 1
 * with the install command in the message.
 */
export function resolveTestHost(repoRoot: string): ITestHost | undefined {
  const codeExe = findCodeExe(repoRoot);
  const packagedExtension = findPackagedExtension(repoRoot);

  const missing: string[] = [];
  if (!codeExe) {
    missing.push(
      `VS Code test host (expected ${path.join(repoRoot, ".vscode-test", "vscode-<platform>-<arch>-archive-<version>", "Code.exe")}; run "npm test" once to download it, or set VERIFY_CODE_EXE)`
    );
  }
  if (!packagedExtension) {
    missing.push(
      `packaged extension (expected ${path.join(repoRoot, ".verify", "extensions", `${EXTENSION_ID}-<version>`)})`
    );
  }

  if (missing.length > 0) {
    console.error(`missing ${missing.join("\nmissing ")}`);
    console.error(
      'install the VSIX first: code --extensions-dir .verify/extensions --install-extension "svn-scm-next-<version>-new.vsix"'
    );
    return undefined;
  }

  return {
    codeExe: codeExe as string,
    packagedExtension: packagedExtension as string
  };
}
