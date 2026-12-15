# SVN-Next 工程须知

## 验证命令

- `npm run test-compile` — tsc + sass（编译测试到 out/）
- `npx eslint "src/**/*.ts"` / `npx prettier --check "src/**/*.ts"`
- `npm test` — mocha + vscode-test host 全量（275+ 用例）
- `SVN_TEST_GREP=logTable npm test` — 单文件诊断

## 测试环境坑（实测踩过）

1. **`ELECTRON_RUN_AS_NODE=1` 必须先 unset**。本机 IDE 把它泄漏进终端环境；带着它
   一切 Electron 二进制退化成 Node，`Code.exe` 报 `bad option: --no-sandbox`。
   跑测试前：`unset ELECTRON_RUN_AS_NODE`。
2. **VS Code ≥1.108 的 win32-x64-archive zip 是嵌套布局**：顶层 `Code.exe` +
   `<commit-hash>/` 内才是 resources/icudtl.dat。不要把这些内容上移到顶层——
   bin/code.cmd 明确引用 `<hash>\resources\app\out\cli.js`。
3. **`@vscode/test-electron` 已升级到 3.1.0**：2.5.2 在 Node 24 下 shell:true
   拼接参数会被 cmd.exe 吞反斜杠。
4. **host 版本须 ≥1.120**：内嵌 Node 须支持 `require(ESM)`（jsdom 链
   html-encoding-sniffer→@exodus/bytes 是 ESM-only）。1.99.3 跑不了。
5. `.vscode-test/` 里 `node_modules.asar` 会被本机安全软件长时间锁定（EBUSY），
   删目录失败时跳过它即可。
6. `NODE_ENV=production` 在本机 shell 环境中会让 `npm install` 跳过全部
   devDependencies（`omit=dev`）；重装依赖用 `npm install --include=dev`。

## l10n 硬约束

`src/test/l10nCoverage.test.ts` 静态校验：每个 `l10n.t("...")` 字面量必须同时
存在于 `l10n/bundle.l10n.json` 与 `bundle.l10n.zh-cn.json`，zh 值必须翻译。
新增用户可见字符串必须同步两个 bundle，否则测试失败。

## 新命令登记清单

新命令需要四处同步：`src/commands.ts` 的 `registerCommands`、
`package.json` 的 `contributes.commands`/`menus`、
`package.nls.json` 与 `package.nls.zh-cn.json` 的标题键。
