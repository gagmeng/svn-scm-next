# SVN-Next 2.29.0 第七轮 P1 工程分析

> 分析日期为 2026-12-30，代码基线为 `master` 分支的 `a05da6a`（2.29.0）。本轮只做本地修改、验证和版本建议，未升级版本、未提交、推送或发布。文中行为描述均基于本轮实测或源码核对，未能实测的环境单独列出。

## 1. 范围与依据

接续 [SVN-Next 2.29.0 第六轮工程分析](SVN-Next-2.29.0-第六轮工程分析.md)，本轮处理其中三项 P1：

| 第六轮 P1 | 本轮处理 |
|---|---|
| Timeline 与可选 SCM 历史 API 兼容性诊断 | 区分稳定 API 与旧提案 API 注册签名；识别宿主不支持并降级，不再记录初始化异常堆栈；提交、更新、切换分支、合并和关闭仓库后通知两种事件 |
| 流式输出回调异常与进程终止失败路径 | 回调同步抛错原样拒绝并终止进程；Windows `taskkill` 非零或异常回退 `child.kill()`；POSIX 负 PID 进程组；增加稳定测试 |
| 真实 VS Code Webview 中查找预览、首匹配定位、窄侧栏和返回焦点集成验证 | 在真实 VS Code 1.150.0 与 1.120.0 宿主中通过 CDP 操作 Webview 完成 18 项检查；过程中发现并修复极矮侧栏重进文件页丢失滚动位置的问题 |

## 2. Timeline 与可选 API 兼容性

### 2.1 API 代际差异

| 宿主 | 注册签名 | 提供商契约 | 分页 |
|---|---|---|---|
| VS Code 1.120 及更早 | 提案 API `workspace.registerTimelineProvider(schemes, provider)` | `id`、`label`、`onDidChange`、`provideTimeline` | `paging: { cursor }` |
| VS Code 1.150 起 | 稳定 API `workspace.registerTimelineProvider(id, label, schemes, provider)` | `onDidChangeTimeline`、`provideTimeline` | 顶层 `cursor` |

真实测试宿主中的注册结果：1.150.0 为 `{ mode: "stable", registered: true }`，1.120.0 为 `{ mode: "proposed", registered: true }`。

### 2.2 实现

- [timelineCompat.ts](../src/helpers/timelineCompat.ts)：`registerTimelineCompat` 按注册函数声明的参数个数选择签名（`register.length >= 4` 为稳定版，否则为旧提案版）；非函数返回 `unsupported`；仅当 `isUnsupported` 判定为宿主能力不可用时返回 `{ registered: false }`，其他错误继续抛出。
- [optionalApi.ts](../src/helpers/optionalApi.ts)：`isUnsupportedApiProposal(error, api?)` 不区分大小写匹配 API 名称，识别 `CANNOT use API proposal` 与 `unavailable` / `not available` / `not supported` / `disabled`；重复 id 等真实注册错误保持抛出。
- [timelineProvider.ts](../src/timelineProvider.ts)：
  - 同时提供旧提案字段与 `onDidChangeTimeline`；`provideSvnTimeline` 同一结果带 `paging.cursor` 与顶层 `cursor`。
  - 监听已有与后续打开的工作副本；`Commit`、`Update`、`SwitchBranch`、`Merge` 完成后同时通知两种订阅者；关闭仓库清理监听并通知；释放后不再通知。
  - 注册失败为宿主不支持时只记录 `console.info("SVN: timeline API is unavailable in this host; SVN timeline integration is disabled.")`；`dispose` 释放仓库监听、命令与两个事件发射器。
  - 命令注册拆到 `registerCommands()`，仅在真实注册（`registerWithHost`）时执行，测试构造的多个实例不会重复注册命令。
- [repository.ts](../src/repository.ts)：SCM 历史提供者未开放提案时记录 `console.info("SVN: SCM history API is unavailable in this host; history integration is disabled.")`，其他错误仍 `console.warn`；先加入释放列表再设置历史提供者。
- [extension.ts](../src/extension.ts)：仅当 `SVN_TEST=1` 时注册 `svn.timeline.getRegistrationForTest`，不进入 `package.json`，生产不暴露。

