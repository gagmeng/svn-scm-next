# Subversion source control for VS Code (SVN-Next)

> **SVN-Next** is a modified version of [johnstoncode.svn-scm](https://github.com/JohnstonCode/svn-scm) with additional features and updated dependencies for newer versions of VSCode and Node.js.

## Documentation

- **[用户使用指南 / User Guide (Chinese)](docs/%E7%94%A8%E6%88%B7%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md)** — an illustrated walkthrough of the current source, with screenshots from a real VS Code 1.120.0 host and a local SVN repository. The guide matches the published 2.30.1 release and keeps 2.28.0 screenshots for before/after comparison. Covers the SCM panel, staging area, changelists, branches & merges, checkout, patches, log table, incoming changes, blame, locks, property editing, conflict handling, AI features, settings export/import, and known limitations.

## What's Different

### 1. Ignore VSCode Exclude Rules

Two new settings allow you to bypass VSCode's built-in file exclusion rules, so SVN can manage files that VSCode or other tools normally hides:

- **`svn.sourceControl.ignoreFilesExclude`** — Ignore VSCode's `files.exclude` settings. Useful when development tools (e.g., Unity) hide certain files (like `.meta` files) in the explorer but you still need to manage them in SVN.
- **`svn.sourceControl.ignoreSearchExclude`** — Ignore VSCode's `search.exclude` settings.

### 2. SVN Command Hooks

A new simple hook system allows you to run custom commands before or after SVN operations. This is especially useful for tools like Unity that generate companion files (e.g., `.meta` files) that must be managed alongside the original files.

**Setting:** `svn.hooks.commands`

Each hook entry has:
- **`hook`** — Timing + command name, e.g., `preAdd`, `postAdd`, `preRemove`, `postRemove`, `preCommit`, `postCommit`, `preRevert`, `postRevert`, `preUpdate`, `postUpdate`
- **`command`** — The shell command to execute. Supports variable substitution.

**Abort behavior:** Any `pre*` hook (`preCommit`, `preAdd`, `preRemove`, `preRevert`, `preUpdate`) that exits with a non-zero code **cancels the operation** and shows the hook output as an error. `post*` hooks run after the operation already succeeded, so their failures are demoted to a warning notification plus output-channel log — they never make a successful operation look failed.

**Run frequency:** A hook command referencing per-file variables (`$(file)`, `$(fileName)`, `$(fileBaseName)`, `$(fileExt)`, `$(fileDir)`) runs **once per file**. A command using only `$(files)`/`$(cwd)`/`$(svn)` — or no variables at all — is identical for every file, so it runs **once per operation**, no matter how many files are involved.

**Supported Variables:**

| Variable | Description |
|---|---|
| `$(svn)` | Full svn executable path |
| `$(file)` | Full file path |
| `$(fileName)` | File name with extension |
| `$(fileBaseName)` | File name without extension |
| `$(fileExt)` | File extension (with dot) |
| `$(fileDir)` | Directory of the file |
| `$(files)` | All file paths (space-separated, quoted) |
| `$(cwd)` | Working directory |

**Example (Unity `.meta` file auto management):**
```json
"svn.hooks.commands": [
    {
        "hook": "postAdd",
        "command": "\"$(svn)\" add \"$(file).meta\""
    },
    {
        "hook": "preRemove",
        "command": "\"$(svn)\" del \"$(file).meta\""
    }
]
```

### 3. Localization (i18n)

Full Chinese (zh-cn) translation support for all settings and commands. VSCode will automatically display the appropriate language based on your locale setting.

### 4. AI Commit Message Generation

Generate commit messages using AI (GitHub Copilot, other VS Code Language Model providers, or a custom model service configured in the extension). With AI enabled, open the SCM **More Actions** menu or run `SVN: Generate Commit Message (AI)` from the command palette.

**From the commit message panel** (`Commit Selected…` / review dialog): the editor header carries a **Generate with AI** button (hidden when `svn.ai.enabled` is off). The prompt is built from the exact paths in the commit plan — diffs are collected per target with `--depth empty` and filtered to those exact paths, so a newly added parent directory never pulls in unselected files — with binary files listed by name when no textual diff exists, plus recent commit messages as style examples. An empty editor streams the message in as it is produced and stops touching the text the moment you type; an existing draft is never overwritten — the generated message is offered beside it (`Replace with AI message` / `Keep my draft`, Esc keeps the draft, and `Restore draft` brings the original back after a replacement). The status line shows the model used, lets you **Stop** (or press Esc) and **Retry**, notes when the diff was truncated or binary files were skipped, and offers **Open AI Model Settings** when no model is configured. Turning `svn.ai.enabled` off while the panel is open hides the button, aborts the in-flight request and discards late results, so an answer from before cannot land in a new draft after the feature is re-enabled.

**Settings:**

| Setting | Description |
|---|---|
| `svn.ai.enabled` | Enable/disable AI commit message generation and the Configure AI Models entry (default: `true`) |
| `svn.ai.model` | Model selection: the exact built-in model `id` written by `SVN: Select AI Model`, the `vendor/family` form (e.g., `copilot/gpt-4o`), or `custom:<id>` for a custom model. Leave empty for auto-select. |
| `svn.ai.customModels` | Custom model definitions (address, protocol, API key, model id, icon, options). Prefer editing through `SVN: Configure AI Models`; stored in user settings. |
| `svn.ai.prompt` | Custom prompt template. Use `{diff}` for diff content, `{language}` for VS Code locale and optionally `{history}` for the style-examples section. |
| `svn.ai.useHistoryStyle` | Feed recent commit messages into the prompt so the generated message matches the repository's writing style (default: `true`) |
| `svn.ai.historyCount` | How many recent commit messages are used as style examples (default: `10`, `0` disables) |

**Commands:**

- `SVN: Generate Commit Message (AI)` — Generate and fill commit message. On failure a Retry button regenerates; re-running the command regenerates a message you are not happy with. Inside the commit message panel, use **Generate with AI** / **Regenerate** instead: it generates from the panel's selected paths and offers the result next to an existing draft.
- `SVN: Select AI Model` — Choose which language model to use (built-in or custom).
- `SVN: Configure AI Models` — Open the visual AI Models panel: add, edit, test, duplicate or delete custom models (OpenAI-compatible Responses / Chat Completions or Anthropic Messages), with presets for Zhipu GLM, Kimi (Moonshot), DeepSeek, Volcengine Ark and MiniMax, SVG-only icons, failover chains (up to 4 hops before any text is returned), context/output token limits, reasoning/thinking effort, custom headers and extra parameters. **Import** and **Export** in the panel toolbar move custom models between machines as a JSON file: export leaves API keys out unless **Include API keys (plain text)** is ticked (credentials in URLs, headers and extra parameters are stripped from every export, and an export that would embed a key in another field is refused), and import reads the file first (up to 1 MB), then shows a preview table of each model, its server address (with `Address changed` and the old address on updates), whether it is added, updated or removed, how its API key is handled (`From file`, `Keep saved key` only for the same ID and service origin, `Clear old key`, `No key`, `Remove with model`), the default-model change and the skipped entries, and lets you **Merge** by ID or **Replace All** (which lists removed models and requires ticking a confirmation) before saving to user settings. All-or-nothing writes roll back on failure.
- **Log table AI group** — right-click a revision or changed-file row in the log table (or press `Shift+F10`) and open the **AI** group: `Ask AI…`, `Analyze this revision`, `Review this change`, `Explain the change's purpose`, `Suggest tests for this change`, plus `Analyze rA..rB` when a comparison anchor is pinned (file rows offer `Analyze this file change` and `Ask AI…`). Answers stream in the `SVN: AI Analysis` editor panel with follow-up questions, stop/retry, copy and Markdown export; the panel outlives the log table.

### 5. Staging Area (Virtual Changelist)

A Git-like staging workflow for SVN. Stage specific files before committing instead of using a file picker popup. Staged files are persisted across sessions.

**Commands:**

- `SVN: Stage` — Stage a file for commit
- `SVN: Unstage` — Unstage a file
- `SVN: Stage All` — Stage all changes
- `SVN: Unstage All` — Unstage all files

**Behavior:**

- **Commit Staged Changes** (Ctrl+Enter / Cmd+Enter) commits only the current working copy’s staged changes and required SVN paths. An empty staging area never falls back to all changes. If a template fills an empty message, review the proposed message and paths first.
- **Commit Selected…** works on the selection, not the staging area. Review the grouped paths, preview a read-only diff, or choose a previous message without overwriting an existing draft. The list is for review, not selection.
- Staged files persist across VS Code sessions via workspace state

### 6. File Decoration & Status Badges

Colored status letters in the SCM view and explorer/editor tabs, consistent with Git behavior:

- **SCM View** — Shows colored status letters (M, A, D, C, etc.) instead of SVG icons
- **Explorer & Editor Tabs** — File decoration badges show SVN status with colors

### 7. Incoming Changes View

Remote changes are shown in a dedicated **Incoming Changes** tree view under the SCM sidebar (instead of an SCM resource group), with:

- **Tree/List toggle** — Switch between folder tree and flat list view (`svn.incomingChanges.treeView`)
- **Update selected** — Update just the selected paths, including new files and their required parents. Selecting a directory property change does not pull other files or externals. Choose **Open Changes with HEAD** to review the property diff.
- **Switching branches** — Results from the previous branch are cleared. If automatic checks are off, refresh to see changes for the new branch.
- **Scope** — With multiple working copies, paths are grouped by working copy. The status bar counts changed paths, not revisions. Clicking it updates the entire current working copy.
- **Refresh** — Check even when automatic polling is disabled. A failed scan marks the previous result as stale and offers a retry.

### 8. Shelve / Unshelve (SVN 1.10+)

Shelve your working copy changes and restore them later, similar to Git's stash.

**Commands:**

- `SVN: Shelve Changes` — Shelve selected files with a name and optional message
- `SVN: Unshelve Changes` — Restore a previously shelved change set
- `SVN: Manage Shelves` — List, restore, or permanently delete shelves

**Requirements:** SVN 1.10 or later. Commands are hidden automatically on older versions.

### 9. Commit Template

Pre-fill the commit message input box with a template when it's empty.

**Setting:** `svn.commit.template`

- Inline text: `"fix: "` or `"[JIRA-123] "`
- File reference: `"file:///C:/templates/commit-template.txt"`

### 10. Pre-commit Checks

The `preCommit` hook can now **abort** a commit. If the hook command exits with a non-zero code, the commit is cancelled and the hook output is shown as an error.

**Example (run lint before commit):**
```json
"svn.hooks.commands": [
    {
        "hook": "preCommit",
        "command": "npm run lint"
    }
]
```

### 11. Working Copy Health Check

The status bar now shows warnings when the working copy needs attention:

- **Need cleanup** — Click to run `svn cleanup`
- **Incomplete** — Click to run `svn update` and finish checkout

### 12. Multi-repository Batch Operations

Workspaces with multiple SVN checkouts can now be updated or committed in one step.

**Commands:**

- `SVN: Update All Repositories` — Run `svn update` on every open repository
- `SVN: Commit All Staged Changes` — Review staged paths grouped by working copy and supply one message. Each working copy commits separately; check the committed, skipped and failed results before retrying.

### 13. Operation Queue Visibility

The status bar shows the name of the currently running operation (e.g., `Commit`, `Update`, `Status`) instead of a generic spinner.

### 14. Assign files to a changelist

Select files in **Changes**, right-click and choose **SVN: Set changelist** (`svn.changelist`). Pick an existing changelist or create one. VS Code's SCM resource groups do not support dropping files onto a changelist.

### 15. Settings Export / Import

Backup or migrate your SVN extension settings.

**Commands:**

- `SVN: Export SVN Settings` — Save all `svn.*` settings to a JSON file
- `SVN: Import SVN Settings` — Load settings from a JSON file

Custom models can also be moved on their own from the `SVN: Configure AI Models` panel: **Export** writes `svn-ai-models.json` (`kind: "svn-scm-next.ai-config"`, `version: 1`, `exportedAt`, `includesApiKeys` reflecting the keys actually present, `selectedModelId`, `models`) and **Import** accepts that file, the `{ values: { "svn.ai.customModels": [...] } }` file written by `SVN: Export SVN Settings`, a plain model array or `{ models: [...] }`. Exporting API keys is opt-in and written as plain text; without them the export strips URL userinfo and credential query parameters, sensitive headers and credential fields in extra parameters (keeping ordinary parameters such as `max_tokens`, `temperature` and `top_p`), and refuses to write a file if a model's key still appears in another field or the output would exceed 1 MB. Before anything is written, the import preview lists every model with its address change, key handling, default-model switch, workspace-override warning and skipped entries; **Replace All** shows the models to be removed, asks for an explicit confirmation and offers a backup of the user models first. Import changes user (Global) settings only and leaves a workspace-level model list and its selection untouched; removed or updated models also invalidate their old connectivity-test results. See [Import and export AI configuration](docs/用户使用指南.md#161-配置自定义模型configure-ai-models).

### 16. Create & Apply Patch

Close the patch round-trip: patches created with `SVN: Create Patch…` can be applied back onto the working copy.

**Commands:**

- `SVN: Create Patch…` — In the Source Control view, right-click one or more changed files and choose **Create Patch…** (also in the command palette): `svn diff` is written to the `.patch`/`.diff` file you pick in a save dialog, with raw bytes preserved so non-UTF-8 files still apply cleanly
- `SVN: Apply Patch…` — Pick a `.patch`/`.diff` file and apply it with `svn patch` (cancellable)

### 17. Advanced Log Search

Combine author, message keyword and date range in one log query — the TortoiseSVN-style log filter.

**Commands:**

- `SVN: Search Log (Advanced)…` — Wizard for author / keyword / date-range; results stream into the log window (cancellable)

### 18. Credential Management

Inspect and prune the accounts stored in VS Code SecretStorage for each repository.

**Commands:**

- `SVN: Manage Credentials` — List stored accounts, remove individual ones or clear all

### 19. Lock Management

See who holds the SVN file lock on the current file (owner, date, comment) and act on it.

**Commands:**

- `SVN: Manage Locks…` — Lock / steal (`lock --force`) / unlock / break (`unlock --force`) with lock-owner info
- `SVN: Unlock` — Plain unlock for the active file

### 20. Property Editing (svn:ignore / svn:externals)

Edit versioned properties directly instead of hand-running `svn propset`.

**Commands:**

- `SVN: Edit svn:ignore…` — Add a pattern or choose **Remove entries…** and check only the entries to remove. Removing all patterns deletes the property when saved.
- `SVN: Edit svn:externals…` — Entries sharing a revision or URL remain independent. New entries use `[-r REV] URL[@PEG] local-path`.

Both editors prompt for the first entry when the property is empty. Review the added, removed and retained counts before choosing **Save**. Cancelling discards the draft. If another tool changed the property while you were editing, saving stops instead of overwriting its changes. Reopen the editor to review the latest entries.

### 21. Inline Blame (Current Line)

GitLens-style blame at the end of the line the cursor is on, inside ordinary file editors — no separate blame tab needed. Blame data is fetched lazily per file, cached, and refreshed on save.

| Setting | Description |
|---|---|
| `svn.inlineBlame.enabled` | Show inline blame at the end of the current line (default: `true`) |

### 22. Patch Preview (dry-run)

`SVN: Apply Patch…` runs `--dry-run` before asking for confirmation. Preview and apply use the same snapshot, even if the original patch is regenerated. Cancel and reopen to use a newer patch. If the working copy changes and SVN skips paths or reports conflicts, check the reported paths before retrying: other changes may already have been applied.

### 23. File Properties (needs-lock / eol-style / keywords)

`SVN: Edit File Properties…` edits the file-level properties `svn:needs-lock` (toggle), `svn:eol-style` (`native`/`LF`/`CRLF`/`CR` or remove) and `svn:keywords` (`$Id$`/`$Date$`/`$Author$`/… expansion set). Also in the explorer context menu.

### 24. Repository Lock Overview

`SVN: Show Repository Locks` scans `svn status --show-updates` for entries locked on the *server* side — including locks held by others that the working copy alone cannot see — lists holder/date/comment, and offers breaking a lock (`unlock --force`, with a confirmation) or opening the file.

### 25. Merge Tracking (mergeinfo)

`SVN: Show Merge Info…` compares a chosen source branch against the current branch and reports the two lists `svn mergeinfo` maintains: revisions already merged and revisions still eligible — as a document you can read and copy from.

### 26. AI Changelog & Conflict Explanation

Two more uses of the configured language model (see `svn.ai.*`):

- `SVN: Generate Changelog (AI)` — pick a revision range (`100:200`), a date range, or the latest 50 commits; the log is condensed into a Markdown changelog draft opened in an editor.
- `SVN: Explain Conflict (AI)` — with a conflicted file open, the `.mine`/base/`.rN` artifacts svn left behind are analyzed: what each side changed, whether the changes overlap, and a concrete merge strategy.

### 27. Log Table: Revision Comparison, Line Statistics & Blame

- The sidebar shows two-line revision summaries. Open **Files** for details and press Esc to return. In a wide editor, drag the divider or use its arrow keys to resize the file pane.
- **Compare from here** or Ctrl/Cmd-click sets a comparison anchor. Click a second revision or select it with the arrow keys and press Enter. Diffs always run from older to newer.
- Filtering (`author:`, `path:`, `date:`) searches loaded revisions only. The anchor remains visible if filtered out. In the sidebar, press Esc to collapse the search without losing the filter. Hover over the search button for the query and match count. Load more manually, cancel a full load, or retry an interrupted request.

- Histories beyond ~1500 loaded revisions render as a window around the scroll position (spacer rows preserve scrollbar geometry) instead of mounting every row — scrolling a fully-loaded large history no longer stalls the webview. Keyboard navigation walks the data model and works across the whole list.
- Selecting a commit lists each changed file's line changes on the right (`+added −deleted ~modified`), with the commit total beside the file count. Counts come from `svn diff -c REV` against the repository root, are cached per revision, and show `—` for binary or property-only changes.
- Right-click a file in the changed-files panel → **Blame at this revision** opens blame for the file as it was at that commit.
- **AI analysis from the row menu** — with `svn.ai.enabled` on, the revision and file context menus carry an **AI** group: `Ask AI…` opens a small popover (context chips, suggestion chips, Enter sends, Shift+Enter newline, Esc cancels) for a free-form question; the fixed analyses live in the **AI** submenu (`Analyze this revision`, `Review this change`, `Explain the change's purpose`, `Suggest tests for this change`, and `Analyze rA..rB` when a comparison anchor is pinned; file rows add `Analyze this file change`). `Ask AI…` on a file row reads only that file's diff: if it cannot be collected the request fails with the reason instead of quietly sending the whole revision. Results open in the `SVN: AI Analysis` panel: streamed Markdown, follow-up questions, stop, retry, copy, Markdown export (`ai-analysis.md`), a view of the prepared diff, and notices when the diff was truncated or binary files were skipped. The menu and the popover close when the table loses focus or the page is hidden, without stealing focus back.

### 28. Hooks: merge / switch / patch

`preMerge`/`postMerge`, `preSwitch`/`postSwitch` and `prePatch`/`postPatch` join the existing hook points, with the same semantics: pre hooks gate the operation, post-hook failures surface as warnings only. A `--dry-run` patch preview does not fire hooks (nothing is modified).

### 29. Explorer Context Menu

Right-click any file or folder in the VS Code Explorer (single or multi-select) for SVN actions that used to require the SCM view:

- **Update** — runs `svn update` only on the selected paths (unversioned/ignored entries are skipped, a file plus its parent folder are de-duplicated).
- **Commit Selected…** — commits the selected paths only, including both ends of uncommitted moves/renames and newly added parent folders; untracked targets are reported, and an empty selection shows no empty commit dialog.
- **Diff with BASE** — compares the selection against BASE; missing files/folders are diffed as deletions against the empty side, moved/replaced entries are handled too.
- **Show Path Log** — opens the history of the selected file or folder.
- **SVN More Actions → Create Patch…** — writes the `svn diff` of the selected paths (including deletions) to a `.patch`/`.diff` file.

**SVN More Actions** also contains rename, changelist, property and lock actions. For **Revert Local Changes…**, choose a depth for folders, then confirm the working copies and paths. **Undo this revision** applies a reverse change locally; it does not erase repository history.

### 30. Blame Hover & Revision Changes

- **Hover tooltip** — hovering a blame line shows **Revision / Author / Date / Message** (the commit message is fetched in one batched `svn log` and cached per revision) and an **Open Revision Changes** link that opens the real side-by-side diff of that revision for the file (the first revision is diffed against the empty side; moved files fall back to the local working copy).
- **Blame tab links** — the blame tab additionally offers **Trace previous revision** and **Trace from previous revision** directly from the hover card; revision 1 hides the previous link.
- **Inline blame** — the end-of-line annotation (`author • rN`) is now a status-bar item that opens the revision changes on click; uncommitted lines show `Not committed yet`.
- **Binary files** — `svn blame` that reports `Skipping binary file` is retried with `--force`.

### 31. Out-of-Date Commit Recovery

When a commit fails because the working copy is out of date (`E155011` / `E160028` / `E170004`), the extension offers a modal choice instead of a raw error: **Update and Retry** (updates, then retries the commit once), **Update Only**, or **Cancel**. A second failure falls back to the normal error path. Covered for single-file, change, and batch commits.

### 32. Configurable Command Timeouts

Every spawned `svn` process now has a timeout, configurable by command category:

| Setting | Default | Applies to |
|---|---|---|
| `svn.timeout.local` | `120000` | local commands (status, info, diff, …) |
| `svn.timeout.network` | `300000` | commands that talk to the server (update, commit, log, blame, …) |
| `svn.timeout.status` | `120000` | status scans (remote change checks use `network`) |

`0` disables the timeout. On timeout the `svn` process is terminated and the operation reports `SVN operation timed out. Check your network connection or working copy state.`

### 33. Status Bar: Current Revision & Live Operation State

- The branch item shows `$(git-branch) branch@rNNN` (revision read from the working copy after the branch switch completes), with a tooltip naming the current revision, and `(Switching)` while a switch runs.
- The sync item shows localized progress/state text (`Switching branch…`, `Updating Revision...`, `Checking remote updates...`, `Running: {0}`, `Need cleanup`, `Incomplete (Need finish checkout)`, …) instead of only hardcoded English.
---

![GitHub Workflow Status (with branch)](https://img.shields.io/github/actions/workflow/status/gagmeng/svn-scm-next/main.yml?branch=master)
[![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)

[![CodeQL Security Scan](https://github.com/gagmeng/svn-scm-next/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/gagmeng/svn-scm-next/actions/workflows/github-code-scanning/codeql)
[![GitHub Security](https://img.shields.io/badge/GitHub-Secured-2ea44f?logo=github)](https://github.com/gagmeng/svn-scm-next/security)

# Prerequisites

> **Note**: This extension leverages your machine's SVN installation,\
> so you need to [install SVN](https://subversion.apache.org) first.

## Windows

If you use [TortoiseSVN](https://tortoisesvn.net/), make sure the option
**Command Line Tools** is checked during installation and
`C:\Program Files\TortoiseSVN\bin` is available in PATH.

## Feedback & Contributing

* Please report any bugs, suggestions or documentation requests via the
  [Issues](https://github.com/gagmeng/svn-scm-next/issues)
* Feel free to submit
  [pull requests](https://github.com/gagmeng/svn-scm-next/pulls)

## [Contributors](https://github.com/gagmeng/svn-scm-next/graphs/contributors)

# Features

> 📖 For a screenshot-by-screenshot walkthrough of every feature below, see the **[用户使用指南 / User Guide (Chinese)](docs/%E7%94%A8%E6%88%B7%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md)**.

### Checkout

You can checkout a SVN repository with the `SVN: Checkout` command in the **Command Palette** (`Ctrl+Shift+P`). You will be asked for the URL of the repository and the parent directory under which to put the local repository.

----

* Source Control View
* Quick Diffs in gutter
* Status Bar
* Create changelists
* Add files
* Revert edits
* Remove files
* Get a [file lock](https://svnbook.red-bean.com/en/1.7/svn.ref.svn.c.lock.html)
* Create branches
* Switch branches
* Create patches
* Diff changes
* Commit changes/changelists
* See commit messages
* [Get file URL at current revision](https://subversion.apache.org/docs/release-notes/1.6.html#historical-uris)

## Blame / Annotate

Right-click a file in the Explorer and select **SVN: Blame (Annotate)** to open an inline blame view in a new tab.

- **Line coloring** — Each revision group gets a distinct background color for easy visual scanning
- **Revision & Author** — Version numbers and author names displayed in the gutter area
- **Hover tooltips** — Hover any line to see revision details with quick-action links
- **Trace history** — Right-click to "Trace previous revision" or "Trace from previous revision" and navigate through blame history

**Commands:**

- `SVN: Blame (Annotate)` — Open blame view for a file
- `SVN: Clear Blame` — Close blame view
- `SVN: Trace Previous Revision` — (Blame view only) Blame up to the selected line's revision
- `SVN: Trace From Previous Revision` — (Blame view only) Blame up to one revision before the selected line's revision

## Settings
Here are all of the extension settings with their default values. To change any of these, add the relevant Config key and value to your VSCode settings.json file. Alternatively search for the config key in the settings UI to change its value.

<!--begin-settings-->
```js
{
  // Enable AI-powered commit message generation using VS Code Language Model API (e.g., GitHub Copilot)
  "svn.ai.enabled": true,

  // How many recent commit messages are fed to the AI as style examples (0 disables).
  "svn.ai.historyCount": 10,

  // Specify the language model to use in 'vendor/family' format (e.g., 'copilot/gpt-4o'). Leave null to auto-select the first available model.
  "svn.ai.model": null,

  // Custom prompt template for AI commit message generation. Use '{diff}' as placeholder for the diff content and '{language}' for the current VS Code locale (e.g., 'zh-cn', 'en'). Leave null to use the default prompt.
  "svn.ai.prompt": null,

  // Include recent commit messages in the AI prompt so the generated message matches the repository's writing style.
  "svn.ai.useHistoryStyle": true,

  // Whether auto refreshing is enabled
  "svn.autorefresh": true,

  // Preselect all files in the legacy commit picker. This does not change the scope of Commit Staged Changes or Commit Selected.
  "svn.commit.changes.selectedAll": true,

  // Check empty message before commit
  "svn.commit.checkEmptyMessage": true,

  // Commit message template. Inline text or a file:// URI pointing at a template file. Only used when the commit input box is empty.
  "svn.commit.template": "",

  // Set file to status resolved after fix conflicts
  "svn.conflicts.autoResolve": false,

  // Encoding of svn output if the output is not utf-8. When this parameter is null, the encoding is automatically detected. Example: 'windows-1252'.
  "svn.default.encoding": null,

  // The default location to checkout a svn repository.
  "svn.defaultCheckoutDirectory": null,

  // When a file is deleted, what SVN should do? `none` - Do nothing, `prompt` - Ask the action, `remove` - automatically remove from SVN
  "svn.delete.actionForDeletedFiles": "prompt"  // values: ["none","prompt","remove"],

  // Ignored files/rules for `svn.delete.actionForDeletedFiles`(Ex.: file.txt or **/*.txt)
  "svn.delete.ignoredRulesForDeletedFiles": [],

  // Controls whether to automatically detect svn externals.
  "svn.detectExternals": true,

  // Controls whether to automatically detect svn on ignored folders.
  "svn.detectIgnored": true,

  // Show diff changes using latest revision in the repository. Set false to use latest revision in local folder
  "svn.diff.withHead": true,

  // Whether svn is enabled
  "svn.enabled": true,

  // Try the experimental encoding detection
  "svn.experimental.detect_encoding": false,

  // Priority of encoding
  "svn.experimental.encoding_priority": [],

  // Url for the gravitar icon using the <AUTHOR>, <AUTHOR_MD5> and <SIZE> placeholders
  "svn.gravatar.icon_url": "https://www.gravatar.com/avatar/<AUTHOR_MD5>.jpg?s=<SIZE>&d=robohash",

  // Use garavatar icons in log viewers
  "svn.gravatars.enabled": true,

  // Hook commands for SVN operations. Each hook has a 'hook' name (e.g., preAdd, postAdd, preRemove, postRemove, preCommit, postCommit, preRevert, postRevert, preUpdate, postUpdate) and a 'command' to execute. Supports variables: $(file), $(fileName), $(fileBaseName), $(fileExt), $(fileDir), $(files), $(cwd), $(svnPath).
  "svn.hooks.commands": [],

  // Ignores the warning when SVN is missing
  "svn.ignoreMissingSvnWarning": false,

  // List of SVN repositories to ignore.
  "svn.ignoreRepositories": null,

  // Ignores the warning when working copy is too old
  "svn.ignoreWorkingCopyIsTooOld": false,

  // Show incoming changes as a folder tree instead of a flat list
  "svn.incomingChanges.treeView": true,

  // Show inline blame (author and revision) at the end of the current line in file editors.
  "svn.inlineBlame.enabled": true,

  // Regex to detect path for 'branches' in SVN URL, 'null' to disable. Subpath use 'branches/[^/]+/([^/]+)(/.*)?' (Ex.: 'branches/...', 'versions/...')
  "svn.layout.branchesRegex": "branches/([^/]+)(/.*)?",

  // Regex group position for name of branch
  "svn.layout.branchesRegexName": 1,

  // Set true to show 'branches/<name>' and false to show only '<name>'
  "svn.layout.showFullName": true,

  // Regex group position for name of tag
  "svn.layout.tagRegexName": 1,

  // Regex to detect path for 'tags' in SVN URL, 'null' to disable. Subpath use 'tags/[^/]+/([^/]+)(/.*)?'. (Ex.: 'tags/...', 'stamps/...')
  "svn.layout.tagsRegex": "tags/([^/]+)(/.*)?",

  // Regex to detect path for 'trunk' in SVN URL, 'null' to disable. (Ex.: '(trunk)', '(main)')
  "svn.layout.trunkRegex": "(trunk)(/.*)?",

  // Regex group position for name of trunk
  "svn.layout.trunkRegexName": 1,

  // Number of commit messages to log
  "svn.log.length": 50,

  // Maximum depth to find subfolders using SVN
  "svn.multipleFolders.depth": 4,

  // Allow to find subfolders using SVN
  "svn.multipleFolders.enabled": false,

  // Folders to ignore using SVN
  "svn.multipleFolders.ignore": ["**/.git","**/.hg","**/vendor","**/node_modules"],

  // Path to the svn executable
  "svn.path": null,

  // Only show previous commits for a given user. Requires svn >= 1.8
  "svn.previousCommitsUser": null,

  // Refresh remote changes on refresh command
  "svn.refresh.remoteChanges": false,

  // Check the remote repository every N seconds and show the number of changed paths in the status bar. Set to 0 for manual refresh only.
  "svn.remoteChanges.checkFrequency": 300,

  // Show the output window when the extension starts
  "svn.showOutput": false,

  // Show the update message when update is run
  "svn.showUpdateMessage": true,

  // Set left click functionality on changes resource state
  "svn.sourceControl.changesLeftClick": "open diff"  // values: ["open","open diff"],

  // Combine the svn external in the main if is from the same server.
  "svn.sourceControl.combineExternalIfSameServer": false,

  // Allow to count unversioned files in status count
  "svn.sourceControl.countUnversioned": true,

  // Hide unversioned files in Source Control UI
  "svn.sourceControl.hideUnversioned": false,

  // Ignore unversioned files like .gitignore, Configuring this will overlook the default ignore rule
  "svn.sourceControl.ignore": [],

  // Ignore VSCode's 'files.exclude' settings, only use SVN's own ignore rules. This prevents files hidden by VSCode's file explorer from being excluded from SVN operations.
  "svn.sourceControl.ignoreFilesExclude": false,

  // Changelists to ignore on commit
  "svn.sourceControl.ignoreOnCommit": ["ignore-on-commit"],

  // Changelists to ignore on status count
  "svn.sourceControl.ignoreOnStatusCount": ["ignore-on-commit"],

  // Ignore VSCode's 'search.exclude' settings, only use SVN's own ignore rules. This prevents files excluded from VSCode's search from being excluded from SVN operations.
  "svn.sourceControl.ignoreSearchExclude": false,

  // Timeout in milliseconds for local SVN commands (status, info, diff, etc.). 0 disables the timeout.
  "svn.timeout.local": 120000,

  // Timeout in milliseconds for SVN commands that contact the repository server (update, commit, log, blame, etc.). 0 disables the timeout.
  "svn.timeout.network": 300000,

  // Timeout in milliseconds for SVN status scans, including remote change checks. 0 disables the timeout.
  "svn.timeout.status": 120000,

  // Set to ignore externals definitions on update (add --ignore-externals)
  "svn.update.ignoreExternals": true
}
```
<!--end-settings-->
