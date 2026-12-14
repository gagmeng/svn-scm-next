import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * Run the smoke suite against the *packaged* artifact.
 *
 * The extension under test is the unpacked VSIX in `.verify/extensions` — its
 * `main` resolves to the webpack bundle and its `node_modules` holds the two
 * externals (`jschardet`, `@vscode/iconv-lite-umd`). That is exactly what a
 * user installs, minus VS Code's own copy step.
 *
 * `--extensionDevelopmentPath` is what makes `--extensionTestsPath` take
 * effect at all: without it the window opens as a normal one and the test
 * host never runs, which is what a plain installed instance would have done.
 */
function main() {
  const repoRoot = path.resolve(__dirname, "../../..");
  const codeExe = path.join(
    repoRoot,
    ".vscode-test/vscode-win32-x64-archive-1.150.0/Code.exe"
  );
  const packagedExtension = path.join(
    repoRoot,
    ".verify/extensions/gagmeng.svn-scm-next-2.24.0"
  );
  const userDataDir = path.join(repoRoot, ".verify/user-data");
  const extensionsDir = path.join(repoRoot, ".verify/dev-extensions");

  for (const [what, p] of [
    ["Code.exe", codeExe],
    ["the packaged extension", packagedExtension]
  ] as const) {
    if (!fs.existsSync(p)) {
      console.error(`missing ${what}: ${p}`);
      console.error(
        "install the VSIX first: code --extensions-dir .verify/extensions --install-extension <file>.vsix"
      );
      process.exit(1);
    }
  }

  const args = [
    `--extensionDevelopmentPath=${packagedExtension}`,
    // `__dirname` is `out/test/smoke`; its `index.js` exports `run`.
    `--extensionTestsPath=${__dirname}`,
    `--extensions-dir=${extensionsDir}`,
    `--user-data-dir=${userDataDir}`,
    "--disable-telemetry",
    "--skip-welcome"
  ];

  console.log(`launching ${codeExe}`);
  console.log(`  loading: ${packagedExtension}`);

  const child = cp.spawn(codeExe, args, { stdio: "inherit" });

  child.on("exit", code => {
    process.exit(code ?? 1);
  });
}

main();