### 2.3 证据

| 用例 | 结果 |
|---|---|
| [timelineCompat.test.ts](../src/test/timelineCompat.test.ts) 5 项：稳定签名、旧提案签名、区分宿主不支持与真实错误、双 cursor 与提交/更新/关闭后通知及释放、真实测试宿主注册代际 | 1.150.0 与 1.120.0 各 5 passing（`timeline-1.150.0.log`、`timeline-1.120.0.log`） |
| 双宿主全量测试日志中的 `onDidChangeTimeline` 初始化异常 | 0 条（测试宿主中 `SCM history API is unavailable` 降级提示 1.120.0 为 1 处、1.150.0 为 32 处，均为 `console.info`） |
| 提交后真实时间线刷新 | 真实宿主脚本未直接断言时间线 UI 刷新；由单元测试验证仓库事件到两种订阅者的事件链 |

## 3. 流式输出回调异常与进程终止

### 3.1 实现

- [svn.ts](../src/svn.ts)：
  - `runCommand` 统一 `exec` 与 `execBuffer` 的进程生命周期：参数复制不修改调用方数组；预取消不启动；`once(child, "close")`；超时与取消竞争保留首个原因；`finally` 清理定时器、取消监听与 stdout/stderr 监听。
  - `onStdout` 同步抛错时不再成为未捕获异常：保存原始错误对象，终止进程，后续输出块只缓存不调用回调；2 秒后若进程仍未退出再终止一次（`unref`）；超时或取消在回调失败后只再次终止进程，不覆盖原始回调错误。
  - `killProcess(child, platform, spawn, killGroup)`：无效或 `<= 1` 的 PID 忽略；POSIX 用 `killGroup(-pid, "SIGKILL")` 终止进程组并吞掉进程组已退出的异常；Windows 对已退出（`exitCode`/`signalCode` 非空）直接返回；`taskkill /pid PID /T /F` 仅 `status === 0` 视为成功，非零或异常时回退 `child.kill()`，吞掉全部异常。

### 3.2 证据

- [svnCancellation.test.ts](../src/test/svnCancellation.test.ts) 10 项：原有中止、预取消、启动失败清理；新增 `exec`/`execBuffer` 回调同步抛错原样拒绝且耗时小于 15 秒、`killProcess` Windows 注入 `taskkill` 返回 1/抛异常/返回 0/进程已退出/无效 PID、POSIX 负 PID 进程组断言 `[[-54321, "SIGKILL"]]`、异常吞掉、PID 0 忽略。1.150.0 与 1.120.0 各 10 passing（`svnCancellation-1.150.0.log`、`svnCancellation-1.120.0.log`）。
- [p0Timeouts.test.ts](../src/test/p0Timeouts.test.ts) 与全量测试覆盖超时分类和退出清理。

## 4. 真实 VS Code Webview 集成验证

### 4.1 方法

脚本 `.verify/round7/host-check.cjs`（本机验证用，未纳入 Git）在 `.verify/round7/work-<version>/run-*/` 建立临时 SVN 服务端仓库和工作副本：

- 100 条长路径，第 87 项为 `very-long-directory-name-to-make-the-path-field-scroll-087-palette.ts`，另有 `README.md`；
- 3 次提交，每次修改 10 条路径；提交后对全部 100 条长路径追加未提交内容；
- 启动 `.vscode-test` 中对应版本的 `Code.exe`，`--extensionDevelopmentPath=<仓库>`、`--locale=en`、`--remote-debugging-port=0`、独立用户数据目录和扩展目录、`--new-window`；
- Playwright Core 1.61.1 通过 CDP 连接，工作台操作用键盘/命令面板，Webview 操作通过 `vscode-webview:` frame；每个宿主的运行进程在结束后关闭，无残留 `Code.exe`。

