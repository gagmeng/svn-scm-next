# SVN-Next 2.29.0 第六轮工程分析

> 审查日期为 2026-12-30，代码基线为 `master` 分支的 `a05da6a`（2.29.0）。本轮只做本地修改、验证和版本建议，未升级版本、未提交、推送或发布。文中行为描述均基于本轮实测或源码核对，未能实测的环境单独列出。

## 1. 目标与 CI 基线

接续 2.29.0 发布后的 [CI 51895151856](https://github.com/gagmeng/svn-scm-next/actions/runs/51895151856)：Windows 2 项失败，Ubuntu 7 项失败（其中 2 项与 Windows 重合），macOS 取消；构建与 ESLint 通过。本轮处理全部已知失败、做第六轮质量审查，并改进“查找路径 → 核对差异”的交互。

上一版（2.28.0，`722e5fb`）到 2.29.0 的六个重点文件合计 **1,317 行新增、435 行删除**：

| 文件 | 变化行数 | 审查关注点 |
|---|---:|---|
| `media/log-table.js` | 814 | 日志文件列表、虚拟滚动、窄侧栏 |
| `src/commands/commit.ts` | 227 | 统一提交入口、批量结果、过期恢复 |
| `src/repository.ts` | 230 | 提交操作、状态刷新、历史提供者 |
| `src/helpers/commitPaths.ts` | 173 | 提交路径快照、暂存清理 |
| `media/commit-message.js` | 295 | 审核面板查找、注释框、预览 |
| `src/historyProvider.ts` | 13 | 历史提供者生命周期 |

## 2. 本轮修复及证据

验证方式分三类：**修复前红灯**指新增回归用例在旧代码上失败、修复后通过；**真实仓库**指使用临时 SVN 服务端仓库和工作副本；**边界防御**指旧代码未复现用户可见缺陷、仅增加保护。日志均位于本机 `.verify/round6/`，未纳入 Git。

### 2.1 应用补丁：`U` 状态不再被当成“干净”

- **问题**：`svn patch --dry-run` 返回 `U` 只说明补丁可应用，不能证明目标没有其他本地修改；旧逻辑据此直接给出普通确认，用户可能把补丁合并进已有改动。`G` 同样可能只是正常合并。
- **修复**（[applyPatch.ts](../src/commands/applyPatch.ts)）：对预检看起来干净、只有 `U` 的文本目标，实时调用 `getStatusForPaths`（`--depth empty --no-ignore`）核对状态，不依赖 SCM 缓存；只有明确已应用或合并迹象且完整原始字节差异与补丁逐字节相同时才判定“已应用”。目标已有修改、状态无法核实、存在跳过/冲突或路径越界时进入警告确认（`Apply Anyway`）。预检、确认、实际应用共用同一份原始补丁快照。干净目标不额外执行 `svn diff`。
- **证据**：修复前红灯 `red-svnOperations.e2e.log` 24 passing / 2 failing（`预检 U：目标有本地修改时必须确认，完整重放不写入`、`预检 U：状态查询失败时不能默认目标干净`）；修复后 26 passing。新增回归使用真实工作副本，其中 `U`/`G` 差异场景控制 dry-run 输出；**CI 上 SVN 1.14.5 的原始 dry-run 输出没有记录，不作预设**。

### 2.2 SCM 历史提供者：注册失败与关闭后迟到查询

- **问题**：`SvnHistoryProvider` 构造时可能已启动异步查询；可选历史 API 的 setter 抛错时，旧代码在加入 `disposables` 之前抛出，导致提供者不随工作副本释放。关闭工作副本后迟到的刷新仍会查询分支、发布引用。
- **修复**（[repository.ts](../src/repository.ts#L341-L350)）：先加入释放列表再调用 setter；`updateRefs` 等异步阶段在继续前检查释放。测试宿主中的真实提示为 `CANNOT use API proposal: scmHistoryProvider`。
- **证据**：修复前红灯 `red-incomingChanges.log` 6 passing / 2 failing；修复后 9 passing（新增排队扫描保护）。两个宿主全量测试均覆盖。

### 2.3 远端排队扫描：关闭后不再切换检查状态（边界防御）

- 外层节流队列中的第二个请求可能在工作副本关闭后才轮到执行，此时旧代码仍会设置 `checking` 并触发事件。虽然事件发射器已随仓库释放，未观察到用户可见的重复通知。
- **修复**：`updateRemoteModelState` 入口增加释放检查（[repository.ts](../src/repository.ts#L683-L686)）。
- **证据**：新增测试“工作副本关闭后，排队的第二次远端扫描不再发出检查中事件”在旧代码上**已经通过**（9 passing），同时断言原始远端状态对象保持不变。因此这是防御性完善，不是已复现的对外事件缺陷。

### 2.4 进程执行：取消、超时与清理

- [svn.ts](../src/svn.ts#L123-L227) 将 `exec` 与 `execBuffer` 的进程生命周期合并为 `runCommand`：不修改调用方参数；已取消信号不启动进程；POSIX 使用独立进程组，取消时终止整个进程组，Windows 保留 `taskkill /T /F`；取消与超时竞争时保留先触发的错误；正常完成、启动失败和中断都清理计时器与监听器。两种接口原有的返回值和编码语义保持不变。
- **证据**：修复前红灯 `red-svnCancellation.log` 3 passing / 2 failing（`exec`/`execBuffer` 启动失败后取消监听残留）；修复后 6 passing。超时分类与关闭场景 7 passing（[p0Timeouts.test.ts](../src/test/p0Timeouts.test.ts)）。

### 2.5 真实提交钩子：跨平台测试脚本（未在 POSIX 实测）

- [p0Errors.e2e.test.ts](../src/test/p0Errors.e2e.test.ts#L71-L89) 统一临时仓库的拒绝与延时钩子：Windows 保留批处理；Linux/macOS 使用 `/bin/sh` 无后缀脚本并 `chmod 0o755`。断言修订号未增加、错误消息正确、草稿保留、清理后重试只提交一次。
- **证据**：Windows 本机 5 passing。POSIX 分支代码已实现并通过编译与格式检查，**未在 Linux/macOS 上运行**。

## 3. 第六轮审查：提交成功后状态刷新异常

### 3.1 复现

使用真实 SVN 服务端临时仓库：提交 `chosen.txt` 后让 `updateModelState` 抛出 `status unavailable`。旧代码下 `svnlook youngest` 已返回修订 **1**，但扩展向用户报告 `SVN operation failed: Error: status unavailable`。用户可能把已成功的提交当成失败，从而重复提交或进入不适当的工作副本过期恢复。

### 3.2 修复

- [repository.ts](../src/repository.ts#L1223-L1250)：`Repository.commitFiles` 使用 `run` 的自定义 `refresh` 回调。SVN 提交命令本身仍由 `retryRun` 完成认证和锁重试；确认返回非空提交结果后，先执行 `onCommitted` 清理暂存快照，再执行**一次**状态刷新。刷新失败只记录警告并提示用户刷新源代码管理，不再作为提交失败抛出。
- [helpers/commitPaths.ts](../src/helpers/commitPaths.ts#L140-L157)：`stagedCommit` 把暂存清理提取为回调，只清理审核时已选中的原始路径；审核期间新增的暂存项、自动补齐的移动另一端和父目录不会被误删；删除原先可能引发第二次状态扫描的调用。快捷提交、SCM 输入框提交和批量提交共用该路径。
- 命令层（[commit.ts](../src/commands/commit.ts#L98-L111)）无需改动即可按成功处理：显示实际修订结果、清理草稿并正确统计批量结果。真实过期提交（`E155011` 等）仍走原有更新重试流程，刷新异常不会进入该流程。

### 3.3 证据

| 用例 | 修复前 | 修复后 |
|---|---|---|
| 修订已生成但状态刷新失败时仍报告成功且不提示重试 | failing（`repro-commitAll.e2e.log`，修订号 1 已断言存在） | passing，4 passing |
| 批量提交：成功组刷新抛 `E155011`、失败组与取消组各自保留状态 | 新增断言前未覆盖 | passing（`green-commitAll.e2e.log`） |
| 暂存快照、模板与草稿保护 | — | 7 passing（`green-commitPaths.log`） |
| 过期提交恢复 | — | 6 passing（`green-p0CommitRecovery.e2e.log`） |

### 3.4 仍保留的边界

- 取消信号在提交命令已返回成功之后才到达的行为未做专项测试；当前实现优先保留已生成修订的真实结果。
- 空提交输出且此时状态更新抛出过期类异常时，异常仍按原逻辑传播。没有证据表明它造成当前已修复的误报，未列为已修复缺陷。

## 4. 界面改进：找到路径后直接核对差异

### 4.1 提交审核面板查找栏预览

- [commitMessageHtml.ts](../src/commitMessageHtml.ts#L61-L73) 在查找栏新增 `locPreview` 按钮（使用现有差异图标，初始禁用、带中英文 aria-label 与 title），沿用原有“至少 10 条路径或多个工作副本才显示查找栏”的条件。
- [media/commit-message.js](../media/commit-message.js) 复用行内预览入口 `previewFile(button, origin)`：从 `matches[position]` 所在行取完整路径，沿用宿主 [messages.ts](../src/messages.ts) 的路径白名单、`previewed` 去重；输入法合成期间禁用按钮且不发送消息；零匹配不可点击。返回时 `restorePreviewFocus` 把焦点还给新按钮并保持查询、匹配序号、滚动和草稿；若查找已关闭则不抢回隐藏工具栏焦点。不改变提交范围与提交快捷键。
- **证据**：旧代码红灯（`repro-commitMessage.log` 16 passing / 1 failing，`locPreview` 不存在）；修复后 17 passing。

### 4.2 日志文件列表首次定位

- [media/log-table.js](../media/log-table.js#L1432-L1437) 同一修订再次选择时不再清空 `selectedPath`，切换不同修订仍清空。
- [media/log-table.js](../media/log-table.js#L2027-L2035)：首次进入多文件列表且没有既有选择时，优先选中第一个 `.path-match` 并就近滚动可见，否则回退第一行；鼠标直接按在某一行（`:active`）时不在 focus 中抢走滚动；复用 `selectPath` 与原有横向定位。不自动打开差异，不误发 `runCommand`，异步统计刷新保持手动选择与滚动位置。
- **证据**：旧代码红灯（`repro-logTable.test.log` 62 passing / 1 failing，`path-0 == path-87`）；修复后 63 passing。

### 4.3 文档与本地化

- 用户指南更新四处（提交成功但刷新失败的提示、路径查找直接预览、补丁重放与警告、日志首匹配项定位）：[用户使用指南.md](../docs/用户使用指南.md)。
- 两份语言包同步新增 3 条运行时文案（英文与简体中文）：[bundle.l10n.json](../l10n/bundle.l10n.json)、[bundle.l10n.zh-cn.json](../l10n/bundle.l10n.zh-cn.json)。未新增 VS Code 命令。

### 4.4 Chrome 实际渲染与交互验证

使用本机已有的 Playwright Core 与 Chrome Headless，加载编译后的真实渲染函数、工程编译 CSS 与真实 Webview 脚本（脚本见本机 `.verify/round6/check.cjs`），模拟 VS Code 消息接口。

| 检查范围 | 结果 |
|---|---|
| 中文浅色 100%、中文深色 150%、中文高对比度 150%、英文浅色 100%、英文深色 150%、英文高对比度 150% 六组配置 | 每组 30 项，**合计 180/180 通过，0 个页面错误** |
| 2040 条修订虚拟滚动、路径与统计覆盖、菜单、极矮 300×120 侧栏 | 通过 |
| 100 条长路径中首个命中 `path-87` 可见、长目录中高亮区横向可见、未发送打开差异命令 | 通过 |
| 手动选择、手动滚动在异步统计与往返后保持、点击非匹配行不被滚走 | 通过 |
| 两个工作副本 100 条路径：查询 `EDITOR\50-Session`、Enter 切换、双击 `locPreview` 只发一次正确完整路径请求 | 通过 |
| 返回后焦点在 `locPreview`，查询、序号、草稿、表单与清单滚动不变；查找框内快捷键不提交，说明框快捷键仍提交 | 通过 |

**限制**：这是 Windows 本机 Chrome 中的渲染与交互验证，宿主接口为模拟，不等于所有操作系统和真实 VS Code Webview 的完整集成测试。

## 5. 验证结果

| 检查项 | 结果 | 范围 |
|---|---|---|
| `npm run test-compile` | 通过 | `tsc -p ./` 与 Sass |
| `npm run lint` | 通过 | 全部 `src/**/*.ts`，无输出 |
| `npm run style-check` | 通过 | `prettier --check "src/**/*.ts"` |
| 定向回归（VS Code 1.150.0，`SVN_TEST_GREP`） | **115 passing** | 第二批 8 个套件：commitAll.e2e 4、logTable 63、commitMessage 17、commitPaths 7、incomingChanges 9、p0CommitRecovery 6、p0Errors 5、l10nCoverage 4 |
| 第一批定向回归（VS Code 1.150.0） | **52 passing** | svnCancellation 6、p0Timeouts 7、p0Errors.e2e 5、incomingChanges 8、svnOperations.e2e 26；与第二批部分套件重复，不能相加为不重复用例 |
| 全量 `npm test`，VS Code **1.150.0** | **554 passing，0 failing**，退出码 0 | 全部扩展宿主套件，约 3 分钟 |
| 全量 `npm test`，VS Code **1.120.0** | **554 passing，0 failing**，退出码 0 | 同上 |
| `npm run build` | 通过 | webpack 5.106.2 生产构建 `extension.js` 564 KiB，Sass 压缩 |
| `git diff --check`（仓库默认 `core.autocrlf=true`） | 退出码 0 | 20 个已跟踪文件修改，无新增空白错误 |
| JavaScript 语法检查 | 通过 | `media/commit-message.js`、`media/log-table.js` 的 `node --check` |

测试宿主中反复出现的 `SVN: failed to initialize "timeline" TypeError: Cannot read properties of undefined (reading 'onDidChangeTimeline')` 与 `CANNOT use API proposal: scmHistoryProvider` 提示不是 Mocha 断言失败：前者来自宿主未提供 Timeline 提案 API 时的可选提供者初始化，后者正是 2.2 修复覆盖的注册失败场景。**timeline 初始化异常未在本轮修复。**

## 6. 证据范围与未覆盖环境

| 类别 | 内容 |
|---|---|
| 本机实测 | Windows 10（10.0.19044）、Node.js 24.22.3、SVN 1.9.7；VS Code 1.120.0 与 1.150.0 全量测试各 554 passing；真实临时 SVN 仓库的提交、钩子、补丁与历史 API 注册失败测试；Chrome 180 项渲染检查 |
| 模拟 | jsdom 中的 Webview 脚本测试（commitMessage 17、logTable 63）；补丁回归中部分 dry-run 的 `U`/`G` 字母；Chrome 中模拟的 VS Code 消息接口；批量提交中模拟的第二个仓库拒绝与取消 |
| 仅实现、未实测 | POSIX 进程组终止与无后缀钩子脚本（Linux/macOS）；在 Linux/macOS 上的完整测试 |
| 未验证 | CI 使用的 SVN 1.14.5 与 VS Code 1.151.1 组合；macOS 测试宿主；大规模真实仓库（上万条日志或提交路径）的性能与内存；真实 VS Code Webview 在全部宿主主题下的外观 |
| 未执行 | Git 提交、推送、版本升级、VSIX 打包与发布 |

没有通过跳过用例、放松断言、增加重试次数或延长超时换取通过。

## 7. 下一版本优先事项、成本与验收条件

以下为建议方向，尚未实现或排期。

| 优先级 | 事项 | 用户影响与理由 | 预计成本 | 验收条件 |
|---|---|---|---|---|
| P0 | 跨平台 CI 完整复验（Windows / Linux / macOS，SVN 1.14.5 + VS Code 1.151+） | 本轮 POSIX 进程终止、钩子脚本与场景差异只在 Windows 1.9.7 实测 | 低（以 CI 运行与少量修复为主） | 三平台全量通过；留存真实 SVN dry-run 的 `U`/`G` 原始输出并据此确认补丁判定 |
| P0 | 提交结果确认的剩余边界 | 提交与取消、空输出、网络中断的时序仍有未覆盖路径 | 中 | 用可控延迟的子进程与模拟服务端覆盖“结果已返回后取消”“空输出时刷新过期”，断言不重复提交、不误报失败 |
| P1 | Timeline 与可选 SCM 历史 API 兼容性诊断 | 测试宿主持续记录 `onDidChangeTimeline` 初始化异常；真实用户可能看到空 Timeline 且无说明 | 中（需在支持与不支持提案 API 的宿主分别验证） | 区分“宿主不支持”与“实现错误”；不支持时不记录异常堆栈；支持的宿主中提交后时间线刷新正确 |
| P1 | 流式输出回调异常与进程终止失败路径 | 消费回调同步抛错时 `runCommand` 行为未验证；终止失败场景仅代码兜底 | 低到中 | 为 `onStdout` 抛错、`taskkill` 非零、进程已提前退出的竞争增加稳定测试，断言无句柄或监听器泄漏 |
| P1 | 在真实 VS Code Webview 中持续回归大清单与日志交互 | 本轮 Chrome 验证为模拟宿主；宽度、缩放和读屏仍依赖宿主 | 中（需要宿主自动化驱动） | 在真实宿主中验证查找预览、首匹配定位、窄侧栏和返回焦点；记录屏幕阅读器可读的 `aria-*` 属性 |
| P2 | 补丁与大量路径的状态查询性能 | 每个含 `U` 的补丁会额外执行一次实时状态查询；极大目标集合的耗时未量化 | 低到中 | 在 100、1,000 个目标下测量批处理耗时；确认不需要逐文件 `svn diff` |

## 8. 结论

本轮完成了 CI 暴露的跨平台问题修复、提交成功后刷新异常的隔离、两处路径交互改进，以及 Windows 双宿主全量测试、Chrome 渲染检查与正式构建。版本号保持 2.29.0，工作区包含 20 个已跟踪文件的修改，未提交。剩余风险集中在未实测的 POSIX/SVN 1.14.5 环境、提交与取消的时序边界，以及可选 Timeline API 的诊断。

## 9. 第七轮 P1 处理进展

本报告第 7 节列出的三项 P1 已在第七轮处理，详见 [SVN-Next 2.29.0 第七轮 P1 工程分析](SVN-Next-2.29.0-第七轮P1工程分析.md)：

- Timeline 与可选 SCM 历史 API 兼容性诊断：区分稳定与旧提案签名，宿主不支持时降级，测试宿主中 `onDidChangeTimeline` 初始化异常归零。
- 流式输出回调异常与进程终止失败路径：回调同步抛错原样拒绝并终止进程，`taskkill` 非零或异常回退 `child.kill()`，POSIX 负 PID 进程组。
- 真实 VS Code Webview 集成验证：1.150.0 与 1.120.0 各 18/18；过程中发现并修复极矮侧栏离开文件页再进入时丢失滚动位置的问题。

版本号仍为 2.29.0，未提交、推送或发布。
