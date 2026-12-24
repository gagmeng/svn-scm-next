import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import { commands, l10n, Uri, window } from "vscode";
import { createBlameHover, formatBlameDate } from "../blameHover";
import { SourceControlManager } from "../source_control_manager";
import { Repository } from "../repository";
import * as testUtil from "./testUtil";

/**
 * P0: blame hover (date + message + revision-diff link) and `svn blame --xml`
 * (including `--force` on binary files and local edits without a commit).
 */
suite("P0 blame hover formatting", () => {
  const fileUri = { toString: () => "file:///wc/trunk/a%20b.txt" } as any;

  function commandArgs(markdown: string, command: string): any {
    const pattern = new RegExp(
      `command:${command.replace(/\./g, "\\.")}\\?([^)]+)`
    );
    const match = markdown.match(pattern);
    assert.ok(match, `missing ${command} link in:\n${markdown}`);
    return JSON.parse(decodeURIComponent(match[1]));
  }

  test("formats a valid date and rejects missing/invalid values", () => {
    assert.ok(formatBlameDate("2026-01-15T10:30:00.000000Z"));
    assert.strictEqual(formatBlameDate(undefined), undefined);
    assert.strictEqual(formatBlameDate(""), undefined);
    assert.strictEqual(formatBlameDate("not-a-date"), undefined);
  });

  test("shows revision, author, date, message and all links", () => {
    const md = createBlameHover(
      {
        revision: "42",
        author: "alice",
        date: "2026-01-15T10:30:00.000000Z",
        message: "  fix the parser  "
      },
      { fileUri, includeTraceLinks: true }
    );

    const text = md.value;
    // `appendText` renders plain text with non-breaking spaces so the hover
    // keeps user/commit text as-is and cannot inject markdown.
    const rendered = text.replace(/&nbsp;/g, " ");
    assert.match(rendered, new RegExp(`${l10n.t("Revision")}.*r42`));
    assert.match(rendered, new RegExp(`${l10n.t("Author")}.*alice`));
    assert.match(rendered, new RegExp(`${l10n.t("Date")}`));
    assert.match(rendered, new RegExp(`${l10n.t("Message")}.*fix the parser`));
    assert.ok(!rendered.includes("  fix the parser  "), "message is trimmed");

    const diff = commandArgs(text, "svn.blame.openRevisionDiff");
    assert.strictEqual(diff.revision, "42");
    assert.strictEqual(diff.file, "file:///wc/trunk/a%20b.txt");

    // The trace links carry both the revision and the file URI. Without the
    // file a hover link clicked while another tab is active would trace the
    // wrong file.
    const trace = commandArgs(text, "svn.blame.traceRevision");
    assert.deepStrictEqual(trace, {
      revision: "42",
      file: "file:///wc/trunk/a%20b.txt"
    });
    const prev = commandArgs(text, "svn.blame.tracePreviousRevision");
    assert.deepStrictEqual(prev, {
      revision: "42",
      file: "file:///wc/trunk/a%20b.txt"
    });

    const trusted = md.isTrusted as { enabledCommands: string[] };
    assert.deepStrictEqual(trusted.enabledCommands, [
      "svn.blame.openRevisionDiff",
      "svn.blame.traceRevision",
      "svn.blame.tracePreviousRevision"
    ]);
  });

  test("revision 1 omits the previous-revision link", () => {
    const md = createBlameHover(
      { revision: "1", author: "bob" },
      { fileUri, includeTraceLinks: true }
    );
    assert.match(md.value, /svn\.blame\.openRevisionDiff\?/);
    assert.match(md.value, /svn\.blame\.traceRevision\?/);
    assert.doesNotMatch(md.value, /tracePreviousRevision/);
  });

  test("a line without a commit has no links", () => {
    const md = createBlameHover({ revision: undefined, author: undefined });
    assert.match(md.value, new RegExp(l10n.t("No blame info available")));
    assert.doesNotMatch(md.value, /command:/);
  });

  test("inline/status-bar mode trusts only the revision-diff command", () => {
    const md = createBlameHover(
      { revision: "7", author: "alice", date: "2026-01-15T10:30:00Z" },
      { fileUri, includeTraceLinks: false }
    );
    assert.match(md.value, /svn\.blame\.openRevisionDiff\?/);
    assert.doesNotMatch(md.value, /traceRevision|tracePreviousRevision/);
    const trusted = md.isTrusted as { enabledCommands: string[] };
    assert.deepStrictEqual(trusted.enabledCommands, [
      "svn.blame.openRevisionDiff"
    ]);
  });

  test("survives an author or message with markdown/link syntax", () => {
    const md = createBlameHover(
      {
        revision: "9",
        author: "[x](command:evil.cmd)",
        message: "see [this](command:evil.cmd) and <script>"
      },
      { fileUri }
    );
    // Text fields are appended as text, not raw markdown links.
    const rendered = md.value.replace(/&nbsp;/g, " ");
    assert.ok(
      !rendered.includes("[x](command:evil.cmd)"),
      "author must not become a markdown link"
    );
    assert.ok(
      !rendered.includes("see [this](command:evil.cmd)"),
      "message must not become a markdown link"
    );
    const trusted = md.isTrusted as { enabledCommands: string[] };
    assert.ok(!trusted.enabledCommands.includes("evil.cmd"));
  });
});