### 4.2 18 项检查结果

| 类别 | 检查项 | 1.150.0 | 1.120.0 |
|---|---|---|---|
| 编辑器日志 | 多条修订且为非紧凑布局（1320×860，内部宽 666） | 通过 | 通过 |
| 编辑器日志 | 选择多文件修订显示 117 行文件 | 通过 | 通过 |
| 编辑器日志 | `path:palette` 后 1 个提交、1 个匹配行、`Matching paths: 1`、匹配行 `aria-label` 含 `Matches path filter` | 通过 | 通过 |
| 编辑器日志 | 首次聚焦选中首匹配 `path-116`，行在视口内、`.found` 可见、`aria-selected=true`、`aria-activedescendant=path-116`、`role=listbox`、`aria-labelledby=filesHeader` | 通过 | 通过 |
| 编辑器日志 | 手动点击非匹配行 `/README.md` 后选择与 `#fullPath` 保持 | 通过 | 通过 |
| 编辑器日志 | `ArrowDown` 移动到 `/workspace` | 通过 | 通过 |
| 编辑器日志 | 清空筛选恢复 117 行并保持 `/workspace` 选中 | 通过 | 通过 |
| 极矮侧栏 | 真实侧栏 297×120：`compact-layout=true`、3 条修订、`role=listbox` | 通过 | 通过 |
| 极矮侧栏 | 多文件修订可点击 `#switchPane` 整页切换 | 通过 | 通过 |
| 极矮侧栏 | 文件页显示 10 行、按钮文案 `← Revisions` | 通过 | 通过 |
| 极矮侧栏 | 离开文件页再进入时保留滚动位置（修复后） | 通过 | 通过 |
| 极矮侧栏 | 筛选后首匹配选中且可见，重进仍保持 | 通过 | 通过 |
| 提交审核 | 100 条路径显示 `Find paths`，`#locPreview` 初始禁用，label 为 `Preview current match` | 通过 | 通过 |
| 提交审核 | 查找 `very-long-directory-name` 得到 `1 / 1`、`.current-hit` 在视口内、`aria-current=true`、预览按钮启用 | 通过 | 通过 |
| 提交审核 | 点击 `#locPreview` 打开只读差异标签页 `…-palette.ts.diff` | 通过 | 通过 |
| 提交审核 | Ctrl+W 返回后焦点在 `#locPreview`，草稿、查询、`1 / 1`、当前命中、`.list` 与 `form` 的 `scrollTop` 保持 | 通过 | 通过 |
| 提交审核 | 查找框内 Ctrl+Enter 不提交（面板仍打开） | 通过 | 通过 |
| 提交审核 | 取消后工作副本仍有 100 条 `M` 变更 | 通过 | 通过 |

两个宿主均为 `RESULT 18/18 ok, 0 errors`（`host-1.150.0.log`、`host-1.120.0.log`）。关键数据：编辑器日志首次进入文件页 `scrollTop=3021`、首匹配 `path-116`、横向 `scrollLeft=47`；提交审核 `.list` 滚动位置返回前后一致（1.150.0：4501；1.120.0：4494）。

**记录到的屏幕阅读器可读属性**：文件列表 `role=listbox`、`aria-labelledby=filesHeader`、选中行 `role=option`、`aria-selected=true`、`#filesBody` 的 `aria-activedescendant=path-116`、匹配行 `aria-label` 前缀 `Matches path filter`、`#jumpMatch` 的 `aria-label`、`#locPreview` 的 `aria-label`、当前命中 `.current-hit` 的 `aria-current=true`。未使用真实读屏软件实测。

### 4.3 真实宿主发现的问题与修复

