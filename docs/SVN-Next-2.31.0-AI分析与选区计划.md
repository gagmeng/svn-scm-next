# SVN Next 2.31.0 AI 分析与选区计划

> 日期：2026-12-31 ｜ 基线：master `17e0843`（`package.json` 2.30.0）＋ 工作区未提交的 P0 改动 ｜ 本文只排计划，不改源码、不升版本、不 commit/push/release。

P0（日志表格右键 AI 分组、可流式且可追问的 AI 分析面板、自定义提问入口）已按上一轮方案实现并完成验证，本文先归档 P0 的落点与证据，再把 P1 的两项（SCM 面板“AI 审查暂存变更”、diff/编辑器选区“解释所选内容”）连同变更日志与冲突解释的流式/追问改造排成可执行计划，并列出 P2 排期与风险依赖。

## 1. 范围与依据

| 项 | 状态 | 用户入口 | 主要落点 |
| --- | --- | --- | --- |
| P0 右键 AI 分组 | 已实现并验证 | 日志表格 commit 行/文件行右键 → AI 子菜单 | `media/log-table.js`、`src/historyView/logTableController.ts`、`src/historyView/logTableHtml.ts` |
| P0 AI 分析面板与追问 | 已实现并验证 | 右键任意 AI 动作/自定义提问 | `src/ai/aiAnalysisPanel.ts`、`src/ai/analysisContext.ts`、`src/ai/analysisHtml.ts`、`media/ai-analysis.js`、`scss/ai-analysis.scss` |
| P1-a 审查暂存变更 | 计划 | SCM 标题栏 / `Staged Changes` 分组右键 | 新命令 `svn.reviewStagedChanges`、`AnalysisKind` 增 `staged` |
| P1-b 解释所选内容 | 计划 | 编辑器/diff 编辑器右键、命令面板 | 新命令 `svn.explainSelection`、`AnalysisKind` 增 `selection` |
| P1-c 变更日志与冲突解释补流式与追问 | 计划 | 命令面板 `svn.generateChangelog` / `svn.explainConflict` | `src/commands/generateChangelog.ts`、`src/commands/explainConflict.ts` 改走分析面板 |
| P2 五项 | 排期（不实现） | 见第 7 节 | 见第 7 节 |

