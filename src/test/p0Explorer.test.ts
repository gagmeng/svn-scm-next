import * as assert from "assert";
import * as path from "path";
import { Uri, commands } from "vscode";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import { Status } from "../common/types";
import {
  collapseCoveredTargets,
  extractExplorerUris,
  resolveCommitTargets,
  resolveVersionedTargets
} from "../helpers/explorerTargets";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import * as testUtil from "./testUtil";

/**
 * P0 #1: Explorer context menu actions (Update / Commit / Diff with BASE /
 * Create Patch) for files and folders.
 *
 * Part 1 pins the argument contract and target collapsing without a working
 * copy; Part 2 loads `package.json` / NLS / l10n bundles to pin the menu
 * contributions; Part 3 resolves targets against a real temporary working
 * copy. The four commands themselves (including the `svn.update` /
 * `svn.commit` / `svn.openChangeBase` / `svn.createPatch` shared entry
 * points) are driven end to end in `p0Explorer.e2e.test.ts`.
 */

suite("P0 explorer helpers", () => {
  test("extractExplorerUris accepts only (Uri, Uri[]) invocations", () => {
    const first = Uri.file("/wc/a.txt");
    const second = Uri.file("/wc/b.txt");

    // Explorer passes the clicked Uri plus the selected Uris.
    assert.deepStrictEqual(extractExplorerUris([first, [first, second]]), [
      first,
      second
    ]);

    // Non-file schemes are filtered out and duplicates collapse.
    const remote = Uri.parse("svn:/wc/a.txt");
    assert.deepStrictEqual(
      extractExplorerUris([first, [remote, first, second, second]]),
      [first, second]
    );

    // An empty selection falls back to the clicked Uri.
    assert.deepStrictEqual(extractExplorerUris([first, []]), [first]);
    assert.deepStrictEqual(
      extractExplorerUris([first, [remote]]),
      [first],
      "a non-file selection entry must not drop the clicked file"
    );

    // Single-Uri / non-array invocations are not Explorer calls.
    assert.strictEqual(extractExplorerUris([first]), undefined);
    assert.strictEqual(extractExplorerUris([first, second]), undefined);
    assert.strictEqual(extractExplorerUris([first, null]), undefined);
    assert.strictEqual(extractExplorerUris(["a", [second]]), undefined);
    assert.strictEqual(extractExplorerUris([]), undefined);
    // A non-file clicked Uri with an empty selection yields no targets.
    assert.deepStrictEqual(extractExplorerUris([remote, []]), []);
  });

  test("collapseCoveredTargets drops duplicates and children of selected folders", () => {
    const root = process.platform === "win32" ? "C:\\wc" : "/wc";
    const join = (...parts: string[]) => path.join(root, ...parts);

    assert.deepStrictEqual(collapseCoveredTargets([]), []);

    // No directories: duplicates collapse, first-seen order is kept.
    assert.deepStrictEqual(
      collapseCoveredTargets([
        { path: join("a.txt"), isDirectory: false },
        { path: join("b.txt"), isDirectory: false },
        { path: join("a.txt"), isDirectory: false }
      ]),
      [join("a.txt"), join("b.txt")]
    );

    // A selected folder covers every selected descendant, but stays itself.
    const folder = join("src");
    const child = join("src", "a.txt");
    const nested = join("src", "nested");
    const nestedChild = join("src", "nested", "b.txt");
    const sibling = join("other.txt");
    assert.deepStrictEqual(
      collapseCoveredTargets([
        { path: folder, isDirectory: true },
        { path: child, isDirectory: false },
        { path: nested, isDirectory: true },
        { path: nestedChild, isDirectory: false },
        { path: sibling, isDirectory: false }
      ]),
      [folder, sibling]
    );

    // A selected folder also covers each selected descendant folder, even
    // when the descendant is listed first.
    assert.deepStrictEqual(
      collapseCoveredTargets([
        { path: nested, isDirectory: true },
        { path: folder, isDirectory: true }
      ]),
      [folder]
    );

    // Directory names are compared as path prefixes, not raw strings:
    // `src2` is not inside `src`.
    const src2 = join("src2");
    assert.deepStrictEqual(
      collapseCoveredTargets([
        { path: folder, isDirectory: true },
        { path: src2, isDirectory: false }
      ]),
      [folder, src2]
    );

    // Workspace root covers everything below it.
    assert.deepStrictEqual(
      collapseCoveredTargets([
        { path: root, isDirectory: true },
        { path: child, isDirectory: false },
        { path: join("deep", "c.txt"), isDirectory: false }
      ]),
      [root]
    );

    // Case differences collapse on Windows (normalizePath is case folding).
    if (process.platform === "win32") {
      assert.deepStrictEqual(
        collapseCoveredTargets([
          { path: "C:\\WC\\A.TXT", isDirectory: false },
          { path: "c:\\wc\\a.txt", isDirectory: false }
        ]),
        ["C:\\WC\\A.TXT"]
      );
      assert.deepStrictEqual(
        collapseCoveredTargets([
          { path: "C:\\WC\\Src", isDirectory: true },
          { path: "c:\\wc\\src\\file.txt", isDirectory: false }
        ]),
        ["C:\\WC\\Src"]
      );
    }
  });
});