- **问题**：在 297×120 的极矮侧栏中，选中 `path:palette` 的首匹配行后，`#files` 的 `scrollTop` 为 4233。按 Escape 返回修订页时，Chromium 在布局移除 `.show-files` 时立即把不再作为滚动容器的 `#files.scrollTop` 归零（`beforeExit 4233 → whileCommits 0`）。再次点击 `#switchPane` 回到文件页后，`revealPathMatch()` 只处理横向字段，纵向滚动停在 25，首匹配行落在视口外（`rowVisible=false`）。jsdom 不模拟 `display:none` 的滚动重置，因此第六轮的 jsdom 测试未暴露该问题。
- **修复**（[log-table.js](../media/log-table.js#L802-L844)）：
  - 新增 `fileScroll`，在 `showFiles` 中判定“从可见变为不可见”时、**在移除 `.show-files` 之前**记录 `{ path, revision, key: state.activeKey, top: fileScroller().scrollTop }`；极矮侧栏的滚动容器为 `#files`，其余情况为 `#filesBody`。
  - 从隐藏变为可见且路径、修订、来源均未变时，恢复 `fileScroller().scrollTop`；切换修订或来源后首匹配路径不同则不恢复。
  - 保留既有 `listScroll` 对修订列表滚动位置的保存。
- **回归测试**（[logTable.test.ts](../src/test/logTable.test.ts#L1102-L1208)）：
  - 极矮侧栏用例通过包装 `DOMTokenList.prototype.toggle` 模拟 Chromium 在移除 `show-files` 时把 `#files.scrollTop` 归零，首次复现旧代码失败（1 failing），修复后通过；同时验证手动滚开后使用新位置、切换修订后不恢复旧位置。
  - 普通高度侧栏用例模拟隐藏时 `#filesBody.scrollTop` 归零，验证内部滚动容器位置恢复。
- **复验**：修复后先跑 1.150.0 探针曾仍失败（`filesScrollTop=25`），原因是旧实现先移除 `show-files` 再读取 `scrollTop`，读到的已是布局重置后的值；调整记录顺序后双宿主 18/18 通过，重进后 `filesScrollTop=4233`、`rowVisible=true`。

## 5. 验证结果

| 检查项 | 结果 | 范围 |
|---|---|---|
| `npm run test-compile` | 通过 | `tsc -p ./` 与 Sass |
| `npm run lint` | 通过（退出码 0） | `eslint "src/**/*.ts"` |
| `npm run style-check` | 通过（退出码 0） | `prettier --check "src/**/*.ts"` |
| Webview 脚本语法 | 通过 | `node --check media/log-table.js`、`media/commit-message.js` |
| 定向回归：timelineCompat | 1.150.0、1.120.0 各 5 passing | 真实测试宿主 |
| 定向回归：svnCancellation | 1.150.0、1.120.0 各 10 passing | Node/测试宿主 |
| 定向回归：logTable | 1.150.0 100 passing | jsdom 与纯 HTML 渲染 |
| 真实宿主 Webview 集成 | 1.150.0 与 1.120.0 各 18/18，0 errors | 临时 SVN 仓库、真实 Webview、CDP |
| 全量 `npm test` | VS Code 1.120.0（未设置 `CODE_VERSION` 时的默认测试宿主）：**565 passing，0 failing**，退出码 0；VS Code 1.150.0（`CODE_VERSION=1.150.0`）：**565 passing，0 failing**，退出码 0 | 全部扩展宿主套件，各约 3 分钟，串行运行 |
| `npm run build` | 通过（最终代码运行，webpack 12013 ms，`extension.js` 567 KiB minimized） | webpack 5.106.2，Sass 压缩；随后重新 `npm run test-compile` 恢复 `out/extension.js` 的 tsc 产物 |
| `git diff --check` | 退出码 0（21 行均为 `core.autocrlf` 行尾提示，无空白错误） | 仓库默认 `core.autocrlf=true`，未强制修改配置 |

全量测试日志 `full-1.120.0.log` 与 `full-1.150.0.log` 中 `failed to initialize`、`onDidChangeTimeline` 初始化异常均为 0 条；`SVN: SCM history API is unavailable in this host; history integration is disabled.` 作为 `console.info` 降级提示出现（1.120.0 日志 1 处，1.150.0 日志 32 处），不再输出初始化异常堆栈。`test-compile` 在最后一次修改 `media/log-table.js` 与测试后进行，测试与真实宿主均使用同一份脚本与编译产物。

`media/log-table.js` 与 `media/commit-message.js` 在 HEAD 中即不符合 Prettier（`npm run style-check` 只检查 `src/**/*.ts`），本轮未整体重排。未修改 `package.json` 或版本号。

## 6. 证据范围与未覆盖环境

| 类别 | 内容 |
|---|---|
| 本机实测 | Windows 10（10.0.19044）、Node.js 24.22.3、SVN 1.9.7；VS Code 1.150.0 与 1.120.0 真实 Webview 集成各 18/18；双宿主全量测试；真实临时 SVN 仓库 |
| 模拟 | jsdom 中模拟 Chromium 隐藏归零滚动；`killProcess` 注入的 `taskkill`/`killGroup`；`timelineCompat` 注入的注册函数与事件发射器 |
| 仅实现、未实测 | POSIX 进程组终止（`killGroup` 真实调用）与无后缀钩子脚本；Linux/macOS 完整测试 |
| 未验证 | CI 使用的 SVN 1.14.5 与 VS Code 1.151.1 组合；macOS 测试宿主；真实屏幕阅读器；大规模仓库性能与内存；所有宿主主题外观；真实宿主中时间线视图的可见刷新 |
| 未执行 | Git 提交、推送、版本升级、VSIX 打包与发布 |

没有通过跳过用例、放松断言、增加重试次数或延长超时换取通过。

## 7. 后续优先事项

| 优先级 | 事项 | 用户影响与理由 | 预计成本 | 验收条件 |
|---|---|---|---|---|
| P0 | 跨平台 CI 完整复验（Windows / Linux / macOS，SVN 1.14.5 + VS Code 1.151+） | POSIX 进程终止与环境差异仅在本机 Windows 模拟验证 | 低 | 三平台全量通过；保留真实 SVN dry-run 的 `U`/`G` 原始输出 |
| P0 | 提交结果确认的剩余边界 | 提交与取消、空输出、网络中断的时序仍有未覆盖路径 | 中 | 用可控延迟的子进程与模拟服务端覆盖“结果已返回后取消”“空输出时刷新过期” |
| P1 | 真实时间线视图刷新验证 | 本轮只验证注册代际与事件发射，未在宿主 Timeline 视图中目视确认提交后刷新 | 低到中 | 在 1.150.0 与 1.120.0（开发模式开放提案）中提交后 Timeline 出现新修订；不支持提案的正式安装无异常堆栈 |
| P1 | 真实读屏软件验证 | 仅记录读屏可读的 `aria-*` 属性 | 中 | NVDA 或 VoiceOver 下能读出匹配状态、当前命中与列表位置 |
| P2 | 补丁与大量路径的状态查询性能 | 每个含 `U` 的补丁会额外执行一次实时状态查询；极大目标集合的耗时未量化 | 低到中 | 在 100、1,000 个目标下测量批处理耗时；确认不需要逐文件 `svn diff` |

## 8. 结论

本轮完成三项 P1：Timeline 双代 API 兼容与可选 API 降级诊断、流式回调异常及进程终止回退加固、真实 VS Code 1.150.0 与 1.120.0 宿主的 18 项 Webview 集成验证；真实宿主中发现并修复了极矮侧栏离开文件页再进入时丢失滚动位置的问题。双宿主全量测试各 **565 passing**（较第六轮 554 增加 11 项），真实 Webview 集成双宿主各 **18/18**，`lint`、`style-check`、`git diff --check` 均退出 0。版本号保持 2.29.0，22 个已跟踪文件有本地修改，另有 3 个新增源码/测试文件和 2 份未跟踪工程分析文档，未提交、未推送、未升级版本、未发布。剩余风险集中在未实测的 Linux/macOS、POSIX 进程组真实调用、SVN 1.14.5 与 VS Code 1.151.1 组合，以及真实时间线视图与读屏软件验证。
