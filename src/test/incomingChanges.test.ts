import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  CancellationError,
  commands,
  FilePermission,
  l10n,
  scm,
  Uri,
  workspace
} from "vscode";
import { IFileStatus, Status } from "../common/types";
import { incomingChildren } from "../historyView/incomingChangesProvider";
import { Repository } from "../repository";
import { SourceControlManager } from "../source_control_manager";
import * as testUtil from "./testUtil";

function remote(
  path: string,
  item = Status.MODIFIED,
  props = Status.NONE
): IFileStatus {
  return {
    path,
    status: Status.NORMAL,
    props: Status.NONE,
    wcStatus: { locked: false, switched: false, treeConflicted: false },
    reposStatus: { item, props }
  };
}

suite("Incoming changes – working copy scope", () => {
  test("tree and list use the shortest unique suffix and keep equal relative paths separate", () => {
    const copies = ["a/lib/trunk", "b/lib/trunk", "c/trunk", "other"].map(
      workspaceRoot => ({
        workspaceRoot: path.resolve(workspaceRoot),
        remoteCheck: { kind: "checked" } as const,
        remotePollingEnabled: true,
        remoteChangedFiles: 1,
        remoteChangeStatuses: [remote("src/same.txt")]
      })
    );
    assert.deepStrictEqual(
      incomingChildren([copies[0]], true).map(node => node.label),
      ["src"]
    );
    assert.deepStrictEqual(
      incomingChildren([copies[0]], false).map(node => node.label),
      ["same.txt"]
    );
    for (const tree of [true, false]) {
      const groups = incomingChildren(copies, tree);
      assert.deepStrictEqual(
        groups.map(node => node.label),
        ["a/lib/trunk", "b/lib/trunk", "c/trunk", "other"]
      );
      const ids = new Set<string>();
      for (const [i, group] of groups.entries()) {
        assert.strictEqual(group.resourceUri, undefined);
        const children = incomingChildren(copies, tree, group);
        assert.strictEqual(children.length, 1);
        const leaves = tree
          ? incomingChildren(copies, tree, children[0])
          : children;
        assert.strictEqual(leaves.length, 1);
        const [leaf] = leaves;
        const uri = Uri.file(
          path.join(copies[i].workspaceRoot, "src", "same.txt")
        );
        assert.strictEqual(leaf.resourceUri?.toString(), uri.toString());
        assert.strictEqual(
          leaf.command?.arguments?.[0].resourceUri.toString(),
          uri.toString()
        );
        assert.strictEqual(leaf.description, tree ? undefined : "src");
        ids.add(leaf.id!);
      }
      assert.strictEqual(ids.size, copies.length);
      assert.deepStrictEqual(
        incomingChildren(copies.slice(1), tree, groups[0]),
        []
      );
    }
  });

  test("an empty list is not shown as a successful scan until checked", () => {
    const copy = {
      workspaceRoot: path.resolve("trunk"),
      remoteChangedFiles: 0,
      remoteChangeStatuses: [],
      remotePollingEnabled: true
    };
    const unchecked = { ...copy, remoteCheck: { kind: "unchecked" } as const };
    const [first] = incomingChildren([unchecked], true);
    const [disabled] = incomingChildren(
      [{ ...unchecked, remotePollingEnabled: false }],
      true
    );
    const [clean] = incomingChildren(
      [{ ...copy, remoteCheck: { kind: "checked" } }],
      true
    );
    assert.strictEqual(first.label, l10n.t("Remote changes not checked yet"));
    assert.strictEqual(
      disabled.label,
      l10n.t("Automatic remote checks disabled")
    );
    assert.deepStrictEqual(disabled.command?.arguments, [copy.workspaceRoot]);
    assert.strictEqual(clean.label, l10n.t("No remote changes"));
  });
});