suite("P0 explorer package contributions", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const readJson = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(repoRoot, name), "utf8"));

  test("registers the four Explorer commands and the blame revision-diff command", () => {
    const pkg = readJson("package.json");
    const en = readJson("package.nls.json");
    const zh = readJson("package.nls.zh-cn.json");

    const expected = [
      [
        "svn.updateExplorer",
        "$(cloud-download)",
        "command.svn.updateExplorer.title"
      ],
      ["svn.commitExplorer", "$(check)", "command.svn.commitExplorer.title"],
      [
        "svn.openChangeBaseExplorer",
        undefined,
        "command.svn.openChangeBaseExplorer.title"
      ],
      [
        "svn.createPatchExplorer",
        undefined,
        "command.svn.createPatchExplorer.title"
      ],
      [
        "svn.blame.openRevisionDiff",
        undefined,
        "command.svn.blame.openRevisionDiff.title"
      ]
    ] as const;

    for (const [command, icon, nlsKey] of expected) {
      const entry = pkg.contributes.commands.find(
        (c: any) => c.command === command
      );
      assert.ok(entry, `missing command contribution ${command}`);
      assert.strictEqual(entry.category, "SVN", `${command} category`);
      assert.strictEqual(entry.icon, icon, `${command} icon`);
      assert.strictEqual(entry.title, `%${nlsKey}%`, `${command} title`);
      assert.ok(en[nlsKey], `missing English NLS key ${nlsKey}`);
      assert.ok(zh[nlsKey], `missing Chinese NLS key ${nlsKey}`);
      assert.notStrictEqual(
        zh[nlsKey],
        en[nlsKey],
        `${nlsKey} must be translated`
      );
    }

    // Not reachable from the command palette (Explorer-only entries and the
    // hover link); otherwise they would operate on whatever editor has focus.
    const palette = pkg.contributes.menus.commandPalette as any[];
    for (const [command] of expected) {
      const entry = palette.find((m: any) => m.command === command);
      assert.ok(entry, `missing commandPalette entry for ${command}`);
      assert.strictEqual(
        entry.when,
        "false",
        `${command} must be hidden from the command palette`
      );
    }
  });

  test("contributes Explorer context entries for files and folders", () => {
    const pkg = readJson("package.json");
    const explorer = pkg.contributes.menus["explorer/context"] as any[];
    const expected = [
      "svn.updateExplorer",
      "svn.commitExplorer",
      "svn.openChangeBaseExplorer",
      "svn.showLogForPath"
    ];
    const submenu = explorer.find(item => item.submenu);
    assert.strictEqual(explorer.length, 5);
    assert.strictEqual(submenu.group, "7_modification@4");
    const more = pkg.contributes.menus[submenu.submenu] as any[];
    const patch = more.find(item => item.command === "svn.createPatchExplorer");
    assert.strictEqual(patch.when, submenu.when);
    assert.strictEqual(more.at(-1)?.command, "svn.revertExplorer");
    assert.strictEqual(new Set(more.map(item => item.command)).size, 11);
    const title = pkg.contributes.menus["scm/title"] as any[];
    assert.deepStrictEqual(
      title
        .filter(item => item.group?.startsWith("navigation"))
        .map(item => item.command),
      ["svn.commitWithMessage", "svn.refresh", "svn.pickCommitMessage"]
    );
    for (const menu of [
      "scm/resourceState/context",
      "scm/resourceGroup/context"
    ]) {
      const items = pkg.contributes.menus[menu] as any[];
      assert.ok(
        !items.some(
          item =>
            item.group === "inline" && item.command.startsWith("svn.revert")
        )
      );
      assert.ok(items.some(item => item.command.startsWith("svn.revert")));
    }

    const groups = expected.map((command, index) => {
      const entry = explorer.find((m: any) => m.command === command);
      assert.ok(entry, `missing explorer/context entry for ${command}`);
      assert.strictEqual(entry.group, `7_modification@${index}`);
      assert.strictEqual(
        entry.when,
        "config.svn.enabled && svnOpenRepositoryCount != 0"
      );
      return entry.group;
    });
    assert.strictEqual(new Set(groups).size, expected.length);

    // None of them restricts `when` to a file resource, so folders get them.
    for (const command of expected) {
      const entry = explorer.find((m: any) => m.command === command);
      assert.doesNotMatch(entry.when, /resourceExtname|resourceIsDirectory/);
    }
  });

  test("declares the P0 settings with their manifest defaults", () => {
    const pkg = readJson("package.json");
    const properties = pkg.contributes.configuration.properties;
    const en = readJson("package.nls.json");
    const zh = readJson("package.nls.zh-cn.json");

    const expectations: Array<[string, Record<string, unknown>]> = [
      ["svn.inlineBlame.enabled", { type: "boolean", default: true }],
      ["svn.timeout.local", { type: "number", default: 120000, minimum: 0 }],
      ["svn.timeout.network", { type: "number", default: 300000, minimum: 0 }],
      ["svn.timeout.status", { type: "number", default: 120000, minimum: 0 }],
      ["svn.showUpdateMessage", { type: "boolean", default: true }],
      ["svn.update.ignoreExternals", { type: "boolean", default: true }]
    ];

    for (const [name, expected] of expectations) {
      const property = properties[name];
      assert.ok(property, `missing configuration property ${name}`);
      for (const [key, value] of Object.entries(expected)) {
        assert.strictEqual(
          property[key],
          value,
          `${name}.${key} expected ${String(value)}`
        );
      }
      assert.match(property.description, /^%[^%]+%$/, `${name} description`);
      const nlsKey = property.description.slice(1, -1);
      assert.ok(en[nlsKey], `missing English NLS key ${nlsKey}`);
      assert.ok(zh[nlsKey], `missing Chinese NLS key ${nlsKey}`);
      assert.notStrictEqual(zh[nlsKey], en[nlsKey], `${nlsKey} translated`);
    }
  });

  test("localizes every P0 user-facing string in both bundles", () => {
    const en = readJson("l10n/bundle.l10n.json");
    const zh = readJson("l10n/bundle.l10n.zh-cn.json");
    const keys = [
      "Update and Retry",
      "Update Only",
      "Commit failed because the working copy is out of date. Update first and retry the commit?",
      "Working copy updated. Review your changes and commit again.",
      "Update cancelled.",
      "There are no changes to commit.",
      "No changes to compare with BASE.",
      "No changes to create a patch from.",
      "Patch saved to {0}",
      "{0} is not under version control",
      "Open Revision Changes",
      "No revision info for this line.",
      "No changes in r{0} for this file.",
      "Could not open the changes of r{0}: {1}",
      "No SVN repository found for this file.",
      "Not committed yet",
      "This line has no committed revision yet.",
      "Switch Branch…",
      "Switch Branch… (current revision r{0})",
      "(Switching)",
      "Update Revision",
      "Running",
      "Running: {0}",
      "Running...",
      "Need cleanup",
      "Run cleanup command",
      "Incomplete (Need finish checkout)",
      "Run update to complete",
      "Updating Revision...",
      "Switching branch…",
      "Checking remote updates...",
      "SVN operation timed out. Check your network connection or working copy state.",
      "SVN blame failed: {0}",
      "Already at the earliest revision.",
      "Trace previous revision",
      "Trace from previous revision",
      "No blame info available",
      "Revision",
      "Author",
      "Date",
      "Message",
      "Patch files",
      "All files",
      "Save",
      "Create Patch",
      "Commit message"
    ];
    for (const key of keys) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(en, key),
        `missing English l10n key: ${key}`
      );
      assert.ok(
        Object.prototype.hasOwnProperty.call(zh, key),
        `missing Chinese l10n key: ${key}`
      );
      assert.ok(zh[key], `empty Chinese translation for: ${key}`);
    }
  });
});

