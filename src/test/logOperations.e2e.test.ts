import * as assert from "assert";
import * as fs from "original-fs";
import * as path from "path";
import { commands, Uri } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";
import { timeout } from "../util";

/**
 * End-to-end tests for the two working-copy operations the log view adds on
 * top of TortoiseSVN's log dialog: "undo this revision" and "update to this
 * revision".
 *
 * They run against a real `svnadmin` repository, because the interesting
 * behaviour is `svn`'s, not ours: a reverse merge leaves *uncommitted* local
 * modifications, and a mixed-revision working copy refuses the merge outright.
 * Mocking `svn` here would test the mock.
 */
suite("Log view working-copy operations", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;

  const filePath = () => path.join(checkoutDir.fsPath, "a.txt");
  const readFile = () => fs.readFileSync(filePath(), "utf8");

  /**
   * Write `content` to `a.txt` and commit it, returning the new revision.
   *
   * Contents must differ from the previous commit: `svn commit` with nothing
   * to send exits 0 and prints nothing, which is easy to mistake for success.
   * The working copy is aligned to HEAD first — a path left pinned by an
   * earlier test makes the commit fail with "is out of date".
   */
  async function commitContent(
    content: string,
    message: string
  ): Promise<string> {
    await repository.updateToRevision(undefined, "HEAD");
    fs.writeFileSync(filePath(), content);

    // The file must hold what we just wrote before it is committed; if an
    // earlier `update` or a watcher restored it, the commit below would send
    // the previous content and the revision would lie about its own history.
    assert.equal(
      fs.readFileSync(filePath(), "utf8"),
      content,
      "the working file did not keep the written content"
    );

    const result = await repository.commitFiles(message, [filePath()]);
    await timeout(1000);

    const match = /revision (\d+)/i.exec(result);
    assert.ok(
      match,
      `commit reported no revision (nothing sent?): "${result}"`
    );

    // `--depth empty` bumps only the committed file, so the working copy is
    // mixed again the moment the commit lands: the root still sits at the
    // previous revision. `svn merge` refuses to run in that state
    // (E195020), so every commit here ends by pulling the whole tree to HEAD.
    await repository.updateToRevision(undefined, "HEAD");

    return match[1];
  }

  /** Paths `svn status` reports as modified/deleted/added in the checkout. */
  async function changedPaths(): Promise<string[]> {
    const statuses = await repository.repository.getStatus({});
    return statuses.map(s => s.path.replace(/\\/g, "/"));
  }

  suiteSetup(async function () {
    this.timeout(60000);

    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;

    await sourceControlManager.tryOpenRepository(checkoutDir.fsPath);
    repository = sourceControlManager.getRepository(checkoutDir) as Repository;

    fs.writeFileSync(filePath(), "line1\n");
    // `svn.add` expects a Resource from the SCM view; adding straight through
    // the repository is what the resource path ends up doing anyway.
    await repository.addFiles([filePath()]);
    await timeout(1000);
    const result = await repository.commitFiles("add a.txt", [filePath()]);
    await timeout(1000);
    assert.match(result, /revision \d+/i, `initial commit failed: "${result}"`);
  });

  suiteTeardown(() => {
    sourceControlManager.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("updating to a revision restores the file as it was there", async function () {
    this.timeout(30000);

    // Each commit pins exactly one content; the revision returned is the one
    // that content lives at, so "update to that revision" must reproduce it.
    const twoLines = await commitContent("line1\nline2\n", "add a second line");
    const threeLines = await commitContent(
      "line1\nline2\nline3\n",
      "add a third line"
    );
    assert.ok(
      Number(threeLines) > Number(twoLines),
      `expected the third-line commit (${threeLines}) to be newer than ` +
        `the second (${twoLines})`
    );
    assert.equal(readFile(), "line1\nline2\nline3\n");

    await repository.updateToRevision(filePath(), twoLines);

    assert.equal(
      readFile(),
      "line1\nline2\n",
      "the file should hold exactly what was committed in the earlier revision"
    );
    const info = await repository.getInfo(filePath());
    assert.equal(info.revision, twoLines);

    // Leave the checkout whole for the next test; a path pinned behind HEAD
    // makes subsequent commits fail with "is out of date".
    await repository.updateToRevision(undefined, "HEAD");
  });

  test("undoing a revision reverses it in the working copy without committing", async function () {
    this.timeout(30000);

    // Two commits: a base this test writes itself, then the one it undoes.
    // Nothing is assumed about the content the previous test left behind, so
    // the undo can only ever remove the second line.
    await commitContent("base\n", "base content for the undo test");
    const doomed = await commitContent(
      "base\ndoomed\n",
      "add a line to be undone"
    );

    assert.equal(readFile(), "base\ndoomed\n");

    await repository.reverseMerge(doomed);
    await timeout(1000);

    assert.equal(
      readFile(),
      "base\n",
      "undoing the commit should remove the line it added"
    );

    // The working copy now differs from the repository, and the change is
    // *not* committed: `svn status` reports it as a local modification.
    const changed = await changedPaths();
    assert.ok(
      changed.includes("a.txt"),
      `the undone change should be a local modification waiting to be committed, got: ${changed}`
    );

    // Undo leaves the tree dirty by design; clean it so the remaining tests
    // start from the repository state.
    await repository.revert([filePath()], "empty");
    await repository.updateToRevision(undefined, "HEAD");
  });

  test("undoing reports a mixed-revision working copy instead of failing silently", async function () {
    this.timeout(30000);

    const mixed = await commitContent(
      "base\nmixed\n",
      "commit for the mixed test"
    );

    // Pin the file below HEAD so the working copy is genuinely mixed. The
    // revision before this commit holds "base\n", a different content, so the
    // pin actually changes the node's revision.
    await repository.updateToRevision(filePath(), String(Number(mixed) - 1));

    const info = await repository.getInfo("");
    const fileInfo = await repository.getInfo(filePath());
    assert.notEqual(
      info.revision,
      fileInfo.revision,
      "precondition: the working copy should be in a mixed-revision state"
    );

    let stderr = "";
    try {
      await repository.reverseMerge(mixed);
    } catch (error) {
      stderr = String(
        (
          error as {
            stderrFormated?: string;
            stderr?: string;
            message?: string;
          }
        ).stderrFormated ??
          (error as { stderr?: string }).stderr ??
          (error as Error).message ??
          error
      );
    }

    assert.match(
      stderr,
      /E195020|mixed-revision/i,
      `expected a mixed-revision error, got: ${stderr}`
    );

    await repository.updateToRevision(undefined, "HEAD");
  });

  test("updating a mixed working copy back to HEAD clears the state", async function () {
    this.timeout(30000);

    await repository.updateToRevision(undefined, "HEAD");
    const info = await repository.getInfo("");
    const fileInfo = await repository.getInfo(filePath());

    assert.equal(
      info.revision,
      fileInfo.revision,
      "updating the whole working copy should leave every path at one revision"
    );
  });
});