suite("Incoming changes – remote scans and selected updates", () => {
  let manager: SourceControlManager;
  const copies: Repository[] = [];

  suiteSetup(async function () {
    this.timeout(90000);
    await testUtil.activeExtension();
    const url = testUtil.getSvnUrl(await testUtil.createRepoServer());
    const peer = (await testUtil.createRepoCheckout(url)).fsPath;
    fs.mkdirSync(path.join(peer, "src"));
    const file = path.join(peer, "src", "same.txt");
    fs.writeFileSync(file, "old");
    execFileSync("svn", ["add", "src"], { cwd: peer });
    execFileSync("svn", ["commit", "-m", "initial"], { cwd: peer });
    const root = testUtil.newTempDir("svn_incoming_");
    manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager"
    );
    for (const name of ["left", "right"]) {
      const dir = path.join(root, name, "trunk");
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("svn", ["checkout", url, dir], { cwd: root });
      await manager.tryOpenRepository(dir);
      const copy = manager.getRepository(Uri.file(dir));
      assert.ok(copy);
      // No background polls or global setting changes in this fixture.
      Object.defineProperty(copy, "remotePollingEnabled", { value: false });
      copies.push(copy);
    }
    fs.writeFileSync(file, "remote edit");
    execFileSync("svn", ["commit", "-m", "remote edit"], { cwd: peer });
  });

  suiteTeardown(() => {
    for (const repo of copies) manager.close(repo);
    testUtil.destroyAllTempPaths();
  });

  test("manual refresh with polling off, then update only the selected working copy", async function () {
    this.timeout(60000);
    for (const repo of copies) {
      await commands.executeCommand("svn.refreshRemoteChanges", repo);
      assert.strictEqual(repo.remoteChangedFiles, 1);
    }
    const rows = incomingChildren(copies, false).map(
      group => incomingChildren(copies, false, group)[0]
    );
    await commands.executeCommand("svn.treeview.pullIncomingChange", rows[0], [
      rows[1],
      rows[1]
    ]);
    assert.deepStrictEqual(
      rows.map(row => fs.readFileSync(row.resourceUri!.fsPath, "utf8")),
      ["old", "remote edit"]
    );
    assert.deepStrictEqual(
      copies.map(repo => repo.remoteChangedFiles),
      [1, 0]
    );
  });

  test("目录属性可单独预览和更新，切换分支后旧行不再生效", async function () {
    this.timeout(60000);
    const url = testUtil.getSvnUrl(await testUtil.createRepoServer());
    await testUtil.createStandardLayout(url);
    const peer = (await testUtil.createRepoCheckout(url + "/trunk")).fsPath;
    const svn = (...args: string[]) => execFileSync("svn", args, { cwd: peer });
    fs.writeFileSync(path.join(peer, "a"), "old");
    fs.writeFileSync(path.join(peer, "b"), "old");
    svn("add", "a", "b");
    svn("commit", "-m", "initial");
    svn("copy", url + "/trunk", url + "/branches/alt", "-m", "branch");
    const checkout = await testUtil.createRepoCheckout(url + "/trunk");
    await manager.tryOpenRepository(checkout.fsPath);
    const repo = manager.getRepository(checkout)!;
    Object.defineProperty(repo, "remotePollingEnabled", { value: false });
    const local = (name: string) => path.join(checkout.fsPath, name);
    const row = (name: string) =>
      incomingChildren([repo], false).find(
        item => item.resourceUri?.fsPath === local(name)
      )!;
    try {
      svn("update");
      svn("propset", "svn:ignore", "*.remote", ".");
      fs.writeFileSync(path.join(peer, "a"), "remote-a");
      fs.writeFileSync(path.join(peer, "b"), "remote-b");
      fs.mkdirSync(path.join(peer, "added"));
      fs.writeFileSync(path.join(peer, "added/one"), "one");
      fs.writeFileSync(path.join(peer, "added/two"), "two");
      svn("add", "added");
      svn("commit", "-m", "incoming");
      await repo.refreshRemoteChangesNow();
      const root = row(".");
      assert.ok(root?.command);
      assert.strictEqual(root.description, l10n.t("Properties modified"));
      await commands.executeCommand(
        root.command.command,
        ...root.command.arguments!
      );
      const preview = workspace.textDocuments.find(
        doc =>
          doc.uri.scheme === "tempsvnfs" &&
          doc.uri.path.includes("doc-incoming-") &&
          doc.getText().includes("*.remote")
      );
      assert.ok(preview);
      assert.strictEqual(
        (await workspace.fs.stat(preview.uri)).permissions,
        FilePermission.Readonly
      );
      assert.doesNotMatch(preview.getText(), /remote-a|remote-b/);
      await commands.executeCommand("svn.treeview.pullIncomingChange", root, [
        root,
        row("a"),
        row("added/one")
      ]);
      assert.match(
        (await repo.propgetOptional("svn:ignore", local(".")))!,
        /\*\.remote/
      );
      assert.strictEqual(fs.readFileSync(local("a"), "utf8"), "remote-a");
      assert.strictEqual(fs.readFileSync(local("b"), "utf8"), "old");
      assert.strictEqual(fs.readFileSync(local("added/one"), "utf8"), "one");
      assert.ok(!fs.existsSync(local("added/two")));
      const stale = row("b");
      assert.ok(stale);
      await repo.switchBranch("branches/alt");
      assert.strictEqual(repo.remoteCheck.kind, "unchecked");
      assert.strictEqual(repo.remoteChangedFiles, 0);
      let updated = false;
      repo.updateRevision = async () => {
        updated = true;
        return "";
      };
      await commands.executeCommand("svn.treeview.pullIncomingChange", stale);
      assert.strictEqual(updated, false);
    } finally {
      manager.close(repo);
    }
  });

  test("关闭工作副本后，迟到的远端扫描不会发布新列表或继续读取分支", async () => {
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(await testUtil.createRepoServer())
    );
    await manager.tryOpenRepository(checkout.fsPath);
    const repo = manager.getRepository(checkout)!;
    Object.defineProperty(repo, "remotePollingEnabled", { value: false });
    const previous = repo.remoteCheck;
    const snapshot = repo.remoteChangeStatuses;
    let scans = 0;
    repo.repository.getStatus = async () => {
      scans++;
      manager.close(repo);
      return [remote("late.txt")];
    };
    try {
      await repo.refreshRemoteChangesNow();
      assert.strictEqual(scans, 1);
      assert.strictEqual(repo.remoteCheck, previous);
      assert.strictEqual(repo.remoteChangeStatuses, snapshot);
      assert.strictEqual(manager.getRepository(checkout), null);
    } finally {
      manager.close(repo);
    }
  });

  test("工作副本关闭后，排队的第二次远端扫描不再发出检查中事件", async () => {
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(await testUtil.createRepoServer())
    );
    await manager.tryOpenRepository(checkout.fsPath);
    const repo = manager.getRepository(checkout)!;
    Object.defineProperty(repo, "remotePollingEnabled", { value: false });
    const states: string[] = [];
    const previous = repo.remoteCheck;
    const listener = repo.onDidChangeRemoteCheck(() =>
      states.push(repo.remoteCheck.kind)
    );
    let scans = 0;
    repo.repository.getStatus = async () => {
      scans++;
      manager.close(repo);
      return [];
    };
    try {
      await Promise.all([
        repo.updateModelState(true),
        repo.updateModelState(true)
      ]);
      assert.equal(scans, 1);
      assert.deepStrictEqual(states, ["checking"]);
      assert.strictEqual(repo.remoteCheck, previous);
    } finally {
      listener.dispose();
      manager.close(repo);
    }
  });

  test("宿主拒绝历史 API 时仍能打开工作副本，关闭后历史提供者停止工作", async () => {
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(await testUtil.createRepoServer())
    );
    const create = scm.createSourceControl;
    let rejected = false;
    scm.createSourceControl = (...args) => {
      const control = create.call(scm, ...args);
      Object.defineProperty(control, "historyProvider", {
        set() {
          rejected = true;
          throw new Error("scmHistoryProvider unavailable");
        }
      });
      return control;
    };
    try {
      await manager.tryOpenRepository(checkout.fsPath);
    } finally {
      scm.createSourceControl = create;
    }
    const repo = manager.getRepository(checkout)!;
    assert.ok(repo);
    manager.close(repo);
    assert.ok(rejected);
    let reads = 0;
    repo.repository.getMaxRevision = async () => {
      reads++;
      return "999";
    };
    await repo.historyProvider!.updateRefs();
    assert.strictEqual(reads, 0);
  });

  test("关闭工作副本时，等待修订号的历史刷新不再查询分支或发布引用", async () => {
    const checkout = await testUtil.createRepoCheckout(
      testUtil.getSvnUrl(await testUtil.createRepoServer())
    );
    await manager.tryOpenRepository(checkout.fsPath);
    const repo = manager.getRepository(checkout)!;
    const history = repo.historyProvider!;
    let requests = 0;
    let events = 0;
    const listener = history.onDidChangeHistoryItemRefs(() => events++);
    repo.repository.getMaxRevision = async () => {
      manager.close(repo);
      return "999";
    };
    repo.repository.getInfo = async () => {
      requests++;
      return repo.svnInfo;
    };
    try {
      await history.updateRefs();
      assert.strictEqual(requests, 0);
      assert.strictEqual(events, 0);
      assert.notStrictEqual(history.currentHistoryItemRef?.revision, "999");
    } finally {
      listener.dispose();
      manager.close(repo);
    }
  });

  test("failed scan preserves the last snapshot across local status and cancellation; retry is scoped", async function () {
    this.timeout(60000);
    const [repo, other] = copies;
    const original = repo.repository.getStatus;
    let otherScans = 0;
    const watcher = other.onDidChangeRemoteCheck(() => otherScans++);
    const states: string[] = [];
    const listener = repo.onDidChangeRemoteCheck(() =>
      states.push(repo.remoteCheck.kind)
    );
    try {
      const entries = [
        remote("src/same.txt"),
        remote("./src/same.txt"),
        remote("properties", Status.NONE, Status.MODIFIED),
        remote("../outside"),
        remote("locked", Status.NORMAL)
      ];
      let failure: Error | undefined;
      repo.repository.getStatus = async options => {
        if (!options.checkRemoteChanges)
          return original.call(repo.repository, options);
        if (failure) throw failure;
        return entries;
      };
      await repo.updateModelState(true);
      assert.strictEqual(repo.remoteChangedFiles, 2);
      const snapshot = repo.remoteChangeStatuses;
      failure = new Error("offline");
      await Promise.all([
        repo.updateModelState(),
        assert.rejects(repo.updateModelState(true), /offline/),
        repo.updateModelState()
      ]);
      assert.deepStrictEqual(states, [
        "checking",
        "checked",
        "checking",
        "failed"
      ]);
      assert.strictEqual(repo.remoteChangeStatuses, snapshot);
      const [group] = incomingChildren(copies, false);
      const [retry, ...stale] = incomingChildren(copies, false, group);
      assert.strictEqual(retry.contextValue, "incomingScanError");
      assert.match(String(retry.tooltip), /offline/);
      assert.deepStrictEqual(
        stale.map(row => row.label),
        ["same.txt", "properties"]
      );
      assert.deepStrictEqual(retry.command?.arguments, [repo.workspaceRoot]);
      const previous = repo.remoteCheck;
      failure = new CancellationError();
      await assert.rejects(repo.updateModelState(true), CancellationError);
      assert.strictEqual(repo.remoteCheck, previous);
      failure = undefined;
      entries.length = 0;
      await commands.executeCommand(
        retry.command!.command,
        ...retry.command!.arguments!
      );
      assert.strictEqual(otherScans, 0);
      assert.strictEqual(repo.remoteCheck.kind, "checked");
      assert.strictEqual(repo.remoteChangedFiles, 0);
      assert.strictEqual(
        incomingChildren([repo], false)[0].contextValue,
        "incomingScanState"
      );
    } finally {
      repo.repository.getStatus = original;
      listener.dispose();
      watcher.dispose();
    }
  });
});