interface ITestTargets {
  root: string;
  svn: (...args: string[]) => string;
}

suite("P0 explorer targets against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let target: ITestTargets;

  suiteSetup(async function () {
    this.timeout(90000);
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
    repository = sourceControlManager.getRepository(checkoutDir)!;
    assert.ok(repository, "repository was not opened");

    const cwd = checkoutDir.fsPath;
    const svn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    target = { root: cwd, svn };

    const write = (rel: string, content: string) => {
      const full = path.join(cwd, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return full;
    };

    // Base content: modified file, modified file inside a folder, ignored
    // file, a committed folder, and a file to be moved/renamed.
    write("plain.txt", "plain 1\n");
    write("folder/a.txt", "a 1\n");
    write("folder/b.txt", "b 1\n");
    write("old.txt", "old 1\n");
    write("olddir/inner.txt", "inner 1\n");
    write("olddir/other.txt", "other 1\n");
    write("clean/c.txt", "c 1\n");
    svn("add", "plain.txt", "folder", "old.txt", "olddir", "clean");
    svn("propset", "svn:ignore", "ignored.txt", ".");
    svn("commit", "-m", "initial layout");

    write("plain.txt", "plain 2\n");
    write("folder/a.txt", "a 2\n");
    write("folder/b.txt", "b 2\n");

    // Unversioned file and folder.
    write("unversioned.txt", "u\n");
    write("unvdir/child.txt", "u child\n");

    // Ignored file.
    write("ignored.txt", "ignored\n");

    // File rename.
    svn("move", "old.txt", "renamed.txt");

    // Folder move, then modify a child and add a new one inside the new dir.
    svn("move", "olddir", "newdir");
    write("newdir/inner.txt", "inner 2\n");
    write("newdir/added.txt", "added\n");
    svn("add", "newdir/added.txt");

    // Newly added directory with a file (svn add without committing).
    write("addeddir/sub/file.txt", "added file\n");
    svn("add", "addeddir");
  });

  suiteTeardown(() => {
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  const uriOf = (rel: string) => Uri.file(path.join(target.root, rel));
  const relPaths = (uris: Uri[]) =>
    uris.map(u => path.relative(target.root, u.fsPath).replace(/\\/g, "/"));

  test("resolveCommitTargets: a modified file resolves to itself", async () => {
    const result = await resolveCommitTargets(repository, [uriOf("plain.txt")]);
    assert.deepStrictEqual(
      result.resources.map(r => [path.basename(r.resourceUri.fsPath), r.type]),
      [["plain.txt", Status.MODIFIED]]
    );
    assert.deepStrictEqual(result.unversioned, []);
  });

  test("resolveCommitTargets: a folder expands to every changed child, skipping ignored and unversioned", async () => {
    const result = await resolveCommitTargets(repository, [uriOf("folder")]);
    const byName = new Map(
      result.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r.type
      ])
    );
    assert.strictEqual(byName.get("folder/a.txt"), Status.MODIFIED);
    assert.strictEqual(byName.get("folder/b.txt"), Status.MODIFIED);
    assert.deepStrictEqual(result.unversioned, []);
  });

  test("resolveCommitTargets: unversioned file and folder are reported, ignored is skipped", async () => {
    const fileResult = await resolveCommitTargets(repository, [
      uriOf("unversioned.txt")
    ]);
    assert.deepStrictEqual(fileResult.resources, []);
    assert.deepStrictEqual(relPaths(fileResult.unversioned), [
      "unversioned.txt"
    ]);

    const dirResult = await resolveCommitTargets(repository, [uriOf("unvdir")]);
    assert.deepStrictEqual(dirResult.resources, []);
    assert.deepStrictEqual(relPaths(dirResult.unversioned), ["unvdir"]);

    const ignoredResult = await resolveCommitTargets(repository, [
      uriOf("ignored.txt")
    ]);
    assert.deepStrictEqual(ignoredResult.resources, []);
    assert.deepStrictEqual(ignoredResult.unversioned, []);
  });

  test("resolveCommitTargets: a clean versioned file resolves to nothing", async () => {
    const result = await resolveCommitTargets(repository, [
      uriOf("clean/c.txt")
    ]);
    assert.deepStrictEqual(result.resources, []);
    assert.deepStrictEqual(result.unversioned, []);
  });

  test("resolveCommitTargets: a renamed file carries the old path", async () => {
    const result = await resolveCommitTargets(repository, [
      uriOf("renamed.txt")
    ]);
    assert.deepStrictEqual(
      result.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r.type,
        r.renameResourceUri &&
          path
            .relative(target.root, r.renameResourceUri.fsPath)
            .replace(/\\/g, "/")
      ]),
      [["renamed.txt", Status.ADDED, "old.txt"]]
    );
  });

  test("resolveCommitTargets: a moved folder carries the old path on the added side", async () => {
    const result = await resolveCommitTargets(repository, [uriOf("newdir")]);
    const byRel = new Map(
      result.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r
      ])
    );
    assert.strictEqual(byRel.get("newdir")?.type, Status.ADDED);
    assert.strictEqual(
      byRel.get("newdir")?.renameResourceUri &&
        path
          .relative(target.root, byRel.get("newdir")!.renameResourceUri!.fsPath)
          .replace(/\\/g, "/"),
      "olddir"
    );
    assert.strictEqual(byRel.get("newdir/inner.txt")?.type, Status.MODIFIED);
    assert.strictEqual(byRel.get("newdir/added.txt")?.type, Status.ADDED);
  });

  test("resolveCommitTargets: selecting a path inside a moved folder pulls in the move", async () => {
    const modified = await resolveCommitTargets(repository, [
      uriOf("newdir/inner.txt")
    ]);
    const modifiedRel = new Map(
      modified.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r.type
      ])
    );
    assert.strictEqual(modifiedRel.get("newdir/inner.txt"), Status.MODIFIED);
    assert.strictEqual(modifiedRel.get("newdir"), Status.ADDED);

    const added = await resolveCommitTargets(repository, [
      uriOf("newdir/added.txt")
    ]);
    const addedRel = new Map(
      added.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r.type
      ])
    );
    assert.strictEqual(addedRel.get("newdir/added.txt"), Status.ADDED);
    assert.strictEqual(addedRel.get("newdir"), Status.ADDED);
  });

  test("resolveCommitTargets: an added folder and its added file include ancestors", async () => {
    const result = await resolveCommitTargets(repository, [
      uriOf("addeddir/sub/file.txt")
    ]);
    const rel = new Map(
      result.resources.map(r => [
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/"),
        r.type
      ])
    );
    assert.strictEqual(rel.get("addeddir"), Status.ADDED);
    assert.strictEqual(rel.get("addeddir/sub"), Status.ADDED);
    assert.strictEqual(rel.get("addeddir/sub/file.txt"), Status.ADDED);

    // Selecting the folder itself includes its files too.
    const dirResult = await resolveCommitTargets(repository, [
      uriOf("addeddir")
    ]);
    const dirRel = new Set(
      dirResult.resources.map(r =>
        path.relative(target.root, r.resourceUri.fsPath).replace(/\\/g, "/")
      )
    );
    assert.ok(dirRel.has("addeddir/sub/file.txt"));
  });

  test("resolveVersionedTargets separates versioned, unversioned and ignored", async () => {
    const result = await resolveVersionedTargets(repository, [
      uriOf("plain.txt"),
      uriOf("folder"),
      uriOf("unversioned.txt"),
      uriOf("unvdir"),
      uriOf("ignored.txt")
    ]);
    assert.deepStrictEqual(relPaths(result.versioned), ["plain.txt", "folder"]);
    assert.deepStrictEqual(relPaths(result.unversioned), [
      "unversioned.txt",
      "unvdir"
    ]);
    assert.ok(result.statusByPath, "live status map is returned");
    assert.strictEqual(
      result.statusByPath!.size > 0,
      true,
      "status map is populated"
    );
  });

  test("resolveVersionedTargets falls back to the cached model when the status query fails", async () => {
    const original = repository.getStatusForPaths;
    repository.getStatusForPaths = async () => {
      throw new Error("simulated status failure");
    };
    try {
      const result = await resolveVersionedTargets(repository, [
        uriOf("plain.txt"),
        uriOf("unversioned.txt"),
        uriOf("ignored.txt")
      ]);
      assert.deepStrictEqual(relPaths(result.versioned), ["plain.txt"]);
      assert.deepStrictEqual(relPaths(result.unversioned), ["unversioned.txt"]);
      assert.strictEqual(result.statusByPath, undefined);
    } finally {
      repository.getStatusForPaths = original;
    }
  });

  test("resolveVersionedTargets: a clean committed file is versioned", async () => {
    const result = await resolveVersionedTargets(repository, [
      uriOf("clean/c.txt")
    ]);
    assert.deepStrictEqual(relPaths(result.versioned), ["clean/c.txt"]);
    assert.deepStrictEqual(result.unversioned, []);
  });
});
