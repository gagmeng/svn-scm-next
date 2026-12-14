import * as assert from "assert";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { commands, extensions, Uri } from "vscode";

const EXTENSION_ID = "gagmeng.svn-scm-next";

/**
 * A smoke test against the *packaged* extension.
 *
 * Every other suite runs from the source tree, so it can pass while the VSIX
 * is broken — a missing runtime dependency is the classic case: webpack
 * leaves `jschardet` and `@vscode/iconv-lite-umd` external, so they only work
 * if `vsce` shipped them. This suite loads the unpacked VSIX (webpack bundle
 * plus the `node_modules` that came with it) and checks the parts that would
 * fail silently: activation, a real `svn` process, and the log table's data
 * path.
 *
 * It also reproduces the second class of packaging bug: a proposed API that
 * works in the dev host but is refused for this copy (the same way hosts such
 * as Cursor refuse them). Registration must degrade — the log table is plain
 * published API — and the assertions below are what prove it did.
 *
 * Run it with `node ./out/test/smoke/run.js` after installing the VSIX into
 * `.verify/extensions`.
 */
export async function run(): Promise<void> {
  const log = (line: string) => console.log(`[smoke] ${line}`);

  // 1. The extension is installed and activates. A missing module throws
  //    here as "Cannot find module ...", which is the failure this suite
  //    exists to catch.
  const extension = extensions.getExtension(EXTENSION_ID);
  assert.ok(extension, `${EXTENSION_ID} is not installed`);

  const started = Date.now();
  await extension.activate();
  log(
    `activated in ${Date.now() - started} ms (version ${extension.packageJSON.version})`
  );

  // Activating on a window with no SVN working copy still initializes the
  // module graph, which is where `jschardet`/`iconv-lite` are first touched.
  // Give the provider a moment to finish its background scan.
  await new Promise(resolve => setTimeout(resolve, 2000));

  // 2. The commands the two entry points rest on are registered.
  const all = await commands.getCommands(true);
  for (const id of [
    "svn.repolog.openTable",
    "svn.repolog.viewInEditor",
    "svn.repolog.openTableInEditor"
  ]) {
    assert.ok(all.includes(id), `command ${id} is not registered`);
    log(`registered: ${id}`);
  }

  // 3. A real working copy, made with the `svn` CLI the extension will use.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "svn-scm-smoke-"));
  const repoPath = path.join(root, "repo");
  const checkoutPath = path.join(root, "wc");

  const run = (cmd: string, args: string[], cwd?: string) =>
    cp.execFileSync(cmd, args, { cwd, encoding: "utf8" });

  try {
    run("svnadmin", ["create", repoPath]);
    const url = `file:///${repoPath.replace(/\\/g, "/")}`;
    run("svn", ["mkdir", "--parents", "-m", "layout", `${url}/trunk`]);

    fs.mkdirSync(checkoutPath);
    run("svn", ["checkout", `${url}/trunk`, "."], checkoutPath);

    fs.writeFileSync(path.join(checkoutPath, "smoke.txt"), "line\n");
    run("svn", ["add", "smoke.txt"], checkoutPath);
    run("svn", ["commit", "-m", "smoke commit", "smoke.txt"], checkoutPath);
    log("created a working copy with one commit");

    // 4. Opening the repository goes through the extension's own discovery
    //    and `svn` invocation, not the CLI calls above. There is no
    //    "open this folder" command to run from a test — the workbench opens
    //    a folder at launch — so ask the manager for the checkout and let it
    //    adopt it, which is the same path the filesystem provider takes.
    const manager = await commands.executeCommand<{
      openRepositories: { repository: { workspaceRoot: string } }[];
      tryOpenRepository(path: string): Promise<void>;
    }>("svn.getSourceControlManager", Uri.file(checkoutPath));
    assert.ok(manager, "getSourceControlManager returned nothing");

    await manager.tryOpenRepository(checkoutPath);
    await new Promise(resolve => setTimeout(resolve, 3000));

    const roots = manager.openRepositories.map(r =>
      r.repository.workspaceRoot.toLowerCase()
    );
    assert.ok(
      roots.includes(checkoutPath.toLowerCase()),
      `the working copy was not opened: ${JSON.stringify(roots)}`
    );
    log(`opened the repository: ${checkoutPath}`);

    // 5. The table's data path: run the command that focuses the docked
    //    view, then read the state the tab host would post. A broken bundle
    //    fails earlier, but this also proves the new history view code is in
    //    the packaged artifact.
    await commands.executeCommand("svn.repolog.openTableInEditor");
    await new Promise(resolve => setTimeout(resolve, 3000));

    const state = (await commands.executeCommand(
      "svn.repolog.getTableStateForTest"
    )) as { entries: { message: string }[] } | undefined;

    assert.ok(state, "the table host posted no state");
    assert.ok(
      state.entries.length > 0,
      "the table is empty although the working copy has a commit"
    );
    const messages = state.entries.map(e => e.message);
    assert.ok(
      messages.includes("smoke commit"),
      `the commit is missing from the table: ${JSON.stringify(messages)}`
    );
    log(
      `table posted ${state.entries.length} entries: ${messages.join(" | ")}`
    );

    await commands.executeCommand("workbench.action.closeAllEditors");
    log("OK");
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Windows keeps handles open briefly; a leftover temp dir is harmless.
    }
  }
}
