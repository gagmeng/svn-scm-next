import * as cp from "child_process";
import * as path from "path";
import { resolveTestHost } from "./host";

/**
 * Run the smoke suite against the *packaged* artifact.
 *
 * The extension under test is the unpacked VSIX under `.verify/extensions` —
 * its `main` resolves to the webpack bundle and its `node_modules` holds the
 * two externals (`jschardet`, `@vscode/iconv-lite-umd`). That is exactly what
 * a user installs, minus VS Code's own copy step.
 *
 * `--extensionDevelopmentPath` is what makes `--extensionTestsPath` take
 * effect at all: without it the window opens as a normal one and the test
 * host never runs, which is what a plain installed instance would have done.
 *
 * Both the host executable and the extension directory are discovered by
 * layout rather than by a version built into this file, so a VS Code update
 * or a version bump does not break the smoke run (see `host.ts`).
 */
function main() {
  const repoRoot = path.resolve(__dirname, "../../..");
  const host = resolveTestHost(repoRoot);

  if (!host) {
    process.exit(1);
  }

  const userDataDir = path.join(repoRoot, ".verify/user-data");
  const extensionsDir = path.join(repoRoot, ".verify/dev-extensions");

  const args = [
    `--extensionDevelopmentPath=${host.packagedExtension}`,
    // `__dirname` is `out/test/smoke`; its `index.js` exports `run`.
    `--extensionTestsPath=${__dirname}`,
    `--extensions-dir=${extensionsDir}`,
    `--user-data-dir=${userDataDir}`,
    "--disable-telemetry",
    "--skip-welcome"
  ];

  console.log(`launching ${host.codeExe}`);
  console.log(`  loading: ${host.packagedExtension}`);

  // The packaged extension gates its test-only commands (notably
  // `svn.repolog.getTableStateForTest`, asserted below) behind SVN_TEST.
  const child = cp.spawn(host.codeExe, args, {
    stdio: "inherit",
    env: { ...process.env, SVN_TEST: "1" }
  });

  child.on("exit", code => {
    process.exit(code ?? 1);
  });
}

main();