suite("P0 blame against a working copy", () => {
  let repoUri: Uri;
  let checkoutDir: Uri;
  let sourceControlManager: SourceControlManager;
  let repository: Repository;
  let initialRevision: string;
  let secondRevision: string;
  let binaryRevision: string;
  let binaryUri: Uri;
  let runSvn: (...args: string[]) => string;

  suiteSetup(async function () {
    this.timeout(60000);
    await testUtil.activeExtension();

    repoUri = await testUtil.createRepoServer();
    await testUtil.createStandardLayout(testUtil.getSvnUrl(repoUri));
    checkoutDir = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(repoUri) + "/trunk"
    );
    const cwd = checkoutDir.fsPath;
    runSvn = (...args: string[]) =>
      execFileSync("svn", args, { cwd, encoding: "utf8" });
    const youngest = () =>
      execFileSync("svnlook", ["youngest", repoUri.fsPath], {
        encoding: "utf8"
      }).trim();

    fs.writeFileSync(path.join(cwd, "blame.txt"), "alpha\nbeta\n");
    runSvn("add", "blame.txt");
    runSvn("commit", "-m", "initial blame file");
    initialRevision = youngest();

    fs.writeFileSync(path.join(cwd, "blame.txt"), "alpha\nbeta changed\n");
    runSvn("commit", "-m", "second line change");
    secondRevision = youngest();

    const binaryPath = path.join(cwd, "binary.bin");
    fs.writeFileSync(
      binaryPath,
      Buffer.from([0x00, 0x01, 0x02, 0x03, 0x0a, 0x41, 0x00, 0xff, 0xfe, 0x00])
    );
    runSvn("add", "binary.bin");
    runSvn("commit", "-m", "binary data");
    binaryRevision = youngest();
    binaryUri = Uri.file(binaryPath);

    sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      checkoutDir
    )) as SourceControlManager;
    await sourceControlManager.tryOpenRepository(cwd);
    repository = sourceControlManager.getRepository(checkoutDir)!;
  });

  suiteTeardown(() => {
    sourceControlManager?.openRepositories.forEach(r => r.dispose());
    testUtil.destroyAllTempPaths();
  });

  test("returns revision, author and date per line", async function () {
    this.timeout(30000);
    const fileUri = Uri.file(path.join(checkoutDir.fsPath, "blame.txt"));
    const blame = await repository.blame(fileUri);

    assert.strictEqual(blame.length, 2);
    assert.strictEqual(blame[0].revision, initialRevision);
    assert.ok(blame[0].author, "author is populated");
    assert.ok(blame[0].date, "date is populated from blame --xml");
    assert.ok(!Number.isNaN(Date.parse(blame[0].date!)));
    assert.strictEqual(blame[1].revision, secondRevision);
    assert.ok(blame[1].author);
    assert.ok(blame[1].date);
  });

  test("a locally modified line has no committed revision", async function () {
    this.timeout(30000);
    const filePath = path.join(checkoutDir.fsPath, "blame.txt");
    fs.writeFileSync(filePath, "alpha local edit\nbeta changed\n");
    try {
      const blame = await repository.blame(Uri.file(filePath));
      assert.strictEqual(blame.length, 2);
      assert.strictEqual(
        blame[0].revision,
        undefined,
        "local edit is not attributed to the previous commit"
      );
      assert.strictEqual(blame[0].author, undefined);
      assert.strictEqual(blame[1].revision, secondRevision);
    } finally {
      fs.writeFileSync(filePath, "alpha\nbeta changed\n");
    }
  });

  test("binary files fall back to blame --force automatically", async function () {
    this.timeout(30000);
    const blame = await repository.blame(binaryUri);
    assert.ok(
      blame.length > 0,
      "blame of a binary file must retry with --force instead of returning []"
    );
    assert.strictEqual(blame[0].revision, binaryRevision);
    assert.ok(blame[0].author);
  });

  test("logRevisions fetches several revisions in one call", async function () {
    this.timeout(30000);
    const entries = await repository.logRevisions(
      [initialRevision, secondRevision, initialRevision, "not-a-revision"],
      repository.getRepositoryRoot()
    );
    const byRevision = new Map(entries.map(entry => [entry.revision, entry]));
    assert.ok(byRevision.has(initialRevision));
    assert.ok(byRevision.has(secondRevision));
    assert.strictEqual(
      byRevision.get(initialRevision)!.msg.trim(),
      "initial blame file"
    );
    assert.strictEqual(
      byRevision.get(secondRevision)!.msg.trim(),
      "second line change"
    );
    assert.strictEqual(
      entries.length,
      2,
      "duplicates/invalid revisions are dropped"
    );
  });

  test("trace commands reject revision 1 with the earliest-revision notice", async function () {
    this.timeout(10000);
    // Exercised through the real BlameProvider instance bound to the
    // registered command; revision "1" returns before any tab is opened.
    const originalInfo = window.showInformationMessage;
    const messages: unknown[] = [];
    window.showInformationMessage = ((message: unknown) => {
      messages.push(message);
      return Promise.resolve(undefined);
    }) as any;
    try {
      const fileUri = Uri.file(path.join(checkoutDir.fsPath, "blame.txt"));
      await commands.executeCommand("svn.blame.traceRevision", {
        revision: "1",
        file: fileUri.toString()
      });
      await commands.executeCommand("svn.blame.tracePreviousRevision", {
        revision: "1",
        file: fileUri.toString()
      });
      assert.deepStrictEqual(messages, [
        l10n.t("Already at the earliest revision."),
        l10n.t("Already at the earliest revision.")
      ]);
    } finally {
      window.showInformationMessage = originalInfo;
    }
  });
});
