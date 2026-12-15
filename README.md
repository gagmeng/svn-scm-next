# Subversion source control for VS Code (SVN-Next)

> **SVN-Next** is a modified version of [johnstoncode.svn-scm](https://github.com/JohnstonCode/svn-scm) with additional features and updated dependencies for newer versions of VSCode and Node.js.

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

Generate commit messages using AI (GitHub Copilot or other VS Code Language Model providers). Click the ✨ button in the SCM title bar or run `SVN: Generate Commit Message (AI)` from the command palette.

**Settings:**

| Setting | Description |
|---|---|
| `svn.ai.enabled` | Enable/disable AI commit message generation (default: `true`) |
| `svn.ai.model` | Model selection, either the exact model `id` written by `SVN: Select AI Model` or the `vendor/family` form (e.g., `copilot/gpt-4o`). Leave empty for auto-select. |
| `svn.ai.prompt` | Custom prompt template. Use `{diff}` for diff content, `{language}` for VS Code locale and optionally `{history}` for the style-examples section. |
| `svn.ai.useHistoryStyle` | Feed recent commit messages into the prompt so the generated message matches the repository's writing style (default: `true`) |
| `svn.ai.historyCount` | How many recent commit messages are used as style examples (default: `10`, `0` disables) |

**Commands:**

- `SVN: Generate Commit Message (AI)` — Generate and fill commit message. On failure a Retry button regenerates; re-running the command regenerates a message you are not happy with.
- `SVN: Select AI Model` — Choose which language model to use

### 5. Staging Area (Virtual Changelist)

A Git-like staging workflow for SVN. Stage specific files before committing instead of using a file picker popup. Staged files are persisted across sessions.

**Commands:**

- `SVN: Stage` — Stage a file for commit
- `SVN: Unstage` — Unstage a file
- `SVN: Stage All` — Stage all changes
- `SVN: Unstage All` — Unstage all files

**Behavior:**

- Commit uses staged files directly (no popup)
- Staged files persist across VS Code sessions via workspace state

### 6. File Decoration & Status Badges

Colored status letters in the SCM view and explorer/editor tabs, consistent with Git behavior:

- **SCM View** — Shows colored status letters (M, A, D, C, etc.) instead of SVG icons
- **Explorer & Editor Tabs** — File decoration badges show SVN status with colors

### 7. SCM Graph Integration

Integrated with VS Code's built-in **Source Control Graph** view. Commit history is displayed directly in the SCM sidebar with full diff support.

### 8. Timeline Integration

File history is displayed in VS Code's native **Timeline** panel (Explorer sidebar). Right-click any SVN-managed file and select "Open Timeline" to view its commit history with:

- **Auto-follow editor** — Timeline automatically updates when switching files
- **Pagination** — Built-in scroll-to-load-more support
- **Diff viewing** — Click any commit to open a diff view
- **Markdown tooltips** — Rich hover information with author, date, message, and file stats
- **Context menu** — Open specific revision, copy revision number, copy message

### 9. Incoming Changes View

Remote changes are shown in a dedicated **Incoming Changes** tree view under the SCM sidebar (instead of an SCM resource group), with:

- **Tree/List toggle** — Switch between folder tree and flat list view (`svn.incomingChanges.treeView`)
- **Pull individual files** — Update selected incoming changes without a full `svn update`
- **Refresh** — Manually refresh incoming changes

### 10. Shelve / Unshelve (SVN 1.10+)

Shelve your working copy changes and restore them later, similar to Git's stash.

**Commands:**

- `SVN: Shelve Changes` — Shelve selected files with a name and optional message
- `SVN: Unshelve Changes` — Restore a previously shelved change set
- `SVN: Manage Shelves` — List, restore, or permanently delete shelves

**Requirements:** SVN 1.10 or later. Commands are hidden automatically on older versions.

### 11. Commit Template

Pre-fill the commit message input box with a template when it's empty.

**Setting:** `svn.commit.template`

- Inline text: `"fix: "` or `"[JIRA-123] "`
- File reference: `"file:///C:/templates/commit-template.txt"`

### 12. Pre-commit Checks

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

### 13. Working Copy Health Check

The status bar now shows warnings when the working copy needs attention:

- **Need cleanup** — Click to run `svn cleanup`
- **Incomplete** — Click to run `svn update` and finish checkout

### 14. Multi-repository Batch Operations

Workspaces with multiple SVN checkouts can now be updated or committed in one step.

**Commands:**

- `SVN: Update All Repositories` — Run `svn update` on every open repository
- `SVN: Commit All Staged Changes` — Commit staged files across all repositories with a single message

### 15. Operation Queue Visibility

The status bar shows the name of the currently running operation (e.g., `Commit`, `Update`, `Status`) instead of a generic spinner.

### 16. Changelist Drag & Drop

Drag files from the **Changes** group and drop them onto a **Changelist** group to assign them. Uses VS Code's proposed drag-and-drop API; silently disabled on hosts without support.

### 17. Settings Export / Import

Backup or migrate your SVN extension settings.

**Commands:**

- `SVN: Export SVN Settings` — Save all `svn.*` settings to a JSON file
- `SVN: Import SVN Settings` — Load settings from a JSON file

### 18. Create & Apply Patch

Close the patch round-trip: patches created with `SVN: Create Patch…` can be applied back onto the working copy.

**Commands:**

- `SVN: Create Patch…` — In the Source Control view, right-click one or more changed files and choose **Create Patch…** (also in the command palette): `svn diff` is written to the `.patch`/`.diff` file you pick in a save dialog, with raw bytes preserved so non-UTF-8 files still apply cleanly
- `SVN: Apply Patch…` — Pick a `.patch`/`.diff` file and apply it with `svn patch` (cancellable)

### 19. Advanced Log Search

Combine author, message keyword and date range in one log query — the TortoiseSVN-style log filter.

**Commands:**

- `SVN: Search Log (Advanced)…` — Wizard for author / keyword / date-range; results stream into the log window (cancellable)

### 20. Credential Management

Inspect and prune the accounts stored in VS Code SecretStorage for each repository.

**Commands:**

- `SVN: Manage Credentials` — List stored accounts, remove individual ones or clear all

### 21. Lock Management

See who holds the SVN file lock on the current file (owner, date, comment) and act on it.

**Commands:**

- `SVN: Manage Locks…` — Lock / steal (`lock --force`) / unlock / break (`unlock --force`) with lock-owner info
- `SVN: Unlock` — Plain unlock for the active file

### 22. Property Editing (svn:ignore / svn:externals)

Edit versioned properties directly instead of hand-running `svn propset`.

**Commands:**

- `SVN: Edit svn:ignore…` — Multi-pick patterns to remove, add new ones; empty list deletes the property
- `SVN: Edit svn:externals…` — Same workflow for externals (`local-path URL` entries)

### 23. Inline Blame (Current Line)

GitLens-style blame at the end of the line the cursor is on, inside ordinary file editors — no separate blame tab needed. Blame data is fetched lazily per file, cached, and refreshed on save.

| Setting | Description |
|---|---|
| `svn.inlineBlame.enabled` | Show inline blame at the end of the current line (default: `true`) |

### 24. Patch Preview (dry-run)

`SVN: Apply Patch…` now previews first: a `--dry-run` reports exactly which files the patch would touch and which would conflict — without modifying the working copy — then a confirmation dialog applies it. Cancelling either the preview or the apply kills the `svn` process.

### 25. File Properties (needs-lock / eol-style / keywords)

`SVN: Edit File Properties…` edits the file-level properties `svn:needs-lock` (toggle), `svn:eol-style` (`native`/`LF`/`CRLF`/`CR` or remove) and `svn:keywords` (`$Id$`/`$Date$`/`$Author$`/… expansion set). Also in the explorer context menu.

### 26. Repository Lock Overview

`SVN: Show Repository Locks` scans `svn status --show-updates` for entries locked on the *server* side — including locks held by others that the working copy alone cannot see — lists holder/date/comment, and offers breaking a lock (`unlock --force`, with a confirmation) or opening the file.

### 27. Merge Tracking (mergeinfo)

`SVN: Show Merge Info…` compares a chosen source branch against the current branch and reports the two lists `svn mergeinfo` maintains: revisions already merged and revisions still eligible — as a document you can read and copy from.

### 28. AI Changelog & Conflict Explanation

Two more uses of the configured language model (see `svn.ai.*`):

- `SVN: Generate Changelog (AI)` — pick a revision range (`100:200`), a date range, or the latest 50 commits; the log is condensed into a Markdown changelog draft opened in an editor.
- `SVN: Explain Conflict (AI)` — with a conflicted file open, the `.mine`/base/`.rN` artifacts svn left behind are analyzed: what each side changed, whether the changes overlap, and a concrete merge strategy.

### 29. Log Table: Virtualized Rendering & Blame Jump

- Histories beyond ~1500 loaded revisions render as a window around the scroll position (spacer rows preserve scrollbar geometry) instead of mounting every row — scrolling a fully-loaded large history no longer stalls the webview. Keyboard navigation walks the data model and works across the whole list.
- Right-click a file in the changed-files panel → **Blame at this revision** opens blame for the file as it was at that commit.

### 30. Hooks: merge / switch / patch

`preMerge`/`postMerge`, `preSwitch`/`postSwitch` and `prePatch`/`postPatch` join the existing hook points, with the same semantics: pre hooks gate the operation, post-hook failures surface as warnings only. A `--dry-run` patch preview does not fire hooks (nothing is modified).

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
  // Whether auto refreshing is enabled
  "svn.autorefresh": true,

  // Select all files when commit changes
  "svn.commit.changes.selectedAll": true,

  // Check empty message before commit
  "svn.commit.checkEmptyMessage": true,

  // Commit message template. Inline text or a file:// URI pointing at a template file. Only used when the commit input box is empty.
  "svn.commit.template": "",

  // Set file to status resolved after fix conflicts
  "svn.conflicts.autoResolve": null,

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
  "svn.experimental.detect_encoding": null,

  // Priority of encoding
  "svn.experimental.encoding_priority": [],

  // Url for the gravitar icon using the <AUTHOR>, <AUTHOR_MD5> and <SIZE> placeholders
  "svn.gravatar.icon_url": "https://www.gravatar.com/avatar/<AUTHOR_MD5>.jpg?s=<SIZE>&d=robohash",

  // Use garavatar icons in log viewers
  "svn.gravatars.enabled": true,

  // Ignores the warning when SVN is missing
  "svn.ignoreMissingSvnWarning": null,

  // List of SVN repositories to ignore.
  "svn.ignoreRepositories": null,

  // Ignores the warning when working copy is too old
  "svn.ignoreWorkingCopyIsTooOld": null,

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
  "svn.multipleFolders.enabled": null,

  // Folders to ignore using SVN
  "svn.multipleFolders.ignore": ["**/.git","**/.hg","**/vendor","**/node_modules"],

  // Path to the svn executable
  "svn.path": null,

  // Only show previous commits for a given user. Requires svn >= 1.8
  "svn.previousCommitsUser": null,

  // Refresh remote changes on refresh command
  "svn.refresh.remoteChanges": null,

  // Set the interval in seconds to check changed files on remote repository and show in statusbar. 0 to disable
  "svn.remoteChanges.checkFrequency": 300,

  // Show the output window when the extension starts
  "svn.showOutput": null,

  // Show the update message when update is run
  "svn.showUpdateMessage": true,

  // Set left click functionality on changes resource state
  "svn.sourceControl.changesLeftClick": "open diff"  // values: ["open","open diff"],

  // Combine the svn external in the main if is from the same server.
  "svn.sourceControl.combineExternalIfSameServer": null,

  // Allow to count unversioned files in status count
  "svn.sourceControl.countUnversioned": true,

  // Hide unversioned files in Source Control UI
  "svn.sourceControl.hideUnversioned": null,

  // Ignore unversioned files like .gitignore, Configuring this will overlook the default ignore rule
  "svn.sourceControl.ignore": [],

  // Changelists to ignore on commit
  "svn.sourceControl.ignoreOnCommit": ["ignore-on-commit"],

  // Changelists to ignore on status count
  "svn.sourceControl.ignoreOnStatusCount": ["ignore-on-commit"],

  // Set to ignore externals definitions on update (add --ignore-externals)
  "svn.update.ignoreExternals": true,

  // Custom hooks for SVN commands. preCommit hooks that exit with a non-zero code will abort the commit.
  "svn.hooks.commands": []
}
```
<!--end-settings-->