P0 的公共资产：`AiAnalysisPanel.open(request)`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L147)）承载会话、流式节流回发、停止/重试、追问、复制/导出 Markdown、披露确认、模型未配置入口；`AnalysisContextCollector.collect`（[analysisContext.ts](../src/ai/analysisContext.ts#L153)）按 `AnalysisKind` 收集上下文并统一做 `prepareAnalysisDiff`（截断/二进制剥离/GBK 解码）；`IAnalysisContext`（[analysisContext.ts](../src/ai/analysisContext.ts#L52)）是宿主与页面之间的上下文契约。P1 的三个子项都应复用这条管线，而不是另起弹窗。

## 2. P0 已完成摘要（归档）

### 2.1 实现落点

- 日志表格右键 AI 组：commit 行固定 `analyzeRevision/reviewRevision/purposeRevision/testsRevision`，存在 `compareFrom` 锚点时首项追加 `analyzeRange`，另设 `Ask AI…` 浮层；文件行提供 `analyzeFile`（[log-table.js](../media/log-table.js#L2067)、[log-table.js](../media/log-table.js#L2209)）。浮层 `#askPopover` 收集问题后走 `askRevision/askFile`，与控制器 `AI_ACTIONS`（[logTableController.ts](../src/historyView/logTableController.ts#L22)）对应。
- 路由与状态：`ITableState` 增 `aiEnabled/aiModelName`（[logTableController.ts](../src/historyView/logTableController.ts#L51)），监听 `customModelStore.onDidChange` 刷新；`runAiAction`（[logTableController.ts](../src/historyView/logTableController.ts#L484)）校验 `svn.ai.enabled`、取 `provider.getCachedLog(key)`、传 `provider.aiDisclosureMemento()` 给面板；`ai.enabled=false` 时菜单不显示、路由拒绝并提示。
- 分析面板：`AiAnalysisPanel`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L131)）`load`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L242)）→ `collect` → `buildFirstPrompt`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L575)）→ `generateChat` 逐块回发（60ms 节流）；`ask/retry/stop`、`transcriptMarkdown`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L641)）、`exportMarkdown`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L701)）；页面脚本 `media/ai-analysis.js`，样式 `scss/ai-analysis.scss`（`.model-chip` 用 `var(--fg)` 修复对比度）。
- 上下文：revision 用 `r-1:r`、file 用仓库根 URL 路径、range 归一化 older/newer、ask 先 file 后 revision；空 diff/二进制/路径不属于修订等以 `AnalysisUnavailableError`（[analysisContext.ts](../src/ai/analysisContext.ts#L27)）给出信息提示。
- diff 预处理：`MAX_DIFF_LENGTH=10000`（[diffCollector.ts](../src/ai/diffCollector.ts#L10)）、`stripBinarySectionsWithReport`（[diffCollector.ts](../src/ai/diffCollector.ts#L31)）、`truncateHeadAndTail`（[diffCollector.ts](../src/ai/diffCollector.ts#L77)）、`decodeDiffBuffer`（[diffCollector.ts](../src/ai/diffCollector.ts#L154)）。

### 2.2 验证证据

| 用例/脚本 | 结果 |
| --- | --- |
| `npm test`（宿主 1.120.0，`.verify/p0-ai-contrast/full-1.120.0.log`） | 639 passing (3m)，exit 0 |
| `CODE_VERSION=1.150.0 npm test`（`.verify/p0-ai-contrast/full-1.150.0.log`） | 639 passing (3m)，exit 0 |
| 新增测试 `aiAnalysis.test.ts` / `aiAnalysisPanel.test.ts` / `logTable.test.ts` / `logTableView.test.ts` | 21 / 5 / 70 / 24 passing |
| 8 主题对比度 `.verify/p0-ai-contrast/verify.cjs` | 424 checks ALL PASS（40 张截图） |
| 高对比 `.verify/p0-ai-contrast/forced-colors.cjs` | FORCED COLORS PASS |
| 既有脚本 `check-random.cjs` / `other-check.cjs` / `discover-contrast.cjs` | 64 / 448 / 144 全通过 |
| prettier / eslint / tsc / `npm run test-compile` | 通过 |
| l10n 双侧键（`l10nCoverage.test.ts`） | 通过；P0 新增 58 键两 bundle 同步且 zh≠en |

## 3. P1-a：SCM 面板“AI 审查暂存变更”

### 3.1 目标与用户流程

用户在 SCM 标题栏或 `Staged Changes` 分组右键选择“审查暂存变更 (AI)”，打开既有的“SVN: AI 分析”面板，流式输出对当前暂存 diff 的审查意见，并可继续追问、停止、重试、复制/导出 Markdown。空暂存、`svn.ai.enabled=false`、未同意披露、模型未配置、diff 过长、二进制文件被跳过都要有明确反馈并沿用既有文案风格。

### 3.2 复用与改动点

- 命令新名 `svn.reviewStagedChanges`，`extends Command`，`super("svn.reviewStagedChanges", { repository: true })`；`execute(repository)` 内先判 `configuration.get("ai.enabled", true)`，关闭时 `window.showErrorMessage(l10n.t("AI features are disabled in settings (svn.ai.enabled)."))` 并返回。
- 暂存文件集合取自 `repository.stagedChanges.resourceStates` 过滤 `Status.UNVERSIONED`/`Status.IGNORED`（与 `collectDiff` 一致，[diffCollector.ts](../src/ai/diffCollector.ts#L177)）；diff 通过 `repository.patchBuffer(filePaths)`（[repository.ts](../src/repository.ts#L1325) → [svnRepository.ts](../src/svnRepository.ts#L1536)）取得，失败按 `SvnError` 走 `handleSvnError(error, "reviewStagedChanges", repository.root)`（[svnErrorHandler.ts](../src/svnErrorHandler.ts#L14)）。未暂存变更与已暂存变更分开，只审查 `stagedChanges` 组，与 `svn.unstage`/`svn.unstageAll` 的 `scmResourceGroup == staged` 语义一致。
- 需要扩展 `diffCollector`：当前 `collectDiff` 只返回 `{diff,fileCount,truncated}` 丢掉了 `skippedBinary`。计划给 `ICollectedDiff`（[diffCollector.ts](../src/ai/diffCollector.ts#L161)）增加 `skippedBinary: string[]`（调用方 `decodeDiffBuffer` 直接拿 `IDecodedDiff`），或为 P1 新增 `collectStagedDiff(repository)` 返回 `decodeDiffBuffer(buffer)` 原始三字段交由 `prepareAnalysisDiff` 处理。后者不改动 `generateCommitMessage` 现有行为，风险更低，推荐后者并在注释注明与 `collectDiff` 的关系。
- 上下文：`IAnalysisContext` 增 `kind: "staged"`；`label` 建议 `Staged changes`（l10n 新键），`chips` 为 `[{0} files]`（单数 `1 file` 另行判断），`meta` 放 `fileCount/truncated/skippedBinary`，不含 `revision/author/date`；`repoUrlForPath` 不适用（无需仓库 URL）。
- 面板扩展：`AnalysisKind` union（[analysisContext.ts](../src/ai/analysisContext.ts#L17)）加 `"staged"`；`AnalysisContextCollector.collect` switch（[analysisContext.ts](../src/ai/analysisContext.ts#L153)）新增分支，直接接收 `Repository` 而非 `IRemoteRepository + logTarget`；`IAiAnalysisRequest`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L41)）放宽为 `{ repo?: IRemoteRepository; logTarget?: Uri; entry?: ISvnLogEntry; kind; preset?; args; prebuiltContext?: IAnalysisContext; memento? }` 或新增 `IAiPrebuiltRequest`，`load`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L242)）在有 `prebuiltContext` 时跳过 collector 与 `revisionBuffer`；`buildFirstPrompt`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L575)）的 `revision` 行按 kind 分支（staged 改 `- Scope: staged changes ({0} files)`），`presetLabel`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L392)）加 staged 默认 `Review the staged changes`；`transcriptMarkdown` 元数据行同样分支。
- 页面：`IAnalysisSessionState.kind`（[analysisHtml.ts](../src/ai/analysisHtml.ts#L126)）由 `"revision" | "file" | "range" | "ask"` 扩为含 `"staged" | "selection" | "changelog" | "conflict"`（建议抽出 `export type AnalysisKind` 共用）；`media/ai-analysis.js` 的 `renderHeader` meta 行按 `state.kind === "range"` / `"ask"` 已有分支外补 staged 走 `changes` 行；`previousKey` 已含 `kind`，切换会话无需另改。`ANALYSIS_ICONS` 可复用现有 sparkle/check。
- 披露：`load` 已有 `ensureAiDisclosure(request.memento)`；命令侧用 `repository.memento`（[repository.ts](../src/repository.ts#L124)，底层 `workspaceState`，[source_control_manager.ts](../src/source_control_manager.ts#L104)）或沿用 `provider.aiDisclosureMemento()`。先披露再收集 diff：未同意不读取暂存内容，符合现有 `ensureAiDisclosure(repository)`（[generateCommitMessage.ts](../src/commands/generateCommitMessage.ts#L57)）语义。
- 截断与二进制披露：`prepareAnalysisDiff` 已给 `truncated`/`skippedBinary`，页面 `#notice` 渲染 `The diff was long: only the head and the tail were sent to the model.` 与 `Binary files were skipped: {0}`（既有键），无需新增面板文案；命令层是否额外 `showInformationMessage` 不必要，面板内提示即可。
- 空暂存：`No staged changes to review.`（l10n 新键）经 `AnalysisUnavailableError` 走既有“信息提示 + 面板 error=message”；或直接 `showInformationMessage` 不打开面板（二者选一，建议后者，与 `generateCommitMessage` 的空暂存处理一致）。

### 3.3 命令四处登记

| 位置 | 内容 |
| --- | --- |
| `src/commands.ts` | `registerCommands`（[commands.ts](../src/commands.ts#L87)）末尾 `new ReviewStagedChanges()`，置于现有 `GenerateChangelog`/`ExplainConflict` 附近 |
| `package.json` `contributes.commands` | `svn.reviewStagedChanges`，`category: "SVN"`，`title: "%command.svn.reviewStagedChanges.title%"`，`icon: "$(sparkle)"`；置于 `svn.generateChangelog` 前（L654 附近） |
| `package.nls.json` / `package.nls.zh-cn.json` | `command.svn.reviewStagedChanges.title`：en `Review Staged Changes (AI)` / zh `审查暂存更改 (AI)`，按字母序插入 L155-156 附近，zh≠en |
| `package.json` `contributes.menus` | `scm/title`（L1075 段）`group: "1_message@3"`，`when: "config.svn.enabled && config.svn.ai.enabled && scmProvider == svn"`（跟随 `svn.generateCommitMessage` `1_message@1`、`svn.configureAIModels` `1_message@2`）；`scm/resourceGroup/context`（L1189 段）加 `{ "command": "svn.reviewStagedChanges", "when": "config.svn.enabled && config.svn.ai.enabled && scmProvider == svn && scmResourceGroup == staged", "group": "staged@1" }`，不放 `inline` 组。`p0Explorer.test.ts` 对 `scm/resourceGroup/context` 有精确断言，需同步核对（见第 8 节） |

`svn.ai.enabled` 关闭时 `when` 条件隐藏菜单，命令仍保留命令面板入口并给出既有错误文案，与 `svn.generateCommitMessage` 的 `when` 条件一致（`config.svn.ai.enabled`）。

### 3.4 测试与验收

| 用例（建议新增到 `src/test/`） | 断言 |
| --- | --- |
| `reviewStagedChanges.test.ts` 上下文收集 | 仅取 `stagedChanges` 且过滤 UNVERSIONED/IGNORED；空暂存给出提示不打开面板；`svn.ai.enabled=false` 拒绝；`patchBuffer` 抛 `SvnError` 走 `handleSvnError`；二进制段被剥离进 `skippedBinary`；超 10000 字符 `truncated=true` |
| manifest 断言（`p0Explorer.test.ts` 同款） | `commands` 有 `svn.reviewStagedChanges`、NLS en/zh 存在且 zh≠en、`scm/title` 与 `scm/resourceGroup/context` 条目与 when 精确匹配 |
| `aiAnalysisPanel.test.ts` 增项 | `prebuiltContext` 路径不触发 `diffRangeBuffer`；staged 首轮提示包含 `Scope: staged changes` 与 diff；追问保留完整对话；`transcriptMarkdown` 首行含 `Staged changes` |
| jsdom `aiAnalysis.test.ts` 增项 | 页面收到 `kind:"staged"` 时 meta 行渲染 `Staged changes` 与 `changes` 行、`#contextDiff` 可展开、`previousKey` 按 kind 重置 |
| 对比度脚本扩展 | `.verify/p0-ai-contrast/verify.cjs` 增加 staged 会话状态（8 主题）与 forced-colors |

验收：SCM 标题栏与暂存分组均出现入口且可触发；面板流式、追问、停止/重试、复制/导出与 P0 行为一致；空暂存/AI 关闭/披露未同意/模型未配置/截断/二进制均有明确文案；全部测试双宿主 639+N 通过，l10n 覆盖通过。

## 4. P1-b：diff/编辑器选区“解释所选内容”

### 4.1 目标与用户流程

用户在普通编辑器选中一段代码，或在 diff 编辑器（`svn:` 版本对比、`tempsvnfs:` 日志表格两修订 diff）左侧/右侧选中一段内容，右键“解释所选内容 (AI)”（或命令面板执行 `svn.explainSelection`），打开分析面板流式解释选中内容，并可追问。无选区、无活动编辑器、无法归属仓库、选中内容过长都有明确提示。

### 4.2 现有能力与约束

- 选区读取：`window.activeTextEditor.selection` 与 `document.getText(range)`；行号从 `selection.start.line + 1` 到 `selection.end.line + 1`（1-based）。命令可用 `Command.getUriFromActiveTab()`（[command.ts](../src/commands/command.ts#L66)）或 `window.activeTextEditor.document.uri`；`TabInputTextDiff` 的 `original`（左）与 `modified`（右）在命令参数中区分，但对选区解释两者都是 `file`/`svn`/`tempsvnfs`。
- diff 编辑器上下文键（1.150.0 与 1.120.0 宿主 workbench 实测均存在）：`isInDiffEditor`、`isInDiffLeftEditor`、`isInDiffRightEditor`、`originalResourceScheme`、`resourceScheme`、`editorHasSelection`、`editorTextFocus`；**不存在** `modifiedResourceScheme`。因此 `when` 条件不能直接写右侧 scheme，需用 `resourceScheme`（当前/右侧编辑器 scheme）与 `isInDiffRightEditor` 区分。git 扩展 `editor/context` 的参考写法是 `isInDiffEditor && isInDiffRightEditor && !isEmbeddedDiffEditor && resourceScheme == file`。
- URI scheme 处理：
  - `file`：直接取 `document.uri.fsPath`，用 `sourceControlManager.getRepository(uri)`（[source_control_manager.ts](../src/source_control_manager.ts#L419)）或 `runByRepository([uri], fn)`（[command.ts](../src/commands/command.ts#L192)）定位仓库；读取用 `document.getText()`（编辑器已按文件编码解码），无需再 `decodeText`。
  - `svn`：`fromSvnUri(uri)`（[uri.ts](../src/uri.ts#L8)）取 `fsPath` 与 `extra.revision`/`extra.ref`，同样可归属仓库；`document.getText()` 直接可用，上下文标出 `r{revision}` 与路径。
  - `tempsvnfs`：`openDiff`/`downloadFile`/`createTempSvnRevisionFile` 生成 `tempsvnfs:/{md5(path)}/r{rev}_{basename}` 或 `tempsvnfs:/empty/{name}`（[common.ts](../src/historyView/common.ts#L427)、[common.ts](../src/historyView/common.ts#L574)、[temp_svn_fs.ts](../src/temp_svn_fs.ts#L214)），`createTempDocument` 生成 `tempsvnfs:/doc-*`（[temp_svn_fs.ts](../src/temp_svn_fs.ts#L227)）——**URI 中没有原始仓库路径**，无法反查原始路径与仓库。计划取舍：首版仅对 `file` 与 `svn` 提供入口（`when` 限定 `resourceScheme == file || resourceScheme == svn`），`tempsvnfs` 的日志表格 diff 选区在 P2 通过给 `logTableController.compareRevisions`（[logTableController.ts](../src/historyView/logTableController.ts#L541)）额外打开带 `svn:` 版本的一侧或由日志表格右键把路径+修订作为参数传入 `svn.explainSelection` 来补齐；若用户对 `tempsvnfs` 选区触发命令，给出 `This diff is a temporary view; open the revision from the log table and try again.`（l10n 新键）的信息提示。
- 归属仓库：`runByRepository` 对选区 Uri 分组，单仓库直接执行；多仓库时若活动编辑器 Uri 属于某仓库即可确定；`svn:` 的 `fsPath` 用 `Uri.file(fsPath)` 交给 `getRepository`。`showLogForPath` 的 `editor/context` when 是 `config.svn.enabled && svnOpenRepositoryCount != 0 && resourceScheme == file`，可参照。
- 披露：`ensureAiDisclosure(repository)`；在读取选区文本之前完成。
- 内容上限与截断：复用 `MAX_DIFF_LENGTH=10000` 或新增选区上限（建议 `MAX_SELECTION_LENGTH=10000`，超出用 `truncateHeadAndTail`），面板 `#notice` 已有 `The diff was long: only the head and the tail were sent to the model.` 可复用或新增 `The selection was long: only its beginning and end were sent to the model.`（l10n 新键）。空选区（`isEmpty` 或 trim 为空）给出 `Select some text to explain.`（l10n 新键）信息提示，不打开面板。
- 上下文：`IAnalysisContext` 增 `kind: "selection"`；`label` 建议 `Selection · {basename}`（或文件相对路径 + 行号）；`chips` 为行号区间 `L{start}-L{end}`（l10n 模板）；`meta` 含 `path, revision?, action?, selectionStart, selectionEnd, languageId`；`diff` 字段放选区内容包裹为 ` ```{languageId} ... ``` ` 代码块（与 `buildFirstPrompt` 的 `Unified diff:` 段并存，或新增 `code` 字段并在 `buildFirstPrompt` 输出 `Selected content (lines {0}-{1} of {2}):`）；`skippedBinary=[]`。可选附带 `svn diff -r BASE:WORKING` 或该行 `blame` 作为辅助上下文，首版可不做，仅用选区文本 + 文件路径 + 行号，避免 diff 管线（`diffRangeBuffer` 对工作副本需要 `repoUrlForPath`）引入额外仓库访问。
- 面板扩展：`AnalysisKind` union 加 `"selection"`；`AiAnalysisPanel` 接收预构造 `IAnalysisContext`（同 P1-a 的 `prebuiltContext` 机制）；`buildFirstPrompt` 对 `kind === "selection"` 输出 `File:`/`Lines:`/`Revision:`（若有）与 `Selected content:` 代码块；`presetLabel` 加 selection 默认 `Explain the selected content`；`transcriptMarkdown` 元数据含文件/行号。

### 4.3 命令四处登记

| 位置 | 内容 |
| --- | --- |
| `src/commands.ts` | 新增 `ExplainSelection extends Command`（`super("svn.explainSelection", { repository: true })` 或 `{ repository: false }` 自行解析活动编辑器，推荐 `{ repository: true }` 复用 `createRepositoryCommand` 的多仓库选择逻辑，但活动编辑器 Uri 优先于命令参数）；注册于 `registerCommands` 末尾 |
| `package.json` `contributes.commands` | `svn.explainSelection`，`category: "SVN"`，`title: "%command.svn.explainSelection.title%"`，`icon: "$(comment-discussion)"`；NLS `command.svn.explainSelection.title`：en `Explain Selection (AI)` / zh `解释所选内容 (AI)` |
| `package.json` `contributes.menus` `editor/context`（L1363 段） | `{ "command": "svn.explainSelection", "when": "config.svn.enabled && svnOpenRepositoryCount != 0 && editorHasSelection && ((!isInDiffEditor && (resourceScheme == file || resourceScheme == svn)) || (isInDiffEditor && (resourceScheme == file || resourceScheme == svn)))", "group": "svn@4" }`（`isInDiffEditor` 与外层条件同构，可简化为 `config.svn.enabled && svnOpenRepositoryCount != 0 && editorHasSelection && (resourceScheme == file || resourceScheme == svn)`；`editorHasSelection` 在 diff 左右两侧都会反映当前选区）；与 `editor/title` 的 `svn.blame`（`!svnBlameActive && resourceScheme == file`）不冲突；**不要**改 `explorer/context`、`scm/title` 的 navigation 组与 `inline` 组，避免触犯 `p0Explorer.test.ts` 精确断言 |
| 命令面板 | 无需 `commandPalette` 隐藏规则；无选区时命令给出提示 |

### 4.4 测试与验收

| 用例（建议新增 `src/test/explainSelection.test.ts`） | 断言 |
| --- | --- |
| 选区解析 | 普通 `file` 编辑器选区取文本与 1-based 行号；`svn:` 文档取 `fsPath`+`extra.revision`；空选区提示不打开；`tempsvnfs` 给出临时视图提示不打开 |
| 仓库归属 | 单仓库直接打开；多仓库按活动 Uri 定位；`getRepository` 无结果时走 `pickRepository` 或提示 |
| 披露与长度 | 未同意披露不读取选区（`ensureAiDisclosure` 先于 `getText`）；超长选区截断且 `truncated=true`；`svn.ai.enabled=false` 拒绝并给既有文案 |
| 上下文/提示词 | `IAnalysisContext.kind="selection"`、chips 行号、首轮提示含 `File:`/`Lines:`/`Selected content:`；`buildFirstPrompt` 语言指令仍为 `Answer in the language matching the locale code: ${env.language}. Use Markdown.` |
| manifest | `svn.explainSelection` 在 `commands`、NLS 两文件且 zh≠en、`editor/context` 条目精确匹配（不触碰既有组） |
| jsdom/对比度 | 页面 `kind:"selection"` 渲染 meta 行与代码块，8 主题与 forced-colors 通过 |

验收：普通编辑器与 `svn:` diff 编辑器选区均可触发；面板解释可流式追问；无选区/临时视图/AI 关闭/未披露/超长均有明确反馈；不回归任何既有测试与 manifest 断言。

## 5. P1-c：变更日志与冲突解释补流式与追问

### 5.1 现状

- `GenerateChangelog`（[generateChangelog.ts](../src/commands/generateChangelog.ts#L19)）：命令面板弹出输入框（`Revision range (e.g. 100:200) or date range (YYYY-MM-DD~YYYY-MM-DD); empty = latest 50 commits`），范围校验（`/^\d+\s*:\s*\d+$/`、`/^HEAD/i`、`parseDateRangeInput`，非法给 `Invalid range. Use 100:200, HEAD:150, or YYYY-MM-DD~YYYY-MM-DD.`），`ensureAiDisclosure(repository)`（[generateChangelog.ts](../src/commands/generateChangelog.ts#L57)），`window.withProgress` 内 `repository.plainLogAdvancedStreaming(...)`（[repository.ts](../src/repository.ts#L1421)）取日志（上限 `MAX_RANGE_COMMITS=200`/`DEFAULT_COMMITS=50`），单轮 `ai.generateText(prompt, progress, token)`（[generateChangelog.ts](../src/commands/generateChangelog.ts#L96)）把结果写入 `tempsvnfs:/CHANGELOG-draft.md`（[generateChangelog.ts](../src/commands/generateChangelog.ts#L104)）并 `vscode.open`。
- `ExplainConflict`（[explainConflict.ts](../src/commands/explainConflict.ts#L38)）：`window.activeTextEditor` 必须为 `file`（`Open the conflicted file first.`），`repository.getTextConflictInputs(filePath)`（[repository.ts](../src/repository.ts#L1271) → [svnRepository.ts](../src/svnRepository.ts#L2170)）取 base/current/incoming，`readSide` 用 `readFile`+`decodeText`（[encoding.ts](../src/encoding.ts#L305)）且每侧上限 `MAX_CHARS_PER_SIDE=8000`（超出 `slice(0,8000)+"\n…(truncated)"`），缺失给 `Conflict artifact files are missing or unreadable.`，`ensureAiDisclosure(repository)`（[explainConflict.ts](../src/commands/explainConflict.ts#L74)），单轮 `ai.generateText(prompt, progress, token)`（[explainConflict.ts](../src/commands/explainConflict.ts#L96)）写 `tempsvnfs:/conflict-explanation.md`（[explainConflict.ts](../src/commands/explainConflict.ts#L104)），`isCancellationError` 静默（[explainConflict.ts](../src/commands/explainConflict.ts#L111)），其他错误 `handleSvnError(error, "explainConflict", repository.root)`（[explainConflict.ts](../src/commands/explainConflict.ts#L114)）。
- 两者都没有流式输出、没有追问、结果只落临时文档；`AIProvider.generateText`（[aiProvider.ts](../src/ai/aiProvider.ts#L259)）已有 `onChunk` 回调，但命令传了 `undefined`。

### 5.2 改造方案

- 新增通用 kind：`AnalysisKind` 加 `"changelog"` 与 `"conflict"`；`AnalysisContextCollector.collect` 对二者不做仓库 diff 收集，而是接收 `prebuiltContext`（同 P1-a/P1-b），由命令完成日志获取/冲突文件读取后组装 `IAnalysisContext`（`kind`, `label`, `chips`, `diff`/`content`, `truncated`, `skippedBinary`, `meta`）。
- `GenerateChangelog`：保留输入框、范围校验、`ensureAiDisclosure`、空日志 `No commits found in the given range.`、`MAX_RANGE_COMMITS`/`DEFAULT_COMMITS` 与 `plainLogAdvancedStreaming`；把组装好的日志文本作为 `prebuiltContext` 交给 `AiAnalysisPanel.open({ kind: "changelog", preset: "analyze", prebuiltContext, memento: repository.memento })`，由面板统一流式（`generateChat` + 60ms 节流）、停止/重试/追问/复制/导出。首轮指令改为 `changelog` 专用 `PRESET_INSTRUCTIONS`/`CHANGELOG_INSTRUCTION` 保留现有“分组 Features/Bug Fixes/Other、保留修订号、使用提交消息语言、不编造条目”的要求；`diff` 字段存日志原文（`truncated` 标记超长），`meta` 含 `range`/`commitCount`。
- `ExplainConflict`：保留编辑器检查、`getTextConflictInputs`、`readSide`/`decodeText`、每侧 8000 上限、无产物/缺失提示、`ensureAiDisclosure`；组装 `prebuiltContext`（`diff` 字段为 `=== BASE ===` / `=== MINE ===` / `=== THEIRS ===` 三段，`meta` 含 `path, base/current/incoming 是否截断`），走面板 `kind:"conflict"` 流式输出与追问，首轮指令保留现有 4 点要求（MINE 相对 BASE、THEIRS 相对 BASE、是否重叠、合并策略）；`handleSvnError` 仍在读取冲突输入失败时使用。
- 兼容性取舍：既有命令行为是写 `tempsvnfs:` 临时文档供用户查看/编辑。建议面板打开后仍保留“导出 Markdown”（已有 `exportMarkdown`），并在面板加载时把最终结果同步/或提供“在编辑器中打开 Markdown”按钮写回 `tempsvnfs:/CHANGELOG-draft.md` / `tempsvnfs:/conflict-explanation.md`，避免破坏依赖该虚拟文档路径的用户习惯与文档（`docs/用户使用指南.md` 15.5/16.5/16.6 明确描述了 `tempsvnfs:/conflict-explanation.md`）；若判定无需兼容，则更新指南与 `CHANGELOG.md`。建议首版：面板内完成，命令结束后不再自动 `vscode.open` 虚拟文档，但在面板 `exportMarkdown` 之外增加 `openAsDocument`（新 l10n 键 `Open as Markdown document`）写回原有 `tempsvnfs:` 路径以保留能力，指南同步说明。
- 错误与取消：面板已有 `isCancellationError`/停止（`Cancelled.`）、`isModelConfigError` 打开设置入口、普通错误重试；命令层的 `isCancellationError` 静默、`Failed to generate changelog: {0}` 仅保留给日志收集/输入校验阶段的异常。

### 5.3 测试与验收

| 用例 | 断言 |
| --- | --- |
| `generateChangelog` 改造 | 输入范围解析（合法/非法/空）、`plainLogAdvancedStreaming` 参数与上限、空日志提示、披露确认、`open` 收到 `kind:"changelog"` 与正确日志文本/提交数、不再调用单轮 `generateText` |
| `explainConflict` 改造 | 非 file 编辑器提示、无冲突输入信息提示、缺失 base/incoming 警告、`decodeText` 与每侧 8000 截断、`open` 收到 `kind:"conflict"` 与三段文本、`handleSvnError` 在收集失败时触发 |
| 面板 | `kind:"changelog"/"conflict"` 首轮提示保留原有指令要点（分组/修订号/不编造；BASE/MINE/THEIRS 4 点）；流式、追问带原始提示词、停止/重试、复制/导出；`transcriptMarkdown` 标题与 meta 正确 |
| 兼容 | 若保留 `openAsDocument`：点击后 `tempsvnfs:/CHANGELOG-draft.md` 与 `tempsvnfs:/conflict-explanation.md` 写入并可 `vscode.open` |
| 文档 | `docs/用户使用指南.md` 15.5、16.5、16.6 与 `README.md` 第 26 节更新为“分析面板流式可追问”；`CHANGELOG.md` 记录 |
| 回归 | 全部既有测试（含 `l10nCoverage.test.ts`）通过；不删除任何原有 l10n 键（`Generating changelog…`、`Explaining conflict…` 可保留作面板标题或进度文案） |

验收：`svn.generateChangelog` 与 `svn.explainConflict` 输出改为分析面板流式、可追问、可停止重试复制导出；原有输入校验、空/缺失提示、披露、错误处理不回归；原虚拟文档路径若保留则行为不变。

## 6. 公共改动清单（P1 三个子项共用）

| 文件 | 改动 |
| --- | --- |
| [analysisContext.ts](../src/ai/analysisContext.ts#L17) | `AnalysisKind` 扩为 `"revision" \| "file" \| "range" \| "ask" \| "staged" \| "selection" \| "changelog" \| "conflict"`；`IAnalysisContext.meta` 增 `fileCount/selectionStart/selectionEnd/languageId/commitCount/range/baseTruncated...`（均可选）；`AnalysisContextCollector.collect` 增 staged 分支（或新增 `collectStaged`），其余新 kind 由 `prebuiltContext` 直通 |
| [aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L41) | `IAiAnalysisRequest` 增 `prebuiltContext?: IAnalysisContext`，`repo/logTarget/entry` 对 prebuilt 场景可选；`load`（#L242）优先 `prebuiltContext`；`buildFirstPrompt`（#L575）按 kind 分支输出 `Scope/File/Lines/Range/Revision` 与代码块/日志/冲突三段；`presetLabel`（#L392）、`firstUserText`（#L417）、`transcriptMarkdown`（#L641）按 kind 分支；`PRESET_INSTRUCTIONS`（#L108）增 `changelog`/`conflict` 专用指令或 `KIND_INSTRUCTIONS` |
| [analysisHtml.ts](../src/ai/analysisHtml.ts#L126) | `IAnalysisSessionState.kind` 改用共享 `AnalysisKind`；新增 l10n 字符串键（`Open as Markdown document`、`Staged changes`、`Selection`、`Lines {0}-{1}`、`Changelog`、`Conflict`、空暂存/空选区/临时视图提示等） |
| `media/ai-analysis.js` | `renderHeader` meta 行按新 kind 渲染；`previousKey` 已含 kind；上下文面板 `#contextDiff` 对非 diff 文本（选区/日志/冲突）沿用 `<pre>` 渲染并保持可展开 |
| `scss/ai-analysis.scss` | 如需新 meta 行/代码块样式，沿用既有 token，需过 8 主题对比度与 forced-colors |
| `src/commands.ts` | 注册 `ReviewStagedChanges`、`ExplainSelection` |
| `package.json` | `contributes.commands` 两条、`menus` 的 `scm/title`、`scm/resourceGroup/context`、`editor/context`（不改 `explorer/context`、不改 `scm/title` navigation 组、不改 `inline` 组） |
| `package.nls.json` / `package.nls.zh-cn.json` | `command.svn.reviewStagedChanges.title`、`command.svn.explainSelection.title`，zh≠en，字母序 |
| `l10n/bundle.l10n.json` / `l10n/bundle.l10n.zh-cn.json` | 新增键两文件同步且 zh≠en（`l10nCoverage.test.ts` 静态校验）；不得只加一侧 |

## 7. P2 排期（不实现）

| 优先级 | 事项 | 用户影响与理由 | 预计成本 | 验收条件 |
| --- | --- | --- | --- | --- |
| P2-1 | 影响/风险分析预设 | 在 `PRESET_INSTRUCTIONS`（[aiAnalysisPanel.ts](../src/ai/aiAnalysisPanel.ts#L108)）增 `risk`（或 `impact`）预设：调用方/接口/测试/回滚风险评估；日志表格右键 AI 组加“风险分析”一项，复用同一面板 | 小（预设 + 1 个菜单项 + 1 条 l10n + 测试） | 菜单与命令可用；首轮指令输出固定小节；追问可继续；双宿主测试通过 |
| P2-2 | Blame 单行解释 | 在行内 Blame/悬停（[blameHover.ts](../src/blameHover.ts#L40) 的 MarkdownString 可信命令、[inlineBlameProvider.ts](../src/inlineBlameProvider.ts#L30) 当前行 `savedLine`（#L153））加“解释此行 (AI)”链接/命令：取该行 blame 修订、`repository.blame`/`logRevisions`（[repository.ts](../src/repository.ts#L1083)、[repository.ts](../src/repository.ts#L1099)）与 `svn show` 该文件内容，组装 `prebuiltContext` 打开面板 | 中（blame 缓存复用、修订文件读取、行号定位） | 悬停链接与命令可用；未提交行给出提示；解释含修订信息与改动意图；面板可追问 |
| P2-3 | Incoming Changes 摘要 | 右键单个 incoming 变更（[incomingChangesProvider.ts](../src/historyView/incomingChangesProvider.ts#L103)）或 Repository 节点生成“AI 摘要”：基于 `remoteChangeStatuses`/`remoteSnapshotUrl`（[repository.ts](../src/repository.ts#L133)、[repository.ts](../src/repository.ts#L135)）与 `refreshRemoteChangesNow`，把变更文件列表（及可选的远端片段）交给面板；`pullIncomingChange` 已验证多选处理（[pullIncomingChange.ts](../src/commands/pullIncomingChange.ts)） | 中（远端文件内容获取受限，首版仅摘要变更列表） | `view/item/context` 新条目仅在 `view == incomingChanges` 显示；单文件与多选摘要可用；无被更新分支/无远端信息时给提示；可追问 |
| P2-4 | 日志自然语言筛选 | 在 `#filter`（[log-table.js](../media/log-table.js#L161) `parseQuery`、#L247 `entryMatchesQuery`、#L307 `visibleEntries`）之上增加自然语言解析为既有字段语法（`author:`/`path:`/`date:` + 自由词），例如“上周张三改的 trunk 下的提交”转为 `author:张三 date:2026-12-22..2026-12-28 path:trunk`；解析失败回退为当前字面筛选并提示；纯本地解析规则（无需模型）优先，AI 解析作为可选增强 | 中（规则/词典、日期相对表达、筛选 chip 展示与清除） | 常见中文/英文时间与作者路径表达可转为等价查询并显示解析结果；不改变现有字面筛选语义；无网络依赖 |
| P2-5 | 多选区间分析 | `commitsTable` 现为单选 `selectedRevision` + Ctrl/Meta 单击 `compareFrom` 锚点（[log-table.js](../media/log-table.js#L1988)-#L2010），`analyzeRange` 仅两修订。改为 Ctrl/Shift 多选连续修订（`aria-multiselectable`），右键“分析所选区间”把 `older..newer`（首尾修订）或逐修订件传给面板 range 分析/变更日志 | 中（多选状态、键盘交互、与 compareFrom 兼容、右键菜单条件） | Ctrl/Shift 多选可用且有选中样式；单选用原有行为；区间分析取首尾修订并显示所选数量；对比度与键盘可达性通过 |

## 8. 风险与依赖

| 风险/依赖 | 说明 | 缓解 |
| --- | --- | --- |
| `p0Explorer.test.ts` 精确 manifest 断言 | 该测试对 `explorer/context`、`scm/title` navigation 组、`scm/resourceState/context`、`scm/resourceGroup/context` 的条数与内容做精确断言；P1-a 新增 `scm/title` `1_message@3` 与 `scm/resourceGroup/context` 新条目后断言会失败 | 实施时同步更新断言，仅新增本计划条目，不改既有条目的 group/when |
| `tempsvnfs` URI 无法反查原路径 | 日志表格/版本 diff 的临时文件 URI（`tempsvnfs:/{md5}/rN_x`、`/empty/x`、`/doc-*`）不含原始路径与修订 | P1-b 首版限定 `file` 与 `svn` scheme，`tempsvnfs` 给提示；P2 由调用方传路径+修订或改开 `svn:` 一侧补齐 |
| 上下文键与宿主版本差异 | `isInDiffEditor`/`isInDiffRightEditor`/`originalResourceScheme`/`editorHasSelection` 在 1.120.0 与 1.150.0 均存在，`modifiedResourceScheme` 不存在；`when` 依赖当前编辑器 `resourceScheme` | `when` 用 `resourceScheme == file \|\| resourceScheme == svn` + `editorHasSelection`；不引用不存在的键；双宿主实机验证 |
| 面板 `kind` 联合类型同步 | `AnalysisKind`、`IAnalysisSessionState.kind`、`collect` switch、`buildFirstPrompt`/`presetLabel`/`firstUserText`/`transcriptMarkdown`、`media/ai-analysis.js` header 渲染、`previousKey` 同时依赖 kind | 抽出共享 `AnalysisKind` 类型；用 `Record<AnalysisKind, ...>` 或穷尽 switch 让 tsc 报缺漏；每增 kind 同步 5 处并加 jsdom 用例 |
| `collectDiff` 未返回 `skippedBinary` | `ICollectedDiff` 仅 `{diff,fileCount,truncated}`，P1-a 若直接复用会丢失二进制披露 | 新增 `collectStagedDiff` 返回 `decodeDiffBuffer` 原始字段并交 `prepareAnalysisDiff`，或给 `ICollectedDiff` 加可选 `skippedBinary`；不改 `generateCommitMessage` 现有行为 |
| l10n 双侧同步 | `l10nCoverage.test.ts` 静态校验两 bundle 键集合相同、zh 非空且不等于 en、`src/**/*.ts` 中 `l10n.t("...")` 字面量必须存在 | 每加一键同时编辑 `l10n/bundle.l10n.json` 与 `l10n/bundle.l10n.zh-cn.json`；新 NLS 标题键 zh≠en；提交前 `SVN_TEST_GREP=l10nCoverage npm test` |
| `ai.enabled=false` 路由 | 面板 `open` 与控制器路由都已检查；新命令需在 `execute` 入口检查并给既有文案 `AI features are disabled in settings (svn.ai.enabled).` | 与 `runAiAction`/`open` 相同检查；菜单 `when` 用 `config.svn.ai.enabled` 隐藏 |
| 披露时机 | 未同意披露不得读取暂存 diff/选区/冲突文件 | `load` 已有 `ensureAiDisclosure(request.memento)`；prebuilt 场景要求调用方先 `ensureAiDisclosure(repository)` 再收集并传 `memento`，或面板在 `prebuiltContext` 时仍先检查披露（建议命令侧先检查，避免已收集的内容进入内存） |
| 现有测试无命令覆盖 | `generateChangelog`/`explainConflict` 当前无直接命令测试（只有 `searchLogAdvanced.test.ts` 覆盖 `parseDateRangeInput`）；改造前先补行为基线测试 | 先加针对现有行为的测试（输入校验、提示、`generateText` 调用），再替换为面板流式并断言 |
| 文档同步 | `docs/用户使用指南.md` 15.5 仍写 `tempsvnfs:/conflict-explanation.md`，16.5/16.6 描述命令面板行为；`README.md` 第 26 节、`CHANGELOG.md` 需同步 | P1-c 完成时同步更新；不升版本不产生 2.31.0 发版说明（或按发布流程再写） |

## 9. 验收与验证清单（每个子项完成时执行）

1. 命令四处登记：`src/commands.ts` `registerCommands`、`package.json` `contributes.commands`/`menus`、`package.nls.json`、`package.nls.zh-cn.json`（NLS 标题 zh≠en、字母序）。
2. l10n：`l10n/bundle.l10n.json` 与 `l10n/bundle.l10n.zh-cn.json` 同步新增键；`SVN_TEST_GREP=l10nCoverage npm test` 通过。
3. 编译与静态检查：`npm run test-compile`（`tsc -p ./ && npm run build:css`）、prettier、eslint 通过；测试前 `unset ELECTRON_RUN_AS_NODE`；改动 `scss/` 时确保 `css/` 重建。
4. 定向测试：`SVN_TEST_GREP=<name> npm test` 通过；随后双宿主全量（`npm test` 与 `CODE_VERSION=1.150.0 npm test`），不得跳过/放松断言/加重试/延长超时换通过。
5. UI 验证：复用 `.verify/p0-ai-contrast/verify.cjs` 扩展新 kind 的 8 主题对比度与 `.verify/p0-ai-contrast/forced-colors.cjs`；必要时在 `.verify/` 下新建子目录放临时脚本与截图（不改源码外的构建产物）。
6. 文档：`docs/用户使用指南.md` 相关章节、`README.md`、`CHANGELOG.md` 同步；本文档更新状态。
7. 未获指示不 commit/push/release/升版本。

## 10. 待办清单

- [ ] P1-a 预研：给 `diffCollector` 增 `collectStagedDiff`（或 `ICollectedDiff.skippedBinary`），补测试
- [ ] P1-a 上下文与面板：`AnalysisKind` 增 `staged`，`IAiAnalysisRequest.prebuiltContext`，`buildFirstPrompt`/页面 meta 分支
- [ ] P1-a 命令：`ReviewStagedChanges`，四处登记，空暂存/AI 关闭/披露/`handleSvnError`
- [ ] P1-a 测试与对比度：`reviewStagedChanges.test.ts`、manifest、面板、jsdom、8 主题/forced-colors
- [ ] P1-b 选区解析：`file`/`svn`/`tempsvnfs` 分支、行号、仓库归属、空选区/超长/披露
- [ ] P1-b 上下文与面板：`AnalysisKind` 增 `selection`，代码块与行号 meta，`buildFirstPrompt` 分支
- [ ] P1-b 命令：`ExplainSelection`，四处登记（`editor/context` 不改既有组），双宿主 `when` 验证
- [ ] P1-b 测试与对比度：`explainSelection.test.ts`、manifest、面板、jsdom、8 主题/forced-colors
- [ ] P1-c 基线：先为 `GenerateChangelog`/`ExplainConflict` 现状补测试
- [ ] P1-c 改造：`kind:"changelog"/"conflict"` 走面板流式与追问，保留输入校验/提示/披露/错误处理；决定虚拟文档兼容（`openAsDocument`）
- [ ] P1-c 测试与文档：命令/面板/追问/兼容测试，指南 15.5/16.5/16.6、README 第 26 节、CHANGELOG
- [ ] P1 收尾：双宿主全量测试、对比度与 forced-colors、文档状态更新
- [ ] P2 排期确认后再逐项开任务（P2-1 至 P2-5）

## 11. 结论

P0 的右键 AI 分组、流式分析面板与追问已交付并经双宿主 639 用例、8 主题 424 项对比度与 forced-colors 验证。P1 三项均可在不改动 P0 公共管线语义的前提下扩展：P1-a 与 P1-b 通过 `prebuiltContext`/新 `AnalysisKind` 复用面板和上下文管线，P1-c 把两个单轮命令迁移到同一面板获得流式与追问。排期建议按 P1-a → P1-b → P1-c 顺序执行（依赖关系最少、每项独立可验收），P2 五项在 P1 全部通过后按表中优先级逐项确认。

---

*本文档为计划文档，未修改任何源码、未升级版本、未提交/推送/发布。*

