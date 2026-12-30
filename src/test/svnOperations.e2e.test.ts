import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "original-fs";
import * as path from "path";
import {
  CancellationError,
  commands,
  EventEmitter,
  l10n,
  MessageItem,
  MessageOptions,
  QuickPickItem,
  QuickPickOptions,
  Uri,
  window,
  workspace
} from "vscode";
import { matchesWorkingCopyPatch } from "../commands/applyPatch";
import { Status, SvnUriAction } from "../common/types";
import { configuration } from "../helpers/configuration";
import { LogTreeItemKind, SvnPath } from "../historyView/common";
import { LogPageStorage } from "../historyView/logPageStorage";
import { LogTableController } from "../historyView/logTableController";
import { RepoLogProvider } from "../historyView/repoLogProvider";
import { Repository } from "../repository";
import { Resource } from "../resource";
import { SourceControlManager } from "../source_control_manager";
import { svnErrorCodes } from "../svn";
import SvnError from "../svnError";
import { toSvnUri } from "../uri";
import { iconv } from "../vscodeModules";
import * as testUtil from "./testUtil";

suite("SVN 命令回归：目录属性、补丁、日志与更新", function () {
  this.timeout(60000);
  this.retries(0);
  let manager: SourceControlManager;
  let repository: Repository;
  let wc: Uri;
  let peer: Uri;
  let url: string;
  const file = (name: string) => Uri.file(path.join(wc.fsPath, name));
  const svn = (dir: Uri, ...args: string[]) =>
    execFileSync("svn", args, { cwd: dir.fsPath });
  const notes: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const cli: string[] = [];
  const record = (line: string) => cli.push(line.trim());
  const ui = {
    showInformationMessage: window.showInformationMessage,
    showWarningMessage: window.showWarningMessage,
    showErrorMessage: window.showErrorMessage,
    showInputBox: window.showInputBox,
    showQuickPick: window.showQuickPick,
    showOpenDialog: window.showOpenDialog
  };

  suiteSetup(async () => {
    await testUtil.activeExtension();
    url = testUtil.getSvnUrl(await testUtil.createRepoServer());
    const seed = testUtil.newTempDir("svn_commands_");
    fs.mkdirSync(path.join(seed, "props"));
    fs.mkdirSync(path.join(seed, "history folder"));
    fs.writeFileSync(path.join(seed, "history folder", "one @#.txt"), "r1\n");
    for (const name of [
      "a",
      "b",
      "append",
      "replace",
      "merge",
      "merge-u",
      "merge-g",
      "gone.txt",
      "reviewed",
      "unselected"
    ]) {
      fs.writeFileSync(
        path.join(seed, name),
        "one\ntwo\nthree\nfour\nfive\nsix\n"
      );
    }
    for (const name of ["partial", "conflict"]) {
      fs.writeFileSync(
        path.join(seed, name),
        "first\n1\n2\n3\n4\n5\n6\n7\n8\n9\nlast\n"
      );
    }
    await testUtil.importToRepoServer(url, seed, "initial");
    wc = await testUtil.createRepoCheckout(url);
    peer = await testUtil.createRepoCheckout(url);
    for (const name of ["a", "b", "new"]) {
      fs.appendFileSync(path.join(peer.fsPath, name), `remote-${name}\n`);
    }
    fs.writeFileSync(path.join(peer.fsPath, "-item"), "selected\n");
    svn(peer, "add", "new", "./-item");
    svn(peer, "commit", "-m", "unrelated to history folder");
    manager = await commands.executeCommand<SourceControlManager>(
      "svn.getSourceControlManager",
      wc
    );
    await manager.tryOpenRepository(wc.fsPath);
    repository = manager.getRepository(wc)!;
    assert.ok(repository);
    manager.svn.onOutput.on("log", record);
  });

  suiteTeardown(() => {
    manager?.svn.onOutput.off("log", record);
    if (repository) manager.close(repository);
    testUtil.destroyAllTempPaths();
  });

  setup(() => {
    cli.length = notes.length = warnings.length = errors.length = 0;
    window.showInformationMessage = (async (
      message: string,
      ...args: unknown[]
    ) => {
      notes.push(message);
      if (args.includes(l10n.t("Apply"))) return l10n.t("Apply");
      return undefined;
    }) as typeof window.showInformationMessage;
    window.showWarningMessage = async (message: string) => {
      warnings.push(message);
      return undefined;
    };
    window.showErrorMessage = async (message: string) => {
      errors.push(message);
      return undefined;
    };
  });

  teardown(() => {
    Object.assign(window, ui);
    assert.deepStrictEqual(errors, []);
  });

  const counts = (add: number, remove: number, keep: number) =>
    l10n.t("Add: {0} · Remove: {1} · Keep: {2}", add, remove, keep);

  async function edit(
    property: "ignore" | "externals",
    steps: ("add" | "remove" | "save" | number[] | undefined)[],
    ...answers: string[]
  ) {
    const labels = {
      add:
        property === "ignore"
          ? l10n.t("Add new pattern…")
          : l10n.t("Add new external…"),
      remove: l10n.t("Remove entries…"),
      save: l10n.t("Save")
    };
    const trace: string[] = [];
    const start = cli.length;
    window.showQuickPick = (async (
      items: QuickPickItem[],
      options: QuickPickOptions
    ) => {
      assert.ok(steps.length, "unexpected picker");
      assert.ok(
        !cli.slice(start).some(line => /svn prop(set|del) /.test(line))
      );
      const step = steps.shift();
      if (options.canPickMany) {
        assert.strictEqual(trace.at(-1), "remove");
        assert.ok(step === undefined || Array.isArray(step));
        return step?.map(i => items[i]);
      }
      assert.ok(!Array.isArray(step));
      const save = items.find(item => item.label === labels.save);
      if (save) {
        assert.ok(save.detail);
        trace.push(save.detail);
      } else {
        assert.deepStrictEqual(
          items.map(item => item.label),
          [labels.add, labels.remove]
        );
      }
      if (!step) return;
      trace.push(step);
      const action = items.find(item => item.label === labels[step]);
      assert.ok(action);
      return action;
    }) as unknown as typeof window.showQuickPick;
    window.showInputBox = async () => {
      trace.push("input");
      return answers.shift();
    };
    await commands.executeCommand(
      property === "ignore" ? "svn.editIgnores" : "svn.editExternals",
      file("props")
    );
    assert.deepStrictEqual(steps, []);
    assert.deepStrictEqual(answers, []);
    return trace;
  }

  function property(name: string) {
    return svn(wc, "propget", "--strict", `svn:${name}`, "props")
      .toString()
      .replace(/\r\n/g, "\n");
  }

  test("空属性直接输入，保存前显示计数；取消、空选和重复添加不写入", async () => {
    assert.deepStrictEqual(await edit("ignore", []), ["input"]);
    assert.deepStrictEqual(await edit("externals", [], "deps/a"), [
      "input",
      "input"
    ]);
    await edit("ignore", [undefined], "*.tmp");
    assert.ok(!cli.some(line => /svn prop(set|del) /.test(line)));
    assert.deepStrictEqual(await edit("ignore", ["save"], "*.tmp"), [
      "input",
      counts(1, 0, 0),
      "save"
    ]);
    await edit("externals", ["save"], "deps/a b", "-r1 ^/history%20folder");
    assert.strictEqual(property("ignore"), "*.tmp\n");
    assert.strictEqual(
      property("externals"),
      '-r1 ^/history%20folder "deps/a b"\n'
    );
    cli.length = 0;
    await edit("ignore", ["add"], "*.tmp");
    await edit("ignore", ["remove", []]);
    await edit("externals", ["remove", [0], "add"], "deps/new");
    assert.ok(!cli.some(line => /svn prop(set|del) /.test(line)));
    assert.deepStrictEqual(await edit("ignore", ["remove", [0], "save"]), [
      "remove",
      counts(0, 1, 0),
      "save"
    ]);
    assert.strictEqual(
      await repository.propgetOptional("svn:ignore", file("props").fsPath),
      undefined
    );
  });

  test("可多次暂存新增和移除；取消丢弃草稿，保存只写一次净变化", async () => {
    const before = "*.a\n*.b\n*.c\n";
    await repository.propset("svn:ignore", before, file("props").fsPath);
    cli.length = 0;
    await edit("ignore", ["add", "remove", undefined], "*.d");
    await edit("ignore", ["remove", [1], "add", undefined], "*.d");
    await edit("ignore", ["add", "remove", [3]], "*.d");
    assert.strictEqual(property("ignore"), before);
    assert.ok(!cli.some(line => /svn prop(set|del) /.test(line)));
    const trace = await edit(
      "ignore",
      ["remove", [1], "add", "add", "remove", [0, 2], "save"],
      "*.d",
      "*.e"
    );
    assert.deepStrictEqual(trace, [
      "remove",
      counts(0, 1, 2),
      "add",
      "input",
      counts(1, 1, 2),
      "add",
      "input",
      counts(2, 1, 2),
      "remove",
      counts(1, 2, 1),
      "save"
    ]);
    assert.strictEqual(property("ignore"), "*.c\n*.e\n");
    assert.strictEqual(
      cli.filter(line => /svn prop(set|del) /.test(line)).length,
      1
    );
  });

  test("外链只删选中的原始行，保留同修订号、同 URL、注释和空行", async () => {
    const dir = file("props").fsPath;
    const keep = "-r42 ^/vendor/b deps/b\n# keep\n\n^/vendor/a deps/c\n";
    await repository.propset(
      "svn:externals",
      "-r42 ^/vendor/a deps/a\n" + keep + "^/vendor/a deps/d\n",
      dir
    );
    assert.deepStrictEqual(
      await edit("externals", ["remove", [0, 3], "save"]),
      ["remove", counts(0, 2, 2), "save"]
    );
    assert.strictEqual(property("externals"), keep);
    assert.ok(!cli.some(line => line.includes("svn propdel")));
  });

  test("新旧外链语法混用：保留旧条目，明确删光后才移除属性", async () => {
    const dir = file("props").fsPath;
    const legacy = `legacy ${url}/vendor/lib`;
    await repository.propset(
      "svn:externals",
      `${legacy}\n^/vendor/lib current\n`,
      dir
    );
    await edit("externals", ["remove", [1], "save"]);
    assert.strictEqual(property("externals"), `${legacy}\n`);
    await edit("externals", ["remove", [0], "save"]);
    assert.strictEqual(
      await repository.propgetOptional("svn:externals", dir),
      undefined
    );
    assert.strictEqual(
      cli.filter(line => line.includes("svn propdel svn:externals")).length,
      1
    );
  });

  test("忽略规则与新增按钮同名，且有重复行时仍只删一行", async () => {
    const label = l10n.t("Add new pattern…");
    await repository.propset(
      "svn:ignore",
      `${label}\n*.a\n*.a\n`,
      file("props").fsPath
    );
    await edit("ignore", ["remove", [0, 1], "save"]);
    assert.strictEqual(property("ignore"), "*.a\n");
  });

  test("保存前属性被其他操作修改时保留最新条目，不按旧草稿删掉整个属性", async () => {
    svn(wc, "propset", "svn:ignore", "*.initial", "props");
    const read = repository.propgetOptional;
    let reads = 0;
    repository.propgetOptional = async (...args) => {
      const value = await read.apply(repository, args);
      if (++reads === 1) svn(wc, "propset", "svn:ignore", "*.latest", "props");
      return value;
    };
    try {
      await edit("ignore", ["remove", [0], "save"]);
      assert.strictEqual(property("ignore").trim(), "*.latest");
      assert.strictEqual(warnings.length, 1);
      assert.ok(!cli.some(line => /svn prop(set|del) /.test(line)));
    } finally {
      repository.propgetOptional = read;
    }
  });

  function captureConfirmation(accept = false) {
    const prompts: { message: string; detail?: string; action: string }[] = [];
    window.showWarningMessage = (async (
      message: string,
      options: MessageOptions,
      action: MessageItem,
      cancel: MessageItem
    ) => {
      assert.ok(options.modal);
      assert.ok(cancel.isCloseAffordance);
      assert.strictEqual(cancel.title, l10n.t("Cancel"));
      prompts.push({ message, detail: options.detail, action: action.title });
      return accept ? action : cancel;
    }) as typeof window.showWarningMessage;
    return prompts;
  }

  test("目录还原先选深度，取消任一步均不落盘，确认后只执行一次", async () => {
    const dir = file("history folder");
    const target = file("history folder/one @#.txt");
    const revert = () =>
      commands.executeCommand("svn.revertExplorer", dir, [dir, dir]);
    fs.writeFileSync(target.fsPath, "local");
    const cancelled = captureConfirmation();
    window.showQuickPick = async () => undefined;
    await revert();
    assert.strictEqual(cancelled.length, 0);
    window.showQuickPick = (async (items: QuickPickItem[]) =>
      items.find(
        item => item.label === "infinity"
      )) as unknown as typeof window.showQuickPick;
    await revert();
    assert.strictEqual(cancelled.length, 1);
    assert.strictEqual(cancelled[0].action, l10n.t("Revert local changes"));
    assert.ok(cancelled[0].message.includes(l10n.t("{0} folder(s)", 1)));
    assert.ok(cancelled[0].detail?.includes("infinity"));
    assert.ok(
      cancelled[0].detail?.includes(dir.fsPath.split(path.sep).at(-1)!)
    );
    assert.strictEqual(fs.readFileSync(target.fsPath, "utf8"), "local");
    assert.ok(!cli.some(line => line.includes("svn revert ")));
    const confirmed = captureConfirmation(true);
    await revert();
    assert.deepStrictEqual(confirmed, cancelled);
    assert.strictEqual(
      cli.filter(line => line.includes("svn revert --depth infinity")).length,
      1
    );
    assert.strictEqual(fs.readFileSync(target.fsPath, "utf8"), "r1\n");
  });

  test("取消删除未版本化目录时保留其内容，混选不包含受控文件", async () => {
    const folder = file("unversioned");
    fs.mkdirSync(folder.fsPath);
    const child = path.join(folder.fsPath, "local.txt");
    fs.writeFileSync(child, "keep");
    const prompts = captureConfirmation();
    await commands.executeCommand(
      "svn.deleteUnversioned",
      new Resource(folder, Status.UNVERSIONED),
      new Resource(file("a"), Status.MODIFIED)
    );
    assert.strictEqual(prompts.length, 1);
    assert.strictEqual(
      prompts[0].message,
      l10n.t(
        "Delete {0} selected item(s), including {1} folder(s) with all their contents? This cannot be undone.",
        1,
        1
      )
    );
    assert.strictEqual(
      prompts[0].action,
      l10n.t("Delete selected unversioned items")
    );
    assert.strictEqual(fs.readFileSync(child, "utf8"), "keep");
  });

  test("确认删除期间变为受控文件或目录时不再删除，其余未版本化文件正常删除", async () => {
    const paths = ["scheduled", "was-file", "still-unversioned"].map(file);
    for (const uri of paths) fs.writeFileSync(uri.fsPath, "keep");
    window.showWarningMessage = (async (
      message: string,
      options?: MessageOptions,
      action?: MessageItem
    ) => {
      if (!options?.modal) {
        warnings.push(message);
        return;
      }
      svn(wc, "add", "scheduled");
      fs.renameSync(paths[1].fsPath, file("moved").fsPath);
      fs.mkdirSync(paths[1].fsPath);
      fs.writeFileSync(file("was-file/child").fsPath, "keep");
      return action;
    }) as typeof window.showWarningMessage;
    await commands.executeCommand(
      "svn.deleteUnversioned",
      ...paths.map(uri => new Resource(uri, Status.UNVERSIONED))
    );
    assert.strictEqual(fs.readFileSync(paths[0].fsPath, "utf8"), "keep");
    assert.strictEqual(
      fs.readFileSync(file("was-file/child").fsPath, "utf8"),
      "keep"
    );
    assert.ok(!fs.existsSync(paths[2].fsPath));
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /scheduled/);
    assert.match(warnings[0], /was-file/);
  });

  test("撤销修订说明只创建本地反向变更，取消不执行合并", async () => {
    const prompts = captureConfirmation();
    const key = repository.branchRoot.toString(true);
    const provider: RepoLogProvider = Object.assign(
      Object.create(RepoLogProvider.prototype),
      {
        sourceControlManager: manager,
        logCache: new Map([
          [key, { repo: repository, svnTarget: repository.branchRoot }]
        ])
      }
    );
    await provider.revertRevisionCmd({
      kind: LogTreeItemKind.Commit,
      data: { revision: "2", msg: "", author: "", date: "", paths: [] },
      parent: { kind: LogTreeItemKind.Repo, data: new SvnPath(key) }
    });
    assert.strictEqual(prompts.length, 1);
    assert.strictEqual(
      prompts[0].action,
      l10n.t("Apply reverse changes locally")
    );
    assert.ok(prompts[0].message.includes(repository.workspaceRoot));
    assert.ok(!cli.some(line => line.includes("svn merge ")));
  });

  function patchFor(name: string, content: Buffer) {
    fs.writeFileSync(path.join(peer.fsPath, name), content);
    const patch = svn(peer, "diff", "--internal-diff", name);
    const output = Uri.file(path.join(peer.fsPath, `${name}.diff`));
    fs.writeFileSync(output.fsPath, patch);
    window.showOpenDialog = async () => [output];
    return patch;
  }

  for (const name of ["append", "replace"]) {
    test(`${name}：重复应用时只写一次，保留原始字节`, async () => {
      const original = fs.readFileSync(file(name).fsPath, "utf8");
      const expected = Buffer.from(
        iconv.encode(
          name === "append"
            ? original + "追加内容\n"
            : original.replace("two", "变更"),
          "gbk"
        )
      );
      patchFor(name, expected);
      await commands.executeCommand("svn.applyPatch", wc);
      assert.deepStrictEqual(fs.readFileSync(file(name).fsPath), expected);
      assert.deepStrictEqual(warnings, []);
      assert.ok(!cli.some(line => line.includes("svn diff ")));
      await commands.executeCommand("svn.applyPatch", wc);
      assert.deepStrictEqual(fs.readFileSync(file(name).fsPath), expected);
      assert.ok(
        notes.includes(l10n.t("Patch has already been applied; nothing to do."))
      );
      assert.strictEqual(
        cli.filter(
          line => line.includes("svn patch ") && !line.includes("--dry-run")
        ).length,
        1
      );
    });
  }

  test("已有其他本地修改的首次合并不能被当成重放，取消确认不落盘", async () => {
    const target = file("merge").fsPath;
    const original = fs.readFileSync(target, "utf8");
    const local = original.replace("one", "local");
    fs.writeFileSync(target, local);
    patchFor("merge", Buffer.from(original + "added\n"));
    await commands.executeCommand("svn.applyPatch", wc);
    assert.strictEqual(fs.readFileSync(target, "utf8"), local);
    assert.deepStrictEqual(warnings, [
      l10n.t(
        "Some changes may already be present. Applying again could duplicate content. Review these files before continuing: {0}",
        "merge"
      )
    ]);
    window.showWarningMessage = (async (_: string, ...args: unknown[]) =>
      args.find(
        arg => arg === l10n.t("Apply Anyway")
      )) as typeof window.showWarningMessage;
    await commands.executeCommand("svn.applyPatch", wc);
    assert.strictEqual(fs.readFileSync(target, "utf8"), local + "added\n");
  });

  for (const status of ["U", "G"]) {
    test(`预检 ${status}：目标有本地修改时必须确认，完整重放不写入`, async () => {
      const name = `merge-${status.toLowerCase()}`;
      const target = file(name).fsPath;
      const original = fs.readFileSync(target, "utf8");
      const local = original.replace("one", "local");
      const patched = original + "added\n";
      fs.writeFileSync(target, local);
      patchFor(name, Buffer.from(patched));
      const apply = repository.applyPatch;
      let writes = 0;
      repository.applyPatch = async (_file, dryRun) => {
        if (dryRun) return `${status}         ${name}`;
        writes++;
        return `${status}         ${name}`;
      };
      try {
        await commands.executeCommand("svn.applyPatch", wc);
        assert.strictEqual(writes, 0);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes(name));
        assert.deepStrictEqual(notes, []);
        fs.writeFileSync(target, patched);
        await commands.executeCommand("svn.applyPatch", wc);
        assert.strictEqual(writes, 0);
        assert.strictEqual(warnings.length, 1);
        assert.deepStrictEqual(notes, [
          l10n.t("Patch has already been applied; nothing to do.")
        ]);
      } finally {
        repository.applyPatch = apply;
      }
    });
  }

  test("预检 U：状态查询失败时不能默认目标干净", async () => {
    patchFor("unselected", Buffer.from("changed\n"));
    const apply = repository.applyPatch;
    const status = repository.getStatusForPaths;
    let writes = 0;
    repository.applyPatch = async (_file, dryRun) => {
      if (!dryRun) writes++;
      return "U    unselected";
    };
    repository.getStatusForPaths = async () => {
      throw new Error("status unavailable");
    };
    try {
      await commands.executeCommand("svn.applyPatch", wc);
      assert.strictEqual(writes, 0);
      assert.strictEqual(warnings.length, 1);
      assert.deepStrictEqual(notes, []);
    } finally {
      repository.applyPatch = apply;
      repository.getStatusForPaths = status;
    }
  });

  for (const name of ["partial", "conflict"]) {
    test(`${name}：部分已应用或存在冲突时，预警并等待明确确认`, async () => {
      const target = file(name).fsPath;
      const base = fs.readFileSync(target, "utf8");
      const local = base.replace(
        "first",
        name === "partial" ? "FIRST" : "local"
      );
      fs.writeFileSync(target, local);
      patchFor(
        name,
        Buffer.from(base.replace("first", "FIRST").replace("last", "LAST"))
      );
      await commands.executeCommand("svn.applyPatch", wc);
      assert.ok(
        warnings.some(message => message.includes(name)),
        warnings.join("\n")
      );
      assert.strictEqual(fs.readFileSync(target, "utf8"), local);
      assert.ok(
        !cli.some(
          line => line.includes("svn patch ") && !line.includes("--dry-run")
        )
      );
    });
  }

  test("确认时原补丁被换成其他内容，只应用预览过的字节并清理临时文件", async () => {
    const name = "reviewed";
    const expected = Buffer.from("reviewed change\n");
    patchFor(name, expected);
    const source = path.join(peer.fsPath, `${name}.diff`);
    const unselected = file("unselected").fsPath;
    const original = fs.readFileSync(unselected);
    fs.writeFileSync(path.join(peer.fsPath, "unselected"), "another change\n");
    const replacement = svn(peer, "diff", "--internal-diff", "unselected");
    window.showInformationMessage = (async (_: string, ...args: unknown[]) => {
      if (!args.includes(l10n.t("Apply"))) return;
      fs.writeFileSync(source, replacement);
      return l10n.t("Apply");
    }) as typeof window.showInformationMessage;
    const apply = repository.applyPatch;
    const inputs: string[] = [];
    repository.applyPatch = (...args) => {
      inputs.push(args[0]);
      return apply.apply(repository, args);
    };
    try {
      await commands.executeCommand("svn.applyPatch", wc);
      assert.deepStrictEqual(fs.readFileSync(unselected), original);
      assert.deepStrictEqual(fs.readFileSync(file(name).fsPath), expected);
      assert.deepStrictEqual(fs.readFileSync(source), replacement);
      assert.strictEqual(inputs.length, 2);
      assert.ok(inputs.every(input => !fs.existsSync(input)));
    } finally {
      repository.applyPatch = apply;
    }
  });

  test("补丁预检通过但执行时出现跳过或冲突，不误报全部成功", async () => {
    const patch = file("fixture.diff");
    fs.writeFileSync(patch.fsPath, "@@ -1 +1 @@\n-old\n+new\n");
    window.showOpenDialog = async () => [patch];
    const apply = repository.applyPatch;
    try {
      for (const result of [
        "Skipped missing target: 'gone.txt'",
        "U    ok.txt\nC    conflict.txt\nSkipped missing target: 'gone.txt'"
      ]) {
        repository.applyPatch = async (_file, dryRun) =>
          dryRun ? "U    gone.txt" : result;
        await commands.executeCommand("svn.applyPatch", wc);
        assert.match(warnings.at(-1)!, /gone\.txt/);
      }
      assert.strictEqual(warnings.length, 2);
      assert.match(warnings[1], /conflict\.txt/);
      assert.strictEqual(notes.length, 2, "只应显示两次确认，不显示成功通知");
    } finally {
      repository.applyPatch = apply;
    }
  });

  test("不能对空集、目录、选项或越界路径执行补丁比较", async () => {
    const patch = Buffer.from("patch");
    let calls = 0;
    const probe = {
      workspaceRoot: wc.fsPath,
      patchBuffer: async () => {
        calls++;
        return patch;
      }
    };
    for (const files of [
      [],
      ["."],
      ["props"],
      ["--help"],
      ["a", "../outside"],
      [path.join(peer.fsPath, "a")]
    ]) {
      assert.strictEqual(
        await matchesWorkingCopyPatch(probe, files, patch),
        false
      );
    }
    assert.strictEqual(calls, 0);
  });

  test("file:// 日志源：视图首次打开时加载选中文件，目录和手填工作副本 URI 也限定历史", async () => {
    // 与已注册命令共用 SVN 服务，但隔离日志缓存，避免测试源留在其他面板中。
    const changes = new EventEmitter<string | undefined>();
    const added = new EventEmitter<string>();
    const provider: RepoLogProvider = Object.assign(
      Object.create(RepoLogProvider.prototype),
      {
        sourceControlManager: manager,
        storage: new LogPageStorage(undefined),
        logCache: new Map(),
        loadAllControllers: new Map(),
        _onDidChangeLogData: changes,
        onDidChangeLogData: changes.event,
        _onDidAddSource: added,
        onDidAddSource: added.event
      }
    );
    provider["syncRepositories"]();
    const target = file("history folder/one @#.txt");
    await provider["showPathLogCmd"](target.fsPath);
    const table = new LogTableController(provider, () => {});
    try {
      await table.handleMessage({ command: "ready" });
      const state = table.lastStateForTest()!;
      assert.deepStrictEqual(warnings, []);
      assert.match(
        Uri.parse(state.activeKey!).path,
        /history folder\/one @#\.txt$/
      );
      assert.deepStrictEqual(
        state.entries.map(e => e.revision),
        ["1"]
      );
      const source = provider.getCachedLog(state.activeKey!)!;
      assert.strictEqual(source.repo, repository);
      assert.strictEqual(provider.getBaseRevision(state.activeKey!), 1);
      assert.strictEqual(
        provider.workingCopyPathOf(
          { kind: LogTreeItemKind.Repo, data: new SvnPath(state.activeKey!) },
          source.entries[0].paths!.find(p => p._.endsWith("one @#.txt"))!
        )?.fsPath,
        target.fsPath
      );
      assert.strictEqual(
        await source.repo.diffRange("1", "2", source.svnTarget),
        ""
      );
      assert.match(
        await source.repo.diffRevision("1", source.svnTarget),
        /\+r1/
      );
      table.dispose();
      provider.removeSource(state.activeKey!);
      const otherFile = Uri.joinPath(peer, "history folder", "one @#.txt");
      for (const input of [
        url + "/history%20folder",
        "^/history%20folder",
        file("history folder").fsPath,
        file("history folder").toString(),
        otherFile.toString()
      ]) {
        await provider.addSourceByUrl(input);
        const key = provider.activeSource!;
        assert.deepStrictEqual(warnings, []);
        assert.ok(
          Uri.parse(key).path.endsWith(
            input === otherFile.toString()
              ? "/history folder/one @#.txt"
              : "/history folder"
          )
        );
        await provider.reload(key);
        assert.deepStrictEqual(
          provider.getPage(key)?.entries.map(e => e.revision),
          ["1"]
        );
        provider.removeSource(key);
      }
    } finally {
      table.dispose();
      changes.dispose();
      added.dispose();
      // 路径日志会聚焦真实的 SCM 侧栏。离开该视图再拆除后续测试的临时输入框。
      await commands.executeCommand("workbench.view.explorer");
    }
  });

  test("日志虚拟文档转为 UTF-8，文件和补丁不转码", async () => {
    const text =
      "r1 | author | 2026-12-25 (周五, 25 12月 2026) | 1 line\n中文提交\n";
    const gbk = Buffer.from(iconv.encode(text, "gbk"));
    const utf8 = Buffer.from(text);
    const original = {
      plainLogBuffer: repository.plainLogBuffer,
      plainLogByRevisionBuffer: repository.plainLogByRevisionBuffer,
      plainLogByTextBuffer: repository.plainLogByTextBuffer,
      patchBuffer: repository.patchBuffer,
      showBuffer: repository.showBuffer
    };
    try {
      repository.plainLogBuffer = repository.plainLogByRevisionBuffer =
        async () => gbk;
      repository.plainLogByTextBuffer = async () => utf8;
      repository.showBuffer = repository.patchBuffer = async () => gbk;
      for (const action of Object.values(SvnUriAction)) {
        const bytes = await workspace.fs.readFile(
          toSvnUri(file("a"), action, { revision: 1, search: "中文" })
        );
        assert.deepStrictEqual(
          Buffer.from(bytes),
          action === SvnUriAction.SHOW || action === SvnUriAction.PATCH
            ? gbk
            : utf8,
          action
        );
      }
    } finally {
      Object.assign(repository, original);
    }
  });

  const pull = (...args: unknown[]) =>
    commands.executeCommand("svn.treeview.pullIncomingChange", ...args);
  test("Incoming 单选只更新目标，多选去重并拉取尚未落盘的新文件", async () => {
    const a = { resourceUri: file("a") };
    const b = { resourceUri: file("b") };
    await pull(undefined, [], null, {}, { resourceUri: Uri.parse("svn:/a") });
    assert.ok(!cli.some(line => line.includes("svn update ")));
    await pull({ resourceUri: file("-item") }, undefined);
    assert.strictEqual(
      fs.readFileSync(file("-item").fsPath, "utf8"),
      "selected\n"
    );
    assert.doesNotMatch(fs.readFileSync(file("a").fsPath, "utf8"), /remote-a/);
    cli.length = 0;
    await pull(a, undefined);
    assert.match(fs.readFileSync(file("a").fsPath, "utf8"), /remote-a/);
    assert.doesNotMatch(fs.readFileSync(file("b").fsPath, "utf8"), /remote-b/);
    assert.ok(!fs.existsSync(file("new").fsPath));
    await pull(b, [b, { resourceUri: file("new") }]);
    assert.match(fs.readFileSync(file("b").fsPath, "utf8"), /remote-b/);
    assert.strictEqual(
      fs.readFileSync(file("new").fsPath, "utf8"),
      "remote-new\n"
    );
    const updates = cli.filter(line => line.includes("svn update "));
    assert.strictEqual(updates.length, 2);
    assert.match(
      updates[1],
      /svn update --depth empty --parents --ignore-externals b new$/
    );
  });

  test("批量更新只有取消时不计失败", async () => {
    const original = repository.updateRevision;
    repository.updateRevision = async () => {
      throw new SvnError({ svnErrorCode: svnErrorCodes.Cancelled });
    };
    try {
      await commands.executeCommand("svn.updateAll");
      assert.deepStrictEqual(warnings, []);
      assert.ok(
        notes.includes(
          l10n.t("Updated {0} repository(ies), {1} cancelled.", 0, 1)
        )
      );
    } finally {
      repository.updateRevision = original;
    }
  });

  test("跨工作副本的选择分别更新；混合汇总仅列出真正失败的仓库", async () => {
    const other = await testUtil.createRepoCheckout(url);
    await manager.tryOpenRepository(peer.fsPath);
    await manager.tryOpenRepository(other.fsPath);
    const second = manager.getRepository(peer)!;
    const third = manager.getRepository(other)!;
    const original = repository.updateRevision;
    const calls: unknown[][] = [];
    repository.updateRevision = second.updateRevision = async (...args) => {
      calls.push(args);
      return "ok";
    };
    try {
      await pull({ resourceUri: file("a") }, { uri: Uri.joinPath(peer, "b") });
      const policy = configuration.get<boolean>("update.ignoreExternals", true);
      assert.strictEqual(calls.length, 2);
      for (const [ignore, cancellable] of calls) {
        assert.strictEqual(ignore, policy);
        assert.strictEqual(cancellable, true);
      }
      assert.deepStrictEqual(
        calls.flatMap(args => args[2]).sort(),
        [file("a").fsPath, Uri.joinPath(peer, "b").fsPath].sort()
      );
      second.updateRevision = async () => {
        throw new CancellationError();
      };
      third.updateRevision = async () => {
        throw new Error("offline");
      };
      await commands.executeCommand("svn.updateAll");
      assert.deepStrictEqual(warnings, [
        l10n.t(
          "Updated {0} repository(ies), {1} cancelled, {2} failed: {3}",
          1,
          1,
          1,
          third.root
        )
      ]);
    } finally {
      repository.updateRevision = original;
      manager.close(second);
      manager.close(third);
    }
  });
});
