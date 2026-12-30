## 2.30.0 (2026-12-30)

### Features

* **Visual custom model configuration (`SVN: Configure AI Models`)** — a new AI Models panel in the editor area (command palette, or the sliders icon on the SCM title bar when `svn.ai.enabled` is on) lists every custom model as a card with a vector SVG icon, display name, model ID, protocol chips (OpenAI / Anthropic, Responses / Chat Completions / Messages, Custom headers, Extra parameters), the resolved request URL, context-window and max-output tags, a fallback tag and the latest connectivity-test summary. Cards offer test, edit, duplicate and delete (with an in-panel confirmation), the current card carries a `Current` badge, and `Set as Current` / `Use Auto Select` switch or clear the selection. A search box filters by name, model ID, address or detected brand, and a first-run empty state guides the first model.
* **Add / edit dialog with presets, discovery and SVG-only icons** — five service presets (**Zhipu GLM**, **Kimi (Moonshot)**, **DeepSeek**, **Volcengine Ark** and **MiniMax**) fill the endpoint, protocol, model ID and brand SVG for the selected model type, and Anthropic presets include their required `anthropic-beta` header. The dialog supports OpenAI (Responses `/v1/responses` or Chat Completions `/v1/chat/completions`) and Anthropic Messages (`/v1/messages`) services, a live preview of the final request URL, full-URL mode, masked API keys with a `Clear Key` / `Keep Key` toggle, **Fetch Models** (OpenAI `/v1/models` with `/models` fallback, Anthropic `/v1/models` pagination), a searchable icon picker built only from inline SVG brand marks and generic symbols (no emoji), failover targets, context-window and max-output token limits, reasoning / thinking effort, and collapsible advanced options for custom request headers and extra request parameters. Validation errors are shown inline under each field. `Save and Test` runs a streaming `1..120` connectivity test on the card with speed, first-token latency, total time, output tokens, an estimated flag and a truncated response preview.
* **Add several discovered models at once** — after **Fetch Models**, every returned model has a checkbox (`role="checkbox"`) that stays expanded while checked, a filter keeps checked items, and the bottom bar shows `N selected`, `Clear selection` and `Add Selected (N)`. Clicking a model name still fills the model ID and display name as before; clicking **Add Selected** creates one custom model per checked model ID with the shared form settings (display name defaults to each model ID), validating the shared fields first, saving once and reporting `N models added.` on success.
* **Custom models in every AI feature** — `svn.ai.model` accepts `custom:<id>` and the commit-message, changelog and conflict-explanation commands then call the configured service. A failover chain tries up to 4 further models only while the primary has not produced any text; after partial output a stream error is reported as-is. `SVN: Select AI Model` lists custom models beside built-in language models, and the AI disclosure dialog now mentions custom model services.
* **Stale current-model notice** — when `svn.ai.model` still points at a `custom:<id>` that no longer exists, the panel shows `The selected custom model no longer exists. Pick another model or use Auto Select.` above the list, no card shows the `Current` badge, every card offers `Set as Current` and `Use Auto Select` stays available; AI commands report `The selected custom model no longer exists. Choose another model in Configure AI Models.` instead of silently falling back to another service.
* **Patch replay re-verifies `U` / `G` targets** — `svn patch --dry-run` reporting only `U` no longer counts as a clean target: the extension queries the live status of each target and requires an explicit **Apply Anyway** confirmation when it already has local changes, when the status cannot be verified, when some paths were skipped, or when anything other than a byte-identical full replay is involved. Preview and apply share one immutable patch snapshot.
* **Review panel: preview the current find match** — the commit review find bar gained a `Preview current match` button (`locPreview`) that opens the same read-only diff as the row's Preview button, stays disabled while typing an IME composition or with zero matches, and returns focus and scrolling to the find bar on close.
* **Log files pane: first match and scroll restoration** — entering the files pane of a multi-path revision selects and scrolls the first `path:` match into view (without auto-opening a diff and without fighting a mouse press), and leaving and re-entering the files pane keeps the previous scroll position, including in very short side bars where Chromium resets the scroll container while hidden.
* **Timeline and SCM history compatibility** — the Timeline provider registers against both the proposed and the stable `workspace.registerTimelineProvider` signatures and publishes both `paging.cursor` and top-level `cursor`; host-unsupported proposal APIs are logged once as an informational degradation instead of an initialization stack trace.

### Bug Fixes

* **Dialog footer clipped** — the model editor form is now a flex column, so the `Save` / `Save and Test` / `Cancel` footer stays visible and clickable at small window sizes while the body scrolls.
* **Advanced options spanned only one column** — the collapsible **Advanced options** section now spans the full width of the two-column form grid (and the single column on narrow windows), and its custom-header / extra-parameter text areas fill the available width.
* **Old provider API key reused after switching presets** — choosing a preset from a different provider clears the stored key (showing `Clear Key` and the hint that it will be removed on save) and disables **Fetch Models** until a new key is entered.
* **Cancellation and timeout after the response started** — aborting a request or reaching the timeout while reading or streaming the response body now cancels cleanly instead of hanging; timeout messages always show at least `1` second.
* **Disconnects misreported as cancellation** — a server that closes the connection before completion reports `Connection closed before the response was complete.` instead of a cancellation.
* **Sensitive custom headers stripped everywhere** — `Authorization`, `x-api-key`, `api-key`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` are removed from saved headers, from the webview payload and from discovery requests; authentication is only taken from the API key field.
* **Custom header text and discovery stay in sync** — edits typed in the custom-headers box are used by **Fetch Models**, and switching the model type refreshes the header text and labels.
* **Extra parameters cannot override protocol fields** — `stream`, `model`, `messages`, `input` and the per-protocol keys the extension generates (`max_tokens`, `thinking`, `output_config`, `stream_options`, `max_completion_tokens`, `reasoning_effort`, `instructions`, `max_output_tokens`, `reasoning`) are ignored when merging extra parameters.
* **SSE CRLF split across chunks** — a CR at the end of one chunk followed by LF at the start of the next is decoded as a single line break.
* **Header name collisions** — a custom header that differs from an extension-managed header only by letter case is skipped instead of being sent beside it, and `Content-Length` is added to every POST.
* **Deleting a model stops its test** — deleting a model aborts an in-flight connectivity test and late results for the removed model are ignored by the panel.
* **Commit succeeded but status refresh failed** — when a revision was created but the post-commit status scan throws, the commit is still reported as successful and a warning suggests refreshing Source Control instead of committing again; the staged snapshot is cleared through an `onCommitted` callback only for the reviewed paths.
* **SCM history provider cleanup** — the history provider is added to the disposables before its setter runs, and late refreshes after the working copy closed no longer query branches or publish refs; queued remote scans skip closed working copies.
* **Process lifecycle in `svn.ts`** — `exec` and `execBuffer` share one command runner that does not mutate the caller's arguments, skips spawning when the token is already cancelled, kills the whole POSIX process group (negative PID) or falls back to `child.kill()` when Windows `taskkill` fails, keeps the first of a cancellation/timeout race, and cleans up timers and listeners on every exit path. A synchronous throw from a stream callback rejects with the original error and terminates the process.
* **Cross-platform commit-hook tests** — the pre-commit reject/delay hooks are written as POSIX `/bin/sh` scripts on non-Windows hosts.
* **AI sending confirmation with a custom model** — the disclosure dialog mentions custom model services.

### Documentation

* **用户使用指南 / User Guide** — section 16.1 documents the Configure AI Models panel, the five presets, every dialog field, save and test, the current model and the new stale current-model notice with two real-host English screenshots (`184-ai-custom-model-current-en.png` and `185-ai-custom-model-stale-notice-en.png`, 175 screenshot files in total), and section 20.5 lists the new images. README describes the `SVN: Configure AI Models` command, `svn.ai.customModels` and `custom:<id>` selection.
* **Engineering analysis** — `docs/SVN-Next-2.29.0-第六轮工程分析.md` and `docs/SVN-Next-2.29.0-第七轮P1工程分析.md` record the CI, refresh, Timeline and process-lifecycle fixes made after 2.29.0.

### Internal

* New modules `src/ai/customModels.ts`, `src/ai/customModelPresets.ts`, `src/ai/customModelClient.ts`, `src/ai/customModelStore.ts`, `src/ai/customModelsHtml.ts`, `src/commands/configureAIModels.ts`, `media/ai-settings.js`, `scss/ai-settings.scss`, `src/helpers/optionalApi.ts` and `src/helpers/timelineCompat.ts`; `src/ai/aiProvider.ts`, `src/commands/selectAIModel.ts`, `src/webview.ts` and `src/extension.ts` were extended for the custom-model path. New suites `customModels` (store, validation, client, SSE, fallback, jsdom panel interactions) and `timelineCompat`; the full suite runs **604 passing** on VS Code 1.120.0 and 1.150.0.
* 183 new runtime strings in both `l10n/bundle.l10n.json` and `l10n/bundle.l10n.zh-cn.json`; `package.nls.json` and `package.nls.zh-cn.json` gained the `Configure AI Models` command title and the `svn.ai.customModels` description.
* Chrome layout checks (`.verify/custommodels/ui-check.cjs`) cover Chinese and English in light, dark 150% and high-contrast 150% plus narrow 420 / 360 / 560 px viewports, including the stale notice and its `Set as Current` / `Use Auto Select` actions (460 checks, 0 failed); the installed-VSIX check (`.verify/custommodels/review/vsix-check.cjs`) runs 17 checks on each host, including the stale notice round trip.

## 2.29.0 (2026-12-26)

### Features

* **Review panel for every commit entry** — SCM input commits, **Commit Selected…** and the quick SCM command now share one immutable path plan and one review panel. The panel lists paths grouped by working copy with a working-copy count and a path count (`1 path` / `paths`), a status badge per path (including *Tree conflict*, *Property conflict* and *Properties modified*), and related-path notes for both ends of a move and for an added parent directory. Multi-working-copy reviews explain that each working copy is committed separately. The Commit button is a plain button disabled while the scope is empty or while a history/draft replacement is being decided, so an empty review cannot be submitted by button, form or shortcut.
* **Find paths in the commit list** — once a commit has at least 10 paths or several working copies, **Find paths** searches file names and folders across every commit path, shows `Match {0} of {1}`, and cycles with Enter / Shift+Enter. Query terms highlight both the file name and the directory part of each path (a shared `media/path-highlight.js` highlighter), the matched row scrolls into view inside narrow windows, and closing the finder restores the expanded groups, scroll position, focus and draft. The index is reused while narrowing or widening the query.
* **Commit message history that protects your draft** — choosing a previous message from the review panel or `SVN: Pick a previous commit message` asks before replacing an existing draft (**Replace my draft** / **Keep my draft**), offers **Restore draft** after the replacement, and re-confirms if the text was edited again (**Earlier draft**). Picking history for a panel never writes to the SCM input box, a cancelled picker keeps the draft, and a second history pick while one is open is ignored. In a multi-working-copy review you first choose which working copy's history to browse.
* **Per-path commit preview** — every row in the review panel has an explicit **Preview** button that opens that path's `svn diff --depth empty` as a read-only document; folders show only their own property changes (`--properties-only` on SVN ≥ 1.8). Previewing validates that the path belongs to the reviewed working copy, keeps the dialog open, and returns focus to the browser when no document opened.
* **Explorer context menu regrouped** — the Explorer menu now leads with **Update**, **Commit Selected…**, **Diff with BASE**, **Show Path Log** and a nested **SVN More Actions** submenu (Blame, Create Patch, rename, changelist, ignore/externals/file properties, locks and **Revert Local Changes…**), so the top level stays short while every action remains reachable. SCM titles, resource menus and the log view's title bar are ordered into named groups, and inline revert/changelist/create-patch buttons were moved out of SCM resource rows.
* **Revert Local Changes… with depth and scope confirmation** — all revert entry points (SCM resources, SCM group, Explorer) share one flow: resolve every target to its working copy, ask for a depth (`empty` / `files` / `immediates` / `infinity`) only when a folder or an unknown kind is involved, then show one modal naming the files/folders/unknown counts, the chosen depth and up to five paths per working copy. Only the explicit **Revert local changes** button proceeds; cancelling any step writes nothing.
* **Safer deletion of unversioned items** — **Delete Unversioned Items…** accepts only unversioned local resources, re-checks each target with `svn status` after confirmation, skips paths that became versioned, changed type, or cannot be verified, and deletes only entries whose on-disk type still matches. **Delete all unversioned items** and **Undo this revision** now use the same explicit-button confirmation; the undo prompt states that it creates local uncommitted changes and does not alter repository history.
* **Property editors that add, remove and report a net change** — `svn:ignore` and `svn:externals` share a new `EditDirectoryProperty` editor: an empty property prompts for the first entry directly; **Add new pattern… / Add new external…** and **Remove entries…** are separate steps; every entry is tracked by its original line (or a unique id for new lines), so duplicate text, the same revision prefix or the same URL never delete an unselected line. **Save** shows `Add: N · Remove: N · Keep: N`, comments and blank lines are kept as they are, and the property is re-read before saving — if another tool changed it meanwhile, nothing is overwritten and the user is asked to reopen the editor. `svn:externals` entries are written as `[-r REV] URL[@PEG] local-path`.
* **Log table: revision comparison, filters and paging** — building on the virtualized table of 2.25.0, the toolbar now offers an explicit **Compare from here** button (hidden once an anchor is set) beside **Clear the comparison anchor**, and the anchor stays visible through the filter with compact `Compare with r{0}` / `Hidden` labels in narrow layouts; Enter or a click on another revision sends one ordered diff request from older to newer, and a compare click no longer opens a single file on double-click. Filtering stays loaded-revision only: the search button shows the active query and match count (a dot in very narrow sidebars, and the count and query survive collapsing the finder), `?` toggles the syntax hint (`author:lin path:src date:2026-12-25`), and a query with no matches does not auto-page and offers **Clear filter** (or **Add source** when there is no source). Narrow sidebars show a two-line summary per revision with an inline `BASE` label, a **More actions** menu for source actions and ascending/descending column sort, a single-pane Files toggle with a `← Revisions` button, and a loading bar while refreshing; the selected row and scroll position survive crossing the narrow breakpoint.
* **Log table: details, changed paths and statistics** — clicking the files heading expands the full revision details (author, date, copyable message) with the message and paths' whitespace preserved; the files header offers a separator that resizes the lower pane by drag or arrow keys and a button that collapses/expands it; line statistics show `Counting lines…` while pending and `{0}/{1} paths counted` / `Totals include only {0} of {1} paths.` when a result is partial, and a shared cache now re-posts statistics to a second view that had not received them yet.
* **Log table: keyboard, menus and layout** — context menus opened by `Shift+F10` or the ContextMenu key are dispatched once, identify their target revision and path (`Actions for r{0}`), follow the pointer as focus moves, flip inward at window edges and return focus to their trigger on a single `Esc`; closing the menu, filter hint, details, Files pane, search and compare anchor steps back in that order. Several `path:` terms may match across different changed-path rows: marks appear only inside the directory or file-name segment that contains the term, long paths scroll horizontally into view (`Matching paths: {0}`), and cycling matches only moves the selection. The selection and scroll position survive refreshes, view switches and very short sidebars, while switching sources clears stale matches, anchors and statistics immediately.
* **Incoming Changes: select and update** — single and multi-selection are normalized before updating (the focused tree row is not an extra target, nested selection arrays and empty arguments are ignored, duplicates collapse), targets are filtered to the working copy and branch snapshot they came from, and the update reuses the regular update path with `--depth empty --parents --ignore-externals` and hooks. Directory property changes preview their `BASE`→`HEAD` diff with **Open Changes with HEAD** and update only the property. A failed scan keeps the last snapshot (marked stale) with a **Retry** action on that working copy; switching branches clears the previous snapshot; a manual refresh works even when automatic polling is disabled; closing a working copy discards a late scan result.
* **Remote state in the status bar and Incoming view** — the status bar and the view now share one summary: `Remote changes not checked yet`, `Automatic remote checks disabled`, `No remote changes`, `1 remote change path`, `{0} remote change paths`, `Remote check failed · Last result: {0}`, `Remote check failed`, `Automatic checks disabled · Last result: {0}` and `Checking remote updates...`; the sync item shows `{0}↓`, a warning icon on failure, and the tooltip `{0} · Click to update this working copy`. Working copy groups in the Incoming view show the shortest unique suffix (`a/lib/trunk`, `b/lib/trunk`, `c/trunk`), and paths in different working copies keep distinct ids.
* **Batch update and commit results** — **Update All Repositories** reports updated, cancelled and failed repositories separately (`Updated {0} repository(ies), {1} cancelled, {2} failed: {3}` lists only the working copies that really failed; cancellations are no longer counted as failures). Multi-working-copy commits report `Working copies: {0} committed, {1} skipped, {2} failed.` with `Committed:` / `Skipped:` / `Skipped (no changes):` / `Failed:` lines, keep the reviewed message in the input box when it was not committed, and when an existing draft would be overwritten they keep it and offer **Copy commit message**. Commit results now read `Committed revision {0}.`, `1 path committed: revision {0}.` or `{0} paths committed: revision {1}.` from SVN's real output instead of `1 file commited`.
* **99 new localized strings** — all new runtime strings exist in both the English and Chinese bundles, the manifest titles changed for **Commit Staged Changes**, **Commit Selected…**, **Delete Unversioned Items…**, **Show Path Log**, **Compare with BASE**, **Revert Local Changes…** and **SVN More Actions**, and “远程变更” was unified to “远端变更”.

### Bug Fixes

* **`svn:externals` mis-deletion** — editing externals no longer removes every line that shares a leading `-rNNN` or URL; only the selected original lines are removed. An empty property can be created directly, blank lines and comments survive, and an external change made during editing stops the save.
* **Incoming Changes `Update selected` errors and omissions** — `svn.treeview.pullIncomingChange` no longer throws on an `undefined` argument, no longer drops multi-selection, no longer redirects a stale row to another working copy, and no longer runs `svn update` on the whole working copy when the selection is empty. Duplicate paths are updated once, new files bring their required parents, and the update honours `svn.update.ignoreExternals` and cancellation.
* **Pure-append patch replay** — SVN 1.9 may report only `G` when an append-only hunk is replayed. The preview now compares the target's complete working-copy diff byte-for-byte with the patch snapshot and skips identical replays; partial or unverifiable merges warn and require **Apply Anyway**; a skipped path anywhere keeps a replay from being treated as fully applied. Preview and apply share one temporary snapshot, so regenerating the original file mid-dialog cannot change what is applied. Paths from the preview are validated (no empty set, directory, option-like name or path outside the working copy) before comparison.
* **Log dates garbled on Chinese Windows** — non-XML log output is decoded with its actual process encoding and served to virtual documents as UTF-8; file content and patches stay byte-exact.
* **`file://` log sources and `^/` URLs** — a `file://` URL is recognized either as an existing checkout path or as a repository URL, `^/` paths keep forward slashes on Windows, and the log view now selects the requested source even when it is created for the first time. `@` and `%40` in URLs are handled with peg revisions in diff/log commands; target paths starting with `-` get a `./` prefix, and `propset` values starting with `-` (an external beginning with `-r42`) are written through a temporary `-F` file with UTF-8 encoding.
* **Batch update cancellation** — a user-cancelled repository is counted as cancelled, not failed; only real failures are listed.
* **Status bar and view lifecycle** — the sync item reads live repository state on every access (operation events can arrive before the first local status, and a failed remote check fires no local status): while operations run, read-only operations are filtered out and the remaining ones are shown with localized titles (`Committing changes…`, `Switching branch…`, …), while `Update` and remote checks keep their dedicated texts. **Refresh** reports failures through the normal error handler, local and remote model updates are throttled and queued separately so repeated local refreshes no longer replace or fail a queued remote scan, and a remote check in flight when the working copy closes is discarded together with late callbacks.
* **Shutdown order** — views dispose before the repository manager closes working copies, so exit no longer triggers a refresh against disposed views; inline blame, history refs, the watcher debounce and the SCM manager ignore late callbacks after dispose.
* **Multi-working-copy commit drafts** — each working copy's SCM input draft is kept; opening the review panel for a second working copy reuses/reveals the open panel instead of disposing the first review, and cancelling a preview or history pick no longer leaves the panel disabled. The out-of-date recovery dialog in a batch reports the working copy root and a failed update propagates to the batch summary.
* **No staged changes** — **Commit Staged Changes** with an empty staging area now says `No staged changes. Stage the changes you want to commit first.` and commits through the unified `commitGroups` path, sharing the pre-commit hook error, out-of-date recovery, output parsing and draft preservation with the other commit entry points.
* **SCM input placeholder** — `Commit message ({0} to commit staged changes)` names what Ctrl+Enter will commit.
* **Directory and property comparisons** — the incoming property diff and commit preview keep only the target's own `Index:` sections (SVN 1.9.7 lists children for an added directory), and `svn info`-driven lookups no longer pass a file path as the process working directory.

### Internal

* New modules: `src/commands/editDirectoryProperty.ts`, `src/input/confirm.ts`, `media/commit-message.js`, `media/path-highlight.js`; `src/webview.ts` gained `webviewScript`/`webviewScriptPath` so all three webview scripts are inlined with the panel nonce and cached once per session (`media/log-table.js` keeps its strings placeholder, now replaced per render).
* `commitGroups` in `src/commands/commit.ts` is the single entry point for `selected`, `allStaged` and `quick` commits, with a per-repository re-entry guard (`WeakSet<Repository>`), immutable `PlannedCommit` snapshots from `selectedCommit`/`stagedCommit`, the out-of-date recovery call and batch result summaries. `updatePaths` in `src/commands/update.ts` is shared by the update command, update all, Explorer update and incoming-change update; `refreshRemoteChanges` wraps manual remote checks.
* `Repository` gained a typed `RemoteCheck` state (`unchecked` / `checking` / `checked` / `failed` with `hasResult`), `remoteSnapshotUrl`, `remotePollingEnabled`, `clearRemoteSnapshot`, `remoteChangeStatuses` deduplicated per path and `onDidChangeRemoteCheck`, and split local and remote model updates. `SyncStatusBar` exposes `operationTitle` and `remoteChangeSummary` shared with the Incoming view.
* `RevertCommand` (`src/commands/revert.ts`) and `confirmRevert` (`src/input/revert.ts`) replace the per-command revert implementations; `applyPatch` keeps its snapshot in a `tmp` file and parses the result after execution; `deleteUnversioned` re-verifies after confirmation.
* `encodeUriAsUrl` is exported from `src/svnRepository.ts`; `svnRepository.update` accepts a `depth: "empty"` used by incoming changes and adds `--parents --ignore-externals`; commit output parsing counts `Sending`/`Adding`/`Deleting`/`Replacing` lines.
* New test suites `incomingChanges` (tree/list suffixes, empty state, manual refresh, selected updates, late scans, failed scans) and `svnOperations.e2e` (real SVN directory properties, revert depth, unversioned deletion, undo revision, patch replay/partial/conflict/snapshot, `file://` logs, UTF-8 virtual documents, incoming updates and batch updates). Existing log-table, commit-message, commit-paths, status-bar, explorer, recovery, errors, inline-blame and patch-output suites extended. Full suite: 543 passing (about 3 minutes), exit code 0.
* Documentation: `docs/用户使用指南.md` updated with the new workflows, 12 new screenshots (173 total) and a troubleshooting table; README sections for AI, staging, incoming changes, batch operations, changelist, property editing, patch preview, log table, Explorer menu and settings updated. `docs/SVN-Next-2.28.0-工程分析.md` added as the 2.28.0 baseline analysis (Chinese).

## 2.28.0 (2026-12-24)

### Features

* **Explorer context menu for SVN actions** — right-clicking files or folders in the VS Code Explorer (single or multi-select) now offers **Update**, **Commit…**, **Diff with BASE** and **Create Patch…** (`svn.updateExplorer`, `svn.commitExplorer`, `svn.openChangeBaseExplorer`, `svn.createPatchExplorer`), so the working copy can be driven without switching to the SCM view. Update touches only the selected paths (unversioned/ignored entries are skipped, parent and child selections are de-duplicated); Commit includes both ends of uncommitted moves/renames and newly added parent directories, warns about unversioned targets, and does not open an empty commit dialog; Diff with BASE and Create Patch handle missing files/folders as deletions against the empty side and resolve replaced/moved entries.
* **Blame hover card and revision diff** — hovering a blame line shows **Revision**, **Author**, a localized **Date**, the commit **Message** (fetched in one batched `svn log` and cached per revision) and an **Open Revision Changes** link that opens the real side-by-side diff of that revision for the file. The blame tab's hover card also offers **Trace previous revision** / **Trace from previous revision**; revision 1 hides the previous link. The inline blame annotation (`author • rN`) is now a status-bar item that opens the revision changes on click, and uncommitted lines show `Not committed yet`. `svn blame` that reports `Skipping binary file` is retried with `--force`.
* **Out-of-date commit recovery** — when a commit fails with an out-of-date error (`E155011` / `E160028` / `E170004`), a modal dialog offers **Update and Retry**, **Update Only** or **Cancel** instead of a raw error. Update and Retry updates the working copy and retries the commit once; a second failure falls back to the normal error path. Wired into single-file, change and batch commits.
* **Configurable command timeouts** — every `svn` process now has a timeout selected by command category: `svn.timeout.local` (default 120000 ms), `svn.timeout.network` (default 300000 ms) and `svn.timeout.status` (default 120000 ms; remote change checks use `network`). `0` disables the limit, invalid values fall back to the default, an explicit call-site timeout still wins, and on timeout the `svn` process is terminated and the operation reports `SVN operation timed out. Check your network connection or working copy state.`
* **Status bar current revision and live operation state** — the branch item shows `$(git-branch) branch@rNNN` with a tooltip naming the current revision and a localized `(Switching)` suffix while a switch runs; the revision is resolved before the status change fires so the previous branch's revision is no longer shown. The sync item's tooltip and state texts (`Switching branch…`, `Updating Revision...`, `Checking remote updates...`, `Running: {0}`, `Need cleanup`, `Incomplete (Need finish checkout)`, …) are localized, and a failed remote-change check is caught instead of surfacing as an unhandled rejection.
* **23 new localized strings** — every user-visible string introduced by the features above exists in both the English and Chinese bundles.

### Bug Fixes

* **`svn cat` failures are errors** — a non-zero `svn cat` exit now throws `SvnError` instead of being treated as empty content.
* **Blame/cat targets for moved files** — paths not found at the requested revision fall back to the local working copy, and the diff/`show` view for an uncommitted move resolves the local file.
* **Windows native paths** — `pathNormalizer` now uses `nativepath.isAbsolute`/`relative`, fixing native absolute path detection and backslash-to-POSIX conversion on Windows.
* **Blame progress** — the progress notification is shown for `Operation.Blame` as well.
* **Switch/update state** — the branch switch indicator is reflected in the sync tooltip, and the status refresh after a switch no longer shows the old revision.

### Documentation

* **用户使用指南 / User Guide** — new illustrated Chinese guide (`docs/用户使用指南.md`, 161 screenshots in `docs/images/user-guide/`) covering every SVN-Next feature, with links from the README.
* README settings block regenerated from `package.json` (58 settings, including the previously missing AI, inline-blame, incoming-changes tree view, ignore-exclude and timeout settings) and new "What's Different" sections for the 2.28.0 features.

### Internal

* New `src/helpers/explorerTargets.ts`, `src/helpers/missingDiff.ts`, `src/helpers/commitRecovery.ts`, `src/helpers/timeouts.ts`, `src/blameHover.ts` and `src/commands/blameOpenRevisionDiff.ts`; `statusParser` gained `IStatusParseOptions` with moved-path resolution (`movedFrom`/`movedTo`), and `Repository` gained `currentRevision` and `getStatusForPaths`.
* New P0 test suites: `p0Explorer`, `p0Explorer.e2e`, `p0Blame`, `p0BlameUi`, `p0InlineBlame`, `p0CommitRecovery`, `p0CommitRecovery.e2e`, `p0Timeouts`, `p0Errors.e2e`, `p0StatusBar` — full suite 471 passing.

## 2.27.0 (2026-12-23)

### Features

* **Changed-file line statistics in the log table** — selecting a commit in the editor-tab or docked log table now shows `+added −deleted ~modified` counts on the right of every changed file, with the commit total beside the file count. Counts come from a single `svn diff -c REV -x -U0 --internal-diff --ignore-properties` per revision, parsed by hunk (property changes and binary files are excluded), cached per source and revision, and debounced while arrowing through history. Binary, property-only or failed entries render `—`; loading renders `…`.
* **Four new localized strings** — the statistics tooltips and the unavailable placeholder exist in both the English and Chinese bundles.

### Bug Fixes

* **Panel reuse after close** — closing the log table tab while a new panel is opening no longer clears the new panel's `current` reference, so the next "Open log table in editor tab" reuses it instead of creating a second tab.
* **Log table e2e stability** — the line-statistics end-to-end test waits for the shared log refresh before opening the panel whose first state it reads, so a stale cached page can no longer pin the page to an older revision.

### Internal

* New `src/diffStats.ts` with unit tests for hunk parsing, path normalization and totals; controller, jsdom page and real-`svn diff` end-to-end tests cover the selection → debounce → diff → post-state round trip.

## 2.26.1 (2026-12-16)

### Bug Fixes

* **Binary-safe revision restore** — restoring a file to an older revision no longer corrupts binary files (a PNG round-trip came back doubled in size), and a failed read/write no longer ends with a false "restored" notification.
* **Locked files stay visible** — a server-side lock no longer hides the local modification from the Source Control view or drops its staging key; tree and property conflicts now enter the conflict flow instead of being silently filtered out.
* **Cancel actually cancels** — escaping an input box or quick pick stops the operation everywhere (previously several flows continued); the merge retry only runs after an explicitly successful update.
* **Correct target working copy** — actions on cached log entries resolve the active checkout and ask when several working copies share the URL; confirmation dialogs name the working-copy root, the relative path and the revision direction.
* **Deleted-revision diffs** — diffing a revision that deleted a file now resolves the correct left side (the snapshot before deletion) instead of stepping one revision too far back.
* **Log paging integrity** — a fresh page that does not join the cached one continuously no longer inherits the cached completeness flag; loading-only state posts no longer rebuild identical rows or reset the scroll position; the "load all" cancel button is driven by the provider's real state; a persistent compare-anchor bar with a visible exit and layered Escape handling replaces the invisible modal state.
* **Advanced log search semantics** — author matches the exact name, the message filter is a substring match, and an empty result is distinguished from a failed query.
* **Repository lock overview wording** — the scan scope is described as the working-copy tree (locks outside the checkout are not visible), matching what `svn status --show-updates` actually reports.
* **Timeline context menus** — the four timeline commands are now contributed (previously unreachable) and "copy message" no longer receives an argument it cannot get from a menu invocation.
* **Branch identity comparison** — percent-encoded branch names are decoded before comparison, so branches with spaces are correctly excluded from their own merge-info listing.
* **AI commit message draft protection** — a single active request per repository plus request-ID and initial-value guards mean streaming can never overwrite text you typed; a non-empty draft offers replace/append/keep instead of silent replacement.
* **AI error routing** — the "no staged changes" case is routed by a typed error code instead of matching English message substrings.
* **Truncated vs empty diff** — the diff collector distinguishes the two, and an oversized staged diff is reported to you instead of being silently clipped.
* **Inline blame attribution** — lines you inserted locally are shown as "not committed yet" instead of borrowing the neighbouring line's author: the neighbour-approximation drift compensation was replaced with an exact per-line map driven by document change events, so newline splits and block replacements map correctly and undoing an insertion restores the original attribution.
* **Batch revert verification** — reverting editor-side changes checks the applyEdit and save results and reports failures instead of assuming success; unsaved changes are respected (captured before the edit, since applying the edit itself dirties the document).
* **Throttle decorator** — a queued call now forwards its own arguments instead of reusing the in-flight call's, so a forced remote check is no longer silently downgraded.
* **Configuration changes** — the SCM manager honours `affectsConfiguration` and recomputes checkout depth and the ignore list; repository removal and dispose no longer leak listeners.
* **Test hooks gated** — `svn.forceCommitMessageTest` and `svn.repolog.getTableStateForTest` are only registered when `SVN_TEST=1`; production builds no longer expose a command that resolves an in-progress commit dialog.
* **chardet is a runtime dependency** — moved from devDependencies so `npm install --omit=dev` no longer breaks the experimental detection path.
* **Three hardcoded English titles** — "Copy URL at Current Revision", "Show log for path" and "Get lock for current file" now go through the NLS bundles (English + Chinese).
* **34 new localized strings** — every string introduced by the fixes above exists in both the English and Chinese bundles.

### Internal

* jschardet's global tuning mutations are encapsulated in an explicitly named, documented configuration function.
* Dead `uuid` override removed; the remaining security pins carry a documented justification.
* The test runner enforces a minimum host version of 1.120 with a clear error instead of an opaque ESM loader failure deep in the first test file.


## 2.26.0 (2026-12-15)

### Features

* **Patch preview** — `SVN: Apply Patch…` runs `svn patch --dry-run` first and shows which files would be touched and which would conflict before anything is modified; a modal confirmation then applies it. Hooks are not fired for the dry-run.
* **Create Patch** — New `SVN: Create Patch…` in the Source Control file context menu (and the command palette): select one or more changed files, choose a destination in a save dialog, and their `svn diff` is written as a `.patch`/`.diff` file. Raw diff bytes are kept so GBK/other non-UTF-8 context lines still apply cleanly on another working copy.
* **File property editing** — New `SVN: Edit File Properties…` covers `svn:needs-lock` (toggle), `svn:eol-style` (`native`/`LF`/`CRLF`/`CR`/remove) and `svn:keywords` (validated keyword set), complementing the directory-level `svn:ignore`/`svn:externals` editors.
* **Repository lock overview** — New `SVN: Show Repository Locks` lists every lock held on the server side (via `svn status --show-updates`), including locks held by others, with owner/date/comment, and can break a lock after confirmation or open the locked file.
* **Merge tracking** — New `SVN: Show Merge Info…` reports `svn mergeinfo`'s merged/eligible revision lists for a chosen source branch against the current branch.
* **AI changelog and conflict explanation** — `SVN: Generate Changelog (AI)` drafts a Markdown changelog from a revision or date range of `svn log`; `SVN: Explain Conflict (AI)` analyzes the `.mine`/base/`.rN` artifacts of a text conflict and explains both sides plus a merge strategy.
* **Virtualized log table** — Histories beyond 1500 loaded revisions mount only a window around the scroll position; spacer rows keep scrollbar geometry, and the row-height estimate self-corrects from measured rows. Keyboard navigation walks the data model and still reaches every revision.
* **Blame at a revision from the log** — The changed-files panel's context menu gained "Blame at this revision".
* **Inline blame tracks unsaved edits** — Line drift caused by typing is now compensated incrementally, so the cached blame stays aligned until the next save instead of pointing at the wrong row.
* **Hooks for merge/switch/patch** — `preMerge`/`postMerge`, `preSwitch`/`postSwitch`, `prePatch`/`postPatch` join the hook points with the established semantics (pre gates, post warns only).

### Internal

* `plainLogAdvancedStreaming` accepts an optional entry limit (`svn log -l`).
* The webview table script now has jsdom-level tests driving it with synthetic state messages.

## 2.25.0 (2026-12-14)

### Features

* **Cancellable update** — `SVN: Update` now shows a progress notification with a cancel button, and cancelling really kills the `svn` process (including its children on Windows) instead of waiting for a download to finish. A cancelled update is reported as "Update cancelled." rather than as an error, and the status refresh of a half-applied working copy is skipped.
* **Progress titles** — The progress notification now names the running operation ("Updating from the repository…", "Committing changes…", "Merging…", …) instead of the generic "Running 'SVN'", so a cancel button says what it would stop.
* **Filter the log by author, path and date** — The log table's filter accepts `author:`, `path:` and `date:` conditions alongside free words, and they combine: `path:widget author:bob date:>=2026-11-01`. `date:` takes one day, an inclusive range (`2026-10-01..2026-11-30`) or an open bound (`>=`/`<=`). A malformed condition degrades to a plain word instead of hiding every row.
* **Compare two revisions from the log table** — Select a row and pick "Compare with revision…" to diff the file lists of two commits, or compare a file against an arbitrary revision.
* **Preview a file before committing** — The commit window lists the files about to be committed; each one opens its `svn diff` patch in an editor, so the commit can be checked before it happens.
* **Log pages persist across reloads** — A large history repository no longer starts from `svn log` again on every window reload. The pages a source has already fetched are stored per workspace (capped at 20 sources) and merged with a fresh first page on reopen; unfetched ranges are never assumed.
* **Incremental log table rendering** — Appending a page now adds only the new rows instead of rebuilding the whole table, and changing the sort, the filter or the source still rebuilds it.
* **One log view instead of two** — The "SVN Log" tree and the "SVN Log Table" table showed the same revisions, so the tree is retired. The table is now the single "SVN Log" view in the SCM container, expanded by default and titled the same in its editor tab. Everything the tree alone could do moved with it: the title bar carries refresh, "Add log source", "Show log for repository root" and "Open in editor tab", and the toolbar gained its own add/remove buttons for the active source (a user-added source can be removed; a working-copy source cannot, since the next repository event would bring it back). `SVN: Remove log source` stays in the command palette as a no-argument command that removes whichever source the log view is currently showing, warning instead of failing when there is no selection or the source belongs to an open working copy. Sorting, filtering, paging, per-row actions and the changed-file panel are unchanged.
* **Apply Patch** — New `SVN: Apply Patch…` closes the patch round-trip: pick a `.patch`/`.diff` file and it is applied to the working copy with `svn patch`, with a cancellable progress notification.
* **Advanced log search** — New `SVN: Search Log (Advanced)…` combines author, message keyword and a date range (`YYYY-MM-DD~YYYY-MM-DD` or a single day) into one server-side filtered `svn log` (multiple `--search` conditions plus `-r {date}:{date}`), streamed live into a virtual document and cancellable.
* **Cancellation everywhere it matters** — Commit, merge, checkout and apply-patch now run with a real cancel button wired through an `AbortController` down to the killed `svn` process; the log table's "Load all" button turns into "Cancel loading" while a walk is in flight, and cancelling keeps the batches already loaded.
* **Credential management** — New `SVN: Manage Credentials` lists the accounts stored for a repository (passwords are never shown) and removes one or all of them.
* **Inline blame** — GitLens-style current-line blame (`author • r123`) at the end of the cursor line, lazily fetched once per file, cached until save, refreshed after save. Controlled by `svn.inlineBlame.enabled` (default on).
* **Property editing** — New `SVN: Edit svn:ignore…` and `SVN: Edit svn:externals…` edit the directory property directly: check entries to remove them, add new ones, and an empty result deletes the property (`propdel`).
* **Lock management** — New `SVN: Manage Locks…` shows who holds the file lock (owner, date, comment, parsed from `svn info`) and offers lock / steal (`lock --force`) / unlock / break (`unlock --force`); `SVN: Unlock` is also in the editor context menu.
* **AI commit message learns your style** — Generation now injects the most recent commit messages as style examples (`svn.ai.useHistoryStyle`, `svn.ai.historyCount`), and a failed generation offers a retry button.

### Bug Fixes

* **`Svn.exec` could reject with a spawn error instead of reporting cancellation** — When a process was killed by an abort, the `error` event could win the race against `exit` and reject with an unrelated spawn error before the cancellation was detected. The abort path now decides the outcome, and a local `cancelled` flag keeps the result independent of listener-disposal timing.
* **Post-operation hooks no longer report a successful operation as failed** — A failing postCommit hook threw after the commit had already landed on the server, so the UI said "commit failed" and invited a duplicate commit. Post-hook failures are now surfaced as warnings; only pre hooks gate the operation, as documented.
* **Stored-account rotation never rotated** — The retry loop always picked the newest stored account, so a wrong password there made every retry pointless. Retries now walk all stored accounts newest-first.
* **AI diff input mojibake for GBK sources** — The diff bytes were decoded as hard UTF-8, so Chinese comments in GBK files reached the language model garbled. The diff is now split into per-file sections on the raw bytes and each section is decoded with its own detected encoding.
* **Hooks ran once per file even when the command was file-agnostic** — A hook using only `$(files)` ran 100 times for a 100-file commit. Commands referencing per-file variables (`$(file)`, `$(fileName)`, …) still run per file; everything else runs once per operation.
* **Credential storage** — Saving credentials no longer stacks duplicates of one account, the store is capped at 20 entries, and a corrupted secret is treated as "no credentials" instead of breaking the whole auth retry chain.
* **Localized svn error messages were mojibake** — `stderr` is now decoded with the detected process encoding in both `exec` and `execBuffer` (detecting stderr itself when stdout is empty, e.g. a pure auth-failure run), instead of hard UTF-8.
* **`execBuffer` improvements** — It now returns the process exit code (`patchBuffer` checks it, so an empty diff can no longer be confused with a failed diff) and supports `AbortSignal` cancellation with the same `ECANCELLED` contract as `exec`.
* **`svn.ai.model` accepts both documented shapes** — The exact `model.id` stored by `SVN: Select AI Model` and the `vendor/family` form (`copilot/gpt-4o`) both match now; previously a hand-configured vendor/family silently matched nothing.
* **Inline blame could show pre-save data after a save** — A blame fetch already in flight when the file was saved wrote its stale result into the cache. A per-file generation counter now discards stale results and re-fetches.
* **Repository watcher used `Uri.parse` on bare file names** — It now builds a proper file URI.

### Internal

* The log table's page script moved out of `logTableHtml.ts` into `media/log-table.js` (loaded and inlined with one CSP nonce), so it is an ordinary file the editor and linter can check.
* Status classification extracted into `src/statusClassification.ts`; commit path collection unified in `src/helpers/commitPaths.ts`.
* Test host and packaged-extension paths are found by layout instead of version-baked constants.

## 2.24.0 (2026-12-14)

### Features

* **SVN Log view** — Restore the repository log tree (it was dropped from the manifest in the history refactor, leaving its provider unreachable). It now lives in the Source Control container: repository → commit → changed files, click a file to open its diff. Commits page in `svn.log.length` at a time; the title bar has refresh, "add log source" (any repository URL, `^/path`, or local path) and "show log for repository root".
* **Show log for a file or folder** — New `SVN: Show log for this file/folder` in the explorer and editor context menus. Adds the path as its own log source, so the view lists only revisions that touched it.
* **Paging without the clicks** — The log table now loads the next page when the list is scrolled to its end, so reading a long log is scrolling rather than pressing "Load more revisions" at every boundary. The button stays for keyboard and mouse use, the appended page no longer scrolls the list back to the top, and an empty filter no longer pages through history looking for matches.
* **Load all revisions** — A second footer button fetches the entire remaining history in one go (in batches of 500, up to 40 batches), publishing rows as each batch lands. It is for the cases scrolling cannot express: searching the whole log, or scrolling it straight through without page boundaries.

### Bug Fixes

* **Log diff compared the wrong revisions** — The previous revision was taken as "the second entry of the full log with limit 2", which is an unrelated commit whenever the file was untouched in the revision before. It now follows the path's own history (`svn log -q -l 1 -r REV:1 <path>@REV`). A path with no predecessor renders as a file-creation or deletion diff instead of failing.
* **Deleted files could not be inspected** — The history query ran without an explicit peg revision, so a path deleted in the revision being inspected resolved against HEAD, failed, and showed nothing. The query now carries the peg revision, and a deletion is diffed against the revision before it.
* **Log paths outside the checkout** — `svn log` reports repository-root-relative paths; a working copy checked out from a subdirectory (a branch) mapped them into the wrong local files. They now map through the checkout's own URL.
* **Refresh collapsed the tree** — Any file change rebuilt every cached log as empty, so a save discarded every page the user had expanded. Repository membership is now re-synced without touching loaded pages.
* **Chinese files opened as mojibake** — `files.encoding` has a default value (`utf8`), so reading it with `get` always produced a value and the extension's own encoding detection never ran; a GBK working copy was decoded as UTF-8. Only an explicitly configured encoding now counts, and detection falls back to a decoding-quality check that recognises GBK/GB18030, Big5, Shift_JIS and EUC-KR even in short files (a source file with one Chinese comment scored too low for the statistical detectors). UTF-8 is verified strictly first, so valid UTF-8 is never re-guessed. The temporary files behind a diff are now written in the encoding the editor will read them with, so both sides of the diff show real characters.
* **Double-clicking a changed file opened nothing** — The first click of a double click rebuilt the file list, replacing the node under the pointer; a browser fires `dblclick` only when both clicks land on the same element, so the handler never ran (the context menu, which needs no click pairing, worked). Selection now moves by toggling classes, leaving the rows in place.
* **Wrapped commit messages early** — The message block was capped at `70ch` (about 35 Chinese characters) while its column stayed wider, so text stopped mid-column beside a stretch of blank space. The cap is gone; the column sizes the wrap.
* **The table's refresh button was a text glyph** (`↻`) whose weight and baseline depended on the font that rendered it. It is now an inline SVG that inherits the toolbar colour and spins while a query runs.

## 2.23.0 (2026-12-12)

### Bug Fixes

* **Hooks / Security** — Hook commands are now executed through `spawn` with an argument array instead of `cp.exec`, so file names never reach a shell. Fixes a command-injection hole where a name containing `&`, `|` or `"` could run arbitrary commands (worst on Windows, where single quotes carry no meaning to `cmd.exe`). Also fixes POSIX hooks breaking on `$HOME`, `$(date)` and backticks, which the previous quote-aware rewriting escaped into literals.
* **Settings import/export** — Fix export producing an empty file: `WorkspaceConfiguration.inspect` was being given fully-qualified `svn.*` keys, so it resolved to the bogus `svn.svn.*` and found no value. Import now restores each setting to the scope it was exported from instead of always writing to workspace settings.
* **Unified error handling** — Route the remaining commands (add, revert, remove, lock, update, merge, switchBranch, commit, and others) through the shared SVN error handler instead of dumping raw stderr or a generic message. Known error codes now offer actionable prompts; the "Upgrade working copy" action now passes the folder it needs and no longer no-ops.
* **Incoming changes** — Fix errors being swallowed by `forEach` with an async callback; failures are now reported per file.
* **Commit all** — `SVN: Commit All` now actually prompts for a message instead of silently doing nothing when no commit template is configured.

### Breaking Changes

* **Hooks** — Shell syntax in hook commands is no longer interpreted. `&&`, pipes and redirection are passed to the program as ordinary arguments. Hooks that relied on chaining commands need to move that logic into a script.

## 2.20.1 (2026-05-26)

* **Blame / Annotate** — Adjust margin style

### Bug Fixes

* **SCM History** — Fix history ref pointing to a revision not present in the log when opening a subdirectory of the repository. Use `svnversion -c` to get the last changed revision instead of the current working copy revision.

## 2.20.0 (2026-05-22)

### Features

* **Blame / Annotate** — New inline blame view with revision-based line coloring, version numbers in the gutter, and author names. Opens in a dedicated tab with hover tooltips showing revision details. Supports right-click "Trace previous revision" and "Trace from previous revision" to navigate blame history.

## 2.19.6 (2026-05-21)

### Features

* **Timeline Integration** — Replace the old File History tree view with VS Code's native Timeline API. File history is now displayed in the Explorer sidebar's Timeline panel, automatically following the active editor. Supports pagination, diff viewing, and Markdown tooltips.
* **Localization (l10n)** — Migrate all user-facing strings to VS Code's official `l10n` API with `bundle.l10n.json` / `bundle.l10n.zh-cn.json` files. Replaces the custom `i18n.ts` module.

### Bug Fixes

* **Webpack Bundling** — Fix `jschardet` missing dependency error by correctly applying the `IGNORED` modules array to webpack externals
* **SCM History Hover** — Fix hover tooltip not showing in SCM Graph history view by properly setting the `tooltip` field on history items

### Breaking Changes

* **Removed** `itemlog` SCM sidebar view — replaced by VS Code's native Timeline view (right-click a file → "Open Timeline")
* **Removed** all `svn.itemlog.*` commands
* **Removed** `src/i18n.ts` — replaced by VS Code `l10n` API

## 2.19.5 (2026-05-18)

### Bug Fixes

* **File Decoration** — Fix staged files still showing as modified after commit by clearing `stagedUris` before `commitFiles()`
* **Conflict Status** — Fix conflict badge not clearing after resolve by forcing a status refresh

## 2.19.4 (2026-05-18)

* **AI Commit Generation** — Add 'SVN AI Commit' output

## 2.19.3 (2026-05-18)

### Performance

* **AI Streaming Output** — Stream generated commit message to input box in real-time, providing immediate visual feedback during generation
* **Diff Truncation** — Reduce max diff length from 50000 to 10000 characters, decreasing token count sent to the model and speeding up response

## 2.19.2 (2026-05-15)

### Performance

* **AI Commit Generation** — Mark `Operation.Patch` as read-only to skip unnecessary `updateModelState` (extra `svn status`) after diff collection
* **AI Commit Generation** — Skip SCM progress bar for Patch operation to reduce UI overhead
* **AI Commit Generation** — Run diff collection and model selection in parallel instead of sequentially
* **AI Commit Generation** — Use `patchBuffer` instead of `patch` to skip encoding detection, decode diff as UTF-8 directly

## 2.19.1 (2026-05-15)

### Bug Fixes

* **AI Model Selection** — Fix model identifier stored as `vendor/family` instead of unique `model.id`, causing third-party LM providers (e.g. OAICopilot) to lose specific model selection

## 2.19.0 (2026-05-15)

### Features

* **SCM Graph Integration** — Add `SvnHistoryProvider` to integrate with VS Code's built-in SCM Source Control Graph view, showing commit history with diff details
* **Incoming Changes View** — Move remote changes from SCM resource group to a dedicated tree view under the SCM sidebar, with tree/list toggle support
* **View Migration** — Migrate all views (File History, Branch Changes, Incoming Changes) from the separate SVN activity bar to the SCM sidebar for a unified experience
* Add `svn.incomingChanges.treeView` setting to toggle between folder tree and flat list view for incoming changes
* Add `svn.incomingChanges.refresh` and `svn.incomingChanges.toggleView` commands
* Enable `scmHistoryProvider` and `contribSourceControlHistoryTitleMenu` proposed APIs

### Breaking Changes

* **Removed** SVN activity bar (`svnActivity`) — all views now live in the SCM sidebar
* **Removed** `repolog` (Repositories) view and all related commands (`svn.repolog.*`)
* **Removed** SVN tree view from Explorer sidebar (`svn` view)
* **Removed** `remotechanges` SCM resource group — replaced by the new Incoming Changes view
* **Removed** `svn.treeview.refreshProvider` command — replaced by `svn.incomingChanges.refresh`

### Miscellaneous

* Remove Visual Studio Marketplace badges from README
* Add `getMaxRevision()` using `svnversion` for accurate mixed-revision working copy support

## 2.18.4 (2026-05-14)

### Miscellaneous

* update `engines.vscode` to `^1.120.0` and `@types/vscode` to `1.120.0`
* fix `ip-address@10.1.0` vulnerability (CVE: XSS in Address6 HTML-emitting methods) via overrides
* update `npm` bundled dependency from `11.13.0` to `11.14.1`

## 2.18.3 (2026-05-14)

### Features

* add `onStartupFinished` activation event so the extension auto-loads without clicking the sidebar icon

## 2.18.2 (2026-05-14)

### Features

* add file decoration provider for explorer/editor tab status badges (colored letters like Git)
* SCM view now shows colored status letters (M, A, D, C, etc.) instead of SVG icons, consistent with Git behavior

## 2.18.1 (2026-05-13)

### Features

* add extensible i18n translation system for SCM resource group labels (zh-cn, zh-tw, ja, ko)
* add "Wait for commit" staging area (virtual changelist) with stage/unstage commands
* commit now uses staged files directly instead of file picker popup
* persist staged files across sessions via workspace state

## 2.18.0 (2026-05-13)

### Features

* add AI-powered commit message generation using VS Code Language Model API (e.g., GitHub Copilot)
* add sparkle button (✨) in SCM title bar to generate commit messages
* add `svn.selectAIModel` command with QuickPick model selection
* support custom AI prompt template with `{diff}` and `{language}` placeholders
* support specifying language model via `svn.ai.model` setting
* auto-detect VS Code display language for localized commit messages

### Bug Fixes

* fix `svn.branchchanges.refresh` command missing

## 2.17.3 (2026-04-26)

### Bug Fixes

* fix no-op string replacement in checkout command
* remove sensitive URL from checkout progress title
* add permissions block to GitHub Actions workflows
* sync artifact filenames with new package name

## 2.17.2 (2026-04-26)

### Miscellaneous

* update dependencies
* add ignore VSCode Exclude Rules config option
* add svn command hooks config option
* add zh-cn translation
* rename package from `svn-scm` to `svn-scm-modified`
* migrate repository from JohnstonCode to NavAI-B
* update CI/CD workflows and release configuration for new package name

# [2.17.0](https://github.com/JohnstonCode/svn-scm/compare/v2.16.1...v2.17.0) (2023-06-22)


### Features

* replace keyar with vscode SecretStorage ([#1600](https://github.com/JohnstonCode/svn-scm/issues/1600)) ([715171d](https://github.com/JohnstonCode/svn-scm/commit/715171d995ff891e4f7f049687e2b73884e336ea))

## [2.16.1](https://github.com/JohnstonCode/svn-scm/compare/v2.16.0...v2.16.1) (2023-06-19)


### Bug Fixes

* Use path.posix to handle uri related paths ([#1598](https://github.com/JohnstonCode/svn-scm/issues/1598)) ([1ea1b26](https://github.com/JohnstonCode/svn-scm/commit/1ea1b26e14cdfeea941ece35004aa659c80c9a2e))

# [2.16.0](https://github.com/JohnstonCode/svn-scm/compare/v2.15.7...v2.16.0) (2023-06-19)


### Features

* switch to codicons ([#1553](https://github.com/JohnstonCode/svn-scm/issues/1553)) ([4106832](https://github.com/JohnstonCode/svn-scm/commit/4106832510caab108c28022e4c7773d89cb7a4b4))

## [2.15.7](https://github.com/JohnstonCode/svn-scm/compare/v2.15.6...v2.15.7) (2022-12-23)


### Bug Fixes

* remove unsupported badges ([#1592](https://github.com/JohnstonCode/svn-scm/issues/1592)) ([c9e74ad](https://github.com/JohnstonCode/svn-scm/commit/c9e74ad4c5c059bccbfb3d60fabcb8311211d75c))

## [2.15.6](https://github.com/JohnstonCode/svn-scm/compare/v2.15.5...v2.15.6) (2022-12-21)


### Bug Fixes

* bind repoWatch to RepositoryFilesWatcher object ([#1591](https://github.com/JohnstonCode/svn-scm/issues/1591)) ([32be3f9](https://github.com/JohnstonCode/svn-scm/commit/32be3f9aa6a3b87687e85b2226dc078226b1eb38))

## [2.15.5](https://github.com/JohnstonCode/svn-scm/compare/v2.15.4...v2.15.5) (2022-04-20)


### Bug Fixes

* force deployment ([#1572](https://github.com/JohnstonCode/svn-scm/issues/1572)) ([84db286](https://github.com/JohnstonCode/svn-scm/commit/84db2860962ce6439f1272d6f9abf3825034142f))

## [2.15.4](https://github.com/JohnstonCode/svn-scm/compare/v2.15.3...v2.15.4) (2022-04-19)


### Bug Fixes

* Add --limit=1 when determining branch copy source ([#1571](https://github.com/JohnstonCode/svn-scm/issues/1571)) ([593dfe5](https://github.com/JohnstonCode/svn-scm/commit/593dfe5cb61a4a1ad4c30eda1c212fbf9e7256eb))

## [2.15.3](https://github.com/JohnstonCode/svn-scm/compare/v2.15.2...v2.15.3) (2022-02-04)


### Bug Fixes

* Missing dependency: iconv-lite ([#1558](https://github.com/JohnstonCode/svn-scm/issues/1558)) ([d614c2a](https://github.com/JohnstonCode/svn-scm/commit/d614c2a03cdd65d740a81d1b8a22c4955268e83a))

## [2.15.2](https://github.com/JohnstonCode/svn-scm/compare/v2.15.1...v2.15.2) (2021-12-09)


### Bug Fixes

* added jschardect as dep ([#1549](https://github.com/JohnstonCode/svn-scm/issues/1549)) ([3d627d3](https://github.com/JohnstonCode/svn-scm/commit/3d627d39073b77f724f1cc9be5545981501babc4))

## [2.15.1](https://github.com/JohnstonCode/svn-scm/compare/v2.15.0...v2.15.1) (2021-12-09)


### Bug Fixes

* Added jschardet ([#1548](https://github.com/JohnstonCode/svn-scm/issues/1548)) ([e3dbc82](https://github.com/JohnstonCode/svn-scm/commit/e3dbc821a3ac20b74a7dc0902f995187608258dd))

# [2.15.0](https://github.com/JohnstonCode/svn-scm/compare/v2.14.0...v2.15.0) (2021-11-08)


### Features

* Added Merge command ([#1540](https://github.com/JohnstonCode/svn-scm/issues/1540)) ([87060b3](https://github.com/JohnstonCode/svn-scm/commit/87060b36021361c1d99c29a91b8a22b5b1f34d09))

# [2.14.0](https://github.com/JohnstonCode/svn-scm/compare/v2.13.6...v2.14.0) (2021-10-07)


### Features

* Support SVN_ASP_DOT_NET_HACK env variable ([#1174](https://github.com/JohnstonCode/svn-scm/issues/1174)) ([86c36d2](https://github.com/JohnstonCode/svn-scm/commit/86c36d2166c9e483d2470b088f9cb34c0beb0b81))

## [2.13.6](https://github.com/JohnstonCode/svn-scm/compare/v2.13.5...v2.13.6) (2021-05-31)


### Bug Fixes

* Debounce filesystem events ([#1409](https://github.com/JohnstonCode/svn-scm/issues/1409)) ([7b45ad3](https://github.com/JohnstonCode/svn-scm/commit/7b45ad36bb21ebb71f72e140664b12cdf8b6f329))

## [2.13.5](https://github.com/JohnstonCode/svn-scm/compare/v2.13.4...v2.13.5) (2020-11-24)


### Bug Fixes

* wcrootAbspath can be undefined on older versions of svn ([#1170](https://github.com/JohnstonCode/svn-scm/issues/1170)) ([502d09a](https://github.com/JohnstonCode/svn-scm/commit/502d09a445efe16833e82e446b815a4718b8662c))

## [2.13.4](https://github.com/JohnstonCode/svn-scm/compare/v2.13.3...v2.13.4) (2020-11-21)


### Bug Fixes

* Changed how file paths are shown in branch changes ([#1162](https://github.com/JohnstonCode/svn-scm/issues/1162)) ([8784c5e](https://github.com/JohnstonCode/svn-scm/commit/8784c5e1f9ba91f70cfa2ce464f11d860e74451f))

## [2.13.3](https://github.com/JohnstonCode/svn-scm/compare/v2.13.2...v2.13.3) (2020-11-09)


### Bug Fixes

* use matchBase option when match ignoreList ([#1139](https://github.com/JohnstonCode/svn-scm/issues/1139)) ([09f4114](https://github.com/JohnstonCode/svn-scm/commit/09f4114bf20f37bb669d3a989bd5a3261620900c))

## [2.13.2](https://github.com/JohnstonCode/svn-scm/compare/v2.13.1...v2.13.2) (2020-11-08)


### Bug Fixes

* update ovsx package to fix ovsx release ([3c7f592](https://github.com/JohnstonCode/svn-scm/commit/3c7f592deaf225bbdc2d4ed42eab1e89aac34751))

## [2.13.1](https://github.com/JohnstonCode/svn-scm/compare/v2.13.0...v2.13.1) (2020-11-08)


### Bug Fixes

* fix openvsx release ([#1138](https://github.com/JohnstonCode/svn-scm/issues/1138)) ([f517a9f](https://github.com/JohnstonCode/svn-scm/commit/f517a9f526622c1151e7811b3101e79050802c2b))

# [2.13.0](https://github.com/JohnstonCode/svn-scm/compare/v2.12.4...v2.13.0) (2020-11-08)


### Features

* Add 'svn.sourceControl.ignore' option ([#1116](https://github.com/JohnstonCode/svn-scm/issues/1116)) ([7b4241b](https://github.com/JohnstonCode/svn-scm/commit/7b4241bb03b9fd12870850b53688a8c193df13fc))

## [2.12.4](https://github.com/JohnstonCode/svn-scm/compare/v2.12.3...v2.12.4) (2020-08-25)


### Bug Fixes

* Using custom file system provider over content provider ([#1053](https://github.com/JohnstonCode/svn-scm/issues/1053)) ([4ceeafe](https://github.com/JohnstonCode/svn-scm/commit/4ceeafe7ccbaca7c5c0cadc785d15845bb61fb6a))

## [2.12.3](https://github.com/JohnstonCode/svn-scm/compare/v2.12.2...v2.12.3) (2020-08-09)


### Bug Fixes

* tag open vsx release properly ([#1033](https://github.com/JohnstonCode/svn-scm/issues/1033)) ([486427d](https://github.com/JohnstonCode/svn-scm/commit/486427d80274de0307152daea1ff9bf2727ab6b6))

## [2.12.2](https://github.com/JohnstonCode/svn-scm/compare/v2.12.1...v2.12.2) (2020-08-09)


### Bug Fixes

* Added Open VSX build ([#914](https://github.com/JohnstonCode/svn-scm/issues/914)) ([#963](https://github.com/JohnstonCode/svn-scm/issues/963)) ([d52c630](https://github.com/JohnstonCode/svn-scm/commit/d52c630189d27367bfcbd2e9fc00ee6b1a4686d5))

## [2.12.1](https://github.com/JohnstonCode/svn-scm/compare/v2.12.0...v2.12.1) (2020-08-03)


### Bug Fixes

* Fixed styling on "Commit selected" page ([#1028](https://github.com/JohnstonCode/svn-scm/issues/1028)) ([c63e3a3](https://github.com/JohnstonCode/svn-scm/commit/c63e3a37680b2c6a664afe0d7314f8388c15de41))

# [2.12.0](https://github.com/JohnstonCode/svn-scm/compare/v2.11.7...v2.12.0) (2020-08-03)


### Features

* Added config option to show previous commits by user ([#1023](https://github.com/JohnstonCode/svn-scm/issues/1023)) ([42d3c36](https://github.com/JohnstonCode/svn-scm/commit/42d3c3616697c5ba0459d93fb2940d5335f46e44))

## [2.11.7](https://github.com/JohnstonCode/svn-scm/compare/v2.11.6...v2.11.7) (2020-08-02)


### Bug Fixes

* Fixed webpack dep issue on remote vscode ([#1025](https://github.com/JohnstonCode/svn-scm/issues/1025)) ([9a58729](https://github.com/JohnstonCode/svn-scm/commit/9a58729acf6eadf73a70b51ec269bc3443314639))

## [2.11.6](https://github.com/JohnstonCode/svn-scm/compare/v2.11.5...v2.11.6) (2020-08-01)


### Bug Fixes

* Extension is now bundled with webpack ([#1020](https://github.com/JohnstonCode/svn-scm/issues/1020)) ([2a36ffe](https://github.com/JohnstonCode/svn-scm/commit/2a36ffebba6cfd417f7854e8c3d9e574b1ee6591))

## [2.11.5](https://github.com/JohnstonCode/svn-scm/compare/v2.11.4...v2.11.5) (2020-07-07)


### Bug Fixes

* Typo in keepLocal warning message ([#996](https://github.com/JohnstonCode/svn-scm/issues/996)) ([c8945b8](https://github.com/JohnstonCode/svn-scm/commit/c8945b87f42bfdebd74daaaecadf33cfc9560d1f))

## [2.11.4](https://github.com/JohnstonCode/svn-scm/compare/v2.11.3...v2.11.4) (2020-06-22)


### Bug Fixes

* VSCode now uses iconv-lite-umd ([#975](https://github.com/JohnstonCode/svn-scm/issues/975)) ([3b97b58](https://github.com/JohnstonCode/svn-scm/commit/3b97b58cedfc10169d92a9f3b9166c5f9d6b4f34))

## [2.11.3](https://github.com/JohnstonCode/svn-scm/compare/v2.11.2...v2.11.3) (2020-06-07)


### Bug Fixes

* sourceControl.changesLeftClick setting to 'Open' now works ([#961](https://github.com/JohnstonCode/svn-scm/issues/961)) ([f912d65](https://github.com/JohnstonCode/svn-scm/commit/f912d65b04c37778892245e523708c396f3b73bf))

## [2.11.2](https://github.com/JohnstonCode/svn-scm/compare/v2.11.1...v2.11.2) (2020-06-02)


### Bug Fixes

* made copy titles more consistent with other UIs ([#953](https://github.com/JohnstonCode/svn-scm/issues/953)) ([111df3c](https://github.com/JohnstonCode/svn-scm/commit/111df3cef66ba45a32863c6a37144c92963a4c60))

## [2.11.1](https://github.com/JohnstonCode/svn-scm/compare/v2.11.0...v2.11.1) (2020-05-06)


### Bug Fixes

* Fixed focus out for authentication dialog (close [#918](https://github.com/JohnstonCode/svn-scm/issues/918)) ([#919](https://github.com/JohnstonCode/svn-scm/issues/919)) ([ce57c22](https://github.com/JohnstonCode/svn-scm/commit/ce57c220c62c5ce537ace265e7fede543cbf18f8))

# [2.11.0](https://github.com/JohnstonCode/svn-scm/compare/v2.10.6...v2.11.0) (2020-05-06)


### Features

* Added option to not prompt if commit message is empty (close [#913](https://github.com/JohnstonCode/svn-scm/issues/913)) ([#920](https://github.com/JohnstonCode/svn-scm/issues/920)) ([2f5e2c2](https://github.com/JohnstonCode/svn-scm/commit/2f5e2c215ee6c6113536a80474accb6a8e4d87b3))

## [2.10.6](https://github.com/JohnstonCode/svn-scm/compare/v2.10.5...v2.10.6) (2020-03-12)


### Bug Fixes

* Capitalised conflicts change group name ([#857](https://github.com/JohnstonCode/svn-scm/issues/857)) ([03637f5](https://github.com/JohnstonCode/svn-scm/commit/03637f558df9f6111d58300169e2ed79d00a1af2))

## [2.10.5](https://github.com/JohnstonCode/svn-scm/compare/v2.10.4...v2.10.5) (2020-03-03)


### Bug Fixes

* Fixed no ask for username and password (close [#849](https://github.com/JohnstonCode/svn-scm/issues/849)) ([#850](https://github.com/JohnstonCode/svn-scm/issues/850)) ([856e736](https://github.com/JohnstonCode/svn-scm/commit/856e7364264ef3335d3dca5e777a9fd1d73d3cdd))

## [2.10.4](https://github.com/JohnstonCode/svn-scm/compare/v2.10.3...v2.10.4) (2020-02-28)


### Bug Fixes

* file changes on windows not registering ([#844](https://github.com/JohnstonCode/svn-scm/issues/844)) ([6b3521a](https://github.com/JohnstonCode/svn-scm/commit/6b3521a08cf2d3ef4a57ec0f46c0c271924f3933))

## [2.10.3](https://github.com/JohnstonCode/svn-scm/compare/v2.10.2...v2.10.3) (2020-02-21)


### Bug Fixes

* temp svn fs changed output content type to Buffer to preserve encoding-specific characters ([#836](https://github.com/JohnstonCode/svn-scm/issues/836)) ([f076e64](https://github.com/JohnstonCode/svn-scm/commit/f076e6465dd43a54191154b228e89d08a36fd142))

## [2.10.2](https://github.com/JohnstonCode/svn-scm/compare/v2.10.1...v2.10.2) (2020-02-21)


### Bug Fixes

* added experimental encoding priority list ([#835](https://github.com/JohnstonCode/svn-scm/issues/835)) ([706dbc1](https://github.com/JohnstonCode/svn-scm/commit/706dbc19957bdae7634b7b72120be6f85ba74ad3))

## [2.10.1](https://github.com/JohnstonCode/svn-scm/compare/v2.10.0...v2.10.1) (2020-02-20)


### Bug Fixes

* use experimental detect encoding with svn cat ([#832](https://github.com/JohnstonCode/svn-scm/issues/832)) ([217a981](https://github.com/JohnstonCode/svn-scm/commit/217a9819011243481c1bcb82b604e12f997d08c9))

# [2.10.0](https://github.com/JohnstonCode/svn-scm/compare/v2.9.1...v2.10.0) (2020-02-19)


### Features

* added new experimental encoding detection ([#831](https://github.com/JohnstonCode/svn-scm/issues/831)) ([34edcca](https://github.com/JohnstonCode/svn-scm/commit/34edccaadbb2a71ba555127ba839d84bde15f523))

## [2.9.1](https://github.com/JohnstonCode/svn-scm/compare/v2.9.0...v2.9.1) (2020-02-19)


### Bug Fixes

* scanning root ([#828](https://github.com/JohnstonCode/svn-scm/issues/828)) ([#829](https://github.com/JohnstonCode/svn-scm/issues/829)) ([5cf1387](https://github.com/JohnstonCode/svn-scm/commit/5cf138703bdb046781b0311e0e11e1ec84e49a0e))

# [2.9.0](https://github.com/JohnstonCode/svn-scm/compare/v2.8.0...v2.9.0) (2020-02-19)


### Features

* Allow select files to commit when choose "changes" (close [#472](https://github.com/JohnstonCode/svn-scm/issues/472)) ([#811](https://github.com/JohnstonCode/svn-scm/issues/811)) ([ba4e806](https://github.com/JohnstonCode/svn-scm/commit/ba4e8063e18eff34d0aa68574ecf011d9ac1b7ab))

# [2.8.0](https://github.com/JohnstonCode/svn-scm/compare/v2.7.3...v2.8.0) (2020-02-18)


### Features

* custom user commit icons ([#825](https://github.com/JohnstonCode/svn-scm/issues/825)) ([20ea925](https://github.com/JohnstonCode/svn-scm/commit/20ea925eae54888db602e486dd793294b05e0d1d))

## [2.7.3](https://github.com/JohnstonCode/svn-scm/compare/v2.7.2...v2.7.3) (2020-02-18)


### Bug Fixes

* clean up temp svn files when closed ([#819](https://github.com/JohnstonCode/svn-scm/issues/819)) ([32b1887](https://github.com/JohnstonCode/svn-scm/commit/32b188732cf4a96926db017a5c95edcb9f09614b))

## [2.7.2](https://github.com/JohnstonCode/svn-scm/compare/v2.7.1...v2.7.2) (2020-02-17)


### Bug Fixes

* history view now uses temp svn fs ([#814](https://github.com/JohnstonCode/svn-scm/issues/814)) ([c31eb21](https://github.com/JohnstonCode/svn-scm/commit/c31eb21ba1a06b81713120a1d915c484591c0596))

## [2.7.1](https://github.com/JohnstonCode/svn-scm/compare/v2.7.0...v2.7.1) (2020-02-14)


### Bug Fixes

* Use remote URI to retrieve file for repo log ([#804](https://github.com/JohnstonCode/svn-scm/issues/804)) ([35ac8db](https://github.com/JohnstonCode/svn-scm/commit/35ac8db55211aa5c72f3350deea08bef92ab5068))

# [2.7.0](https://github.com/JohnstonCode/svn-scm/compare/v2.6.2...v2.7.0) (2020-02-12)


### Features

* added svnfs to allow asynchronous log search ([#798](https://github.com/JohnstonCode/svn-scm/issues/798)) ([ef554eb](https://github.com/JohnstonCode/svn-scm/commit/ef554eb66312d1502f49c7aeb215d2d6bec8100c))

## [2.6.2](https://github.com/JohnstonCode/svn-scm/compare/v2.6.1...v2.6.2) (2020-02-11)


### Bug Fixes

* Fixed repeated auths prompt (close [#652](https://github.com/JohnstonCode/svn-scm/issues/652)) ([#799](https://github.com/JohnstonCode/svn-scm/issues/799)) ([42e64a9](https://github.com/JohnstonCode/svn-scm/commit/42e64a977c43c6a9d1200df2543107d9849c70ca))

## [2.6.1](https://github.com/JohnstonCode/svn-scm/compare/v2.6.0...v2.6.1) (2020-01-28)


### Bug Fixes

* fix encoding when comparing file revisions [#788](https://github.com/JohnstonCode/svn-scm/issues/788) ([#789](https://github.com/JohnstonCode/svn-scm/issues/789)) ([f6d5a68](https://github.com/JohnstonCode/svn-scm/commit/f6d5a6807be291c654214d35c84cb101eaa0c57a))

# [2.6.0](https://github.com/JohnstonCode/svn-scm/compare/v2.5.0...v2.6.0) (2020-01-27)


### Features

* Added log search commands ([#782](https://github.com/JohnstonCode/svn-scm/issues/782)) ([6fc635f](https://github.com/JohnstonCode/svn-scm/commit/6fc635fb6488378fa83ed1070d4c27428e2549c0))

# [2.5.0](https://github.com/JohnstonCode/svn-scm/compare/v2.4.3...v2.5.0) (2020-01-26)


### Features

* Added ability to copy revision number to clipboard ([#780](https://github.com/JohnstonCode/svn-scm/issues/780)) ([dc125ec](https://github.com/JohnstonCode/svn-scm/commit/dc125ec3db81fe96ad83da818718da966d62f4c9))

## [2.4.3](https://github.com/JohnstonCode/svn-scm/compare/v2.4.2...v2.4.3) (2020-01-24)


### Bug Fixes

* temp directory permissions ([#778](https://github.com/JohnstonCode/svn-scm/issues/778)) ([#779](https://github.com/JohnstonCode/svn-scm/issues/779)) ([3d69ae5](https://github.com/JohnstonCode/svn-scm/commit/3d69ae56f256eb29a4123a5c63fb6bc14129ce96))

## [2.4.2](https://github.com/JohnstonCode/svn-scm/compare/v2.4.1...v2.4.2) (2020-01-13)


### Reverts

* Revert "chore(package): update semantic-release to version 16.0.… (#776) ([7e66eac](https://github.com/JohnstonCode/svn-scm/commit/7e66eac596494e99c0590276c747ab8b3cb07ea9)), closes [#776](https://github.com/JohnstonCode/svn-scm/issues/776)

## [2.4.1](https://github.com/JohnstonCode/svn-scm/compare/v2.4.0...v2.4.1) (2020-01-09)


### Bug Fixes

* temp files are created in uid directory ([#774](https://github.com/JohnstonCode/svn-scm/issues/774)) ([b779ef2](https://github.com/JohnstonCode/svn-scm/commit/b779ef21f5811c72db5e6f8dfde602469d1124e3))

# [2.4.0](https://github.com/JohnstonCode/svn-scm/compare/v2.3.0...v2.4.0) (2020-01-07)


### Features

* Add remove unversioned command ([#769](https://github.com/JohnstonCode/svn-scm/issues/769)) ([177bb0b](https://github.com/JohnstonCode/svn-scm/commit/177bb0baf88cf01b618503ce4c8c2a1569ec5ea4))

# [2.3.0](https://github.com/JohnstonCode/svn-scm/compare/v2.2.1...v2.3.0) (2020-01-01)


### Features

* New svn icon ([#758](https://github.com/JohnstonCode/svn-scm/issues/758)) ([c1c20b4](https://github.com/JohnstonCode/svn-scm/commit/c1c20b4))

## [2.2.1](https://github.com/JohnstonCode/svn-scm/compare/v2.2.0...v2.2.1) (2019-12-27)


### Bug Fixes

* Temp files are encoded using default encoding setting ([#765](https://github.com/JohnstonCode/svn-scm/issues/765)) ([6c2748a](https://github.com/JohnstonCode/svn-scm/commit/6c2748a))

# [2.2.0](https://github.com/JohnstonCode/svn-scm/compare/v2.1.3...v2.2.0) (2019-12-27)


### Features

* Added pretty descriptions to treeview ([#759](https://github.com/JohnstonCode/svn-scm/issues/759)) ([73de872](https://github.com/JohnstonCode/svn-scm/commit/73de872))

## [2.1.3](https://github.com/JohnstonCode/svn-scm/compare/v2.1.2...v2.1.3) (2019-11-16)


### Bug Fixes

* Added check for jschardet constants ([#745](https://github.com/JohnstonCode/svn-scm/issues/745)) ([7594012](https://github.com/JohnstonCode/svn-scm/commit/7594012))

## [2.1.2](https://github.com/JohnstonCode/svn-scm/compare/v2.1.1...v2.1.2) (2019-11-15)


### Bug Fixes

* Debounce repo watcher ([#742](https://github.com/JohnstonCode/svn-scm/issues/742)) ([a34b79b](https://github.com/JohnstonCode/svn-scm/commit/a34b79b))

## [2.1.1](https://github.com/JohnstonCode/svn-scm/compare/v2.1.0...v2.1.1) (2019-11-14)


### Bug Fixes

* Fix cwd when running svn commands for remoteRepository ([#738](https://github.com/JohnstonCode/svn-scm/issues/738)) ([2c0dd2d](https://github.com/JohnstonCode/svn-scm/commit/2c0dd2d))

# [2.1.0](https://github.com/JohnstonCode/svn-scm/compare/v2.0.2...v2.1.0) (2019-11-13)


### Features

* Added Branches tree view ([#729](https://github.com/JohnstonCode/svn-scm/issues/729)) ([cecd185](https://github.com/JohnstonCode/svn-scm/commit/cecd185))

## [2.0.2](https://github.com/JohnstonCode/svn-scm/compare/v2.0.1...v2.0.2) (2019-11-11)


### Bug Fixes

* Fixed CSP policy for commit page ([#733](https://github.com/JohnstonCode/svn-scm/issues/733)) ([6996ff0](https://github.com/JohnstonCode/svn-scm/commit/6996ff0))

## [2.0.1](https://github.com/JohnstonCode/svn-scm/compare/v2.0.0...v2.0.1) (2019-11-10)


### Bug Fixes

* Stop retrieving info of repo root ([#728](https://github.com/JohnstonCode/svn-scm/issues/728)) ([12e584b](https://github.com/JohnstonCode/svn-scm/commit/12e584b))

# [2.0.0](https://github.com/JohnstonCode/svn-scm/compare/v1.54.11...v2.0.0) (2019-11-08)


### Bug Fixes

* Removed proposed api ([#690](https://github.com/JohnstonCode/svn-scm/issues/690)) ([7fb3966](https://github.com/JohnstonCode/svn-scm/commit/7fb3966))


### BREAKING CHANGES

* Removed proposed api functionallity (#675)

## [1.54.11](https://github.com/JohnstonCode/svn-scm/compare/v1.54.9...v1.54.11) (2019-10-29)


### Bug Fixes

* Readded activation event

## [1.54.9](https://github.com/JohnstonCode/svn-scm/compare/v1.54.8...v1.54.9) (2019-10-29)


### Bug Fixes

* Fix release ([c95f24b](https://github.com/JohnstonCode/svn-scm/commit/c95f24b))

## [1.54.8](https://github.com/JohnstonCode/svn-scm/compare/v1.54.7...v1.54.8) (2019-10-29)


### Bug Fixes

* diff files now have unique paths ([#694](https://github.com/JohnstonCode/svn-scm/issues/694)) ([0ff8666](https://github.com/JohnstonCode/svn-scm/commit/0ff8666))

## [1.54.7](https://github.com/JohnstonCode/svn-scm/compare/v1.54.6...v1.54.7) (2019-10-28)


### Bug Fixes

* checking for lock field when parsing xml entries ([#693](https://github.com/JohnstonCode/svn-scm/issues/693)) ([5cb1413](https://github.com/JohnstonCode/svn-scm/commit/5cb1413))

## [1.54.6](https://github.com/JohnstonCode/svn-scm/compare/v1.54.5...v1.54.6) (2019-10-08)


### Bug Fixes

* Fixed 'split' of undefined (close [#611](https://github.com/JohnstonCode/svn-scm/issues/611)) ([#678](https://github.com/JohnstonCode/svn-scm/issues/678)) ([d6d3369](https://github.com/JohnstonCode/svn-scm/commit/d6d3369))

## [1.54.5](https://github.com/JohnstonCode/svn-scm/compare/v1.54.4...v1.54.5) (2019-10-02)


### Bug Fixes

* Force locale to en_US.UTF-8 (close [#660](https://github.com/JohnstonCode/svn-scm/issues/660)) ([#667](https://github.com/JohnstonCode/svn-scm/issues/667)) ([05396cb](https://github.com/JohnstonCode/svn-scm/commit/05396cb))

## [1.54.4](https://github.com/JohnstonCode/svn-scm/compare/v1.54.3...v1.54.4) (2019-07-15)


### Bug Fixes

* Fixes single click diff on incoming change tree ([#643](https://github.com/JohnstonCode/svn-scm/issues/643)) ([da854b9](https://github.com/JohnstonCode/svn-scm/commit/da854b9))

## [1.54.3](https://github.com/JohnstonCode/svn-scm/compare/v1.54.2...v1.54.3) (2019-07-01)


### Bug Fixes

* Commit icon for undefined author ([#626](https://github.com/JohnstonCode/svn-scm/issues/626)) ([85c07e4](https://github.com/JohnstonCode/svn-scm/commit/85c07e4))

## [1.54.2](https://github.com/JohnstonCode/svn-scm/compare/v1.54.1...v1.54.2) (2019-06-27)


### Bug Fixes

* Fixed prompts for login constantly (close [#552](https://github.com/JohnstonCode/svn-scm/issues/552)) ([#620](https://github.com/JohnstonCode/svn-scm/issues/620)) ([7b733ac](https://github.com/JohnstonCode/svn-scm/commit/7b733ac))

## [1.54.1](https://github.com/JohnstonCode/svn-scm/compare/v1.54.0...v1.54.1) (2019-06-17)


### Bug Fixes

* Fixed config scope for svn.path (close [#616](https://github.com/JohnstonCode/svn-scm/issues/616)) ([#614](https://github.com/JohnstonCode/svn-scm/issues/614)) ([7feabc2](https://github.com/JohnstonCode/svn-scm/commit/7feabc2))

# [1.54.0](https://github.com/JohnstonCode/svn-scm/compare/v1.53.0...v1.54.0) (2019-06-14)


### Features

* Added support to revert from explorer (close [#606](https://github.com/JohnstonCode/svn-scm/issues/606)) ([#608](https://github.com/JohnstonCode/svn-scm/issues/608)) ([02c983b](https://github.com/JohnstonCode/svn-scm/commit/02c983b))

# [1.53.0](https://github.com/JohnstonCode/svn-scm/compare/v1.52.2...v1.53.0) (2019-06-07)


### Features

* Added option to enable proposed features ([#602](https://github.com/JohnstonCode/svn-scm/issues/602)) ([3eedbb5](https://github.com/JohnstonCode/svn-scm/commit/3eedbb5))

## [1.52.2](https://github.com/JohnstonCode/svn-scm/compare/v1.52.1...v1.52.2) (2019-06-04)


### Bug Fixes

* Allow pick commit on multi-line messages ([#601](https://github.com/JohnstonCode/svn-scm/issues/601)) ([269d781](https://github.com/JohnstonCode/svn-scm/commit/269d781))

## [1.52.1](https://github.com/JohnstonCode/svn-scm/compare/v1.52.0...v1.52.1) (2019-06-04)


### Bug Fixes

* Fixed "failed to open path" for remote (close [#593](https://github.com/JohnstonCode/svn-scm/issues/593)) ([#600](https://github.com/JohnstonCode/svn-scm/issues/600)) ([c9190aa](https://github.com/JohnstonCode/svn-scm/commit/c9190aa))

# [1.52.0](https://github.com/JohnstonCode/svn-scm/compare/v1.51.0...v1.52.0) (2019-06-03)


### Features

* Allow multi-line commit messages (close [#471](https://github.com/JohnstonCode/svn-scm/issues/471)) ([#589](https://github.com/JohnstonCode/svn-scm/issues/589)) ([bb06651](https://github.com/JohnstonCode/svn-scm/commit/bb06651))

# [1.51.0](https://github.com/JohnstonCode/svn-scm/compare/v1.50.5...v1.51.0) (2019-06-03)


### Features

* Added support to pick a previous commit message (close [#358](https://github.com/JohnstonCode/svn-scm/issues/358)) ([#599](https://github.com/JohnstonCode/svn-scm/issues/599)) ([b179bd0](https://github.com/JohnstonCode/svn-scm/commit/b179bd0))

## [1.50.5](https://github.com/JohnstonCode/svn-scm/compare/v1.50.4...v1.50.5) (2019-06-03)


### Bug Fixes

* Improved commit message notification (close [#545](https://github.com/JohnstonCode/svn-scm/issues/545)) ([#598](https://github.com/JohnstonCode/svn-scm/issues/598)) ([b5f3488](https://github.com/JohnstonCode/svn-scm/commit/b5f3488))

## [1.50.4](https://github.com/JohnstonCode/svn-scm/compare/v1.50.3...v1.50.4) (2019-06-03)


### Bug Fixes

* Fixed changelists for externals (close [#569](https://github.com/JohnstonCode/svn-scm/issues/569)) ([#597](https://github.com/JohnstonCode/svn-scm/issues/597)) ([3aa381f](https://github.com/JohnstonCode/svn-scm/commit/3aa381f))

## [1.50.3](https://github.com/JohnstonCode/svn-scm/compare/v1.50.2...v1.50.3) (2019-06-03)


### Bug Fixes

* Fixed diff gutter cache (close [#483](https://github.com/JohnstonCode/svn-scm/issues/483)) ([#596](https://github.com/JohnstonCode/svn-scm/issues/596)) ([620b701](https://github.com/JohnstonCode/svn-scm/commit/620b701))

## [1.50.2](https://github.com/JohnstonCode/svn-scm/compare/v1.50.1...v1.50.2) (2019-06-03)


### Bug Fixes

* Fixed diff for files with "@" (close [#223](https://github.com/JohnstonCode/svn-scm/issues/223)) ([#595](https://github.com/JohnstonCode/svn-scm/issues/595)) ([ee41f49](https://github.com/JohnstonCode/svn-scm/commit/ee41f49))

## [1.50.1](https://github.com/JohnstonCode/svn-scm/compare/v1.50.0...v1.50.1) (2019-06-01)


### Bug Fixes

* Fixed encoding detection for gutter (close [#526](https://github.com/JohnstonCode/svn-scm/issues/526)) ([#590](https://github.com/JohnstonCode/svn-scm/issues/590)) ([22e40f9](https://github.com/JohnstonCode/svn-scm/commit/22e40f9))

# [1.50.0](https://github.com/JohnstonCode/svn-scm/compare/v1.49.0...v1.50.0) (2019-05-29)


### Features

* Automatic close repository when folder not exists ([#587](https://github.com/JohnstonCode/svn-scm/issues/587)) ([83d81d2](https://github.com/JohnstonCode/svn-scm/commit/83d81d2))

# [1.49.0](https://github.com/JohnstonCode/svn-scm/compare/v1.48.6...v1.49.0) (2019-05-29)


### Features

* Allow to scan repository on ignored folders (close [#570](https://github.com/JohnstonCode/svn-scm/issues/570)) ([#586](https://github.com/JohnstonCode/svn-scm/issues/586)) ([be7069d](https://github.com/JohnstonCode/svn-scm/commit/be7069d))

## [1.48.6](https://github.com/JohnstonCode/svn-scm/compare/v1.48.5...v1.48.6) (2019-05-24)


### Bug Fixes

* Able to revert folders with children ([#577](https://github.com/JohnstonCode/svn-scm/issues/577)) ([9bf7683](https://github.com/JohnstonCode/svn-scm/commit/9bf7683))

## [1.48.5](https://github.com/JohnstonCode/svn-scm/compare/v1.48.4...v1.48.5) (2019-05-21)


### Bug Fixes

* Show alert to work with code-server ([#579](https://github.com/JohnstonCode/svn-scm/issues/579)) ([605b321](https://github.com/JohnstonCode/svn-scm/commit/605b321))

## [1.48.4](https://github.com/JohnstonCode/svn-scm/compare/v1.48.3...v1.48.4) (2019-05-13)


### Bug Fixes

* Diffs now use internal diff flag ([#572](https://github.com/JohnstonCode/svn-scm/issues/572)) ([42e514c](https://github.com/JohnstonCode/svn-scm/commit/42e514c)), closes [#558](https://github.com/JohnstonCode/svn-scm/issues/558)

## [1.48.3](https://github.com/JohnstonCode/svn-scm/compare/v1.48.2...v1.48.3) (2019-05-13)


### Bug Fixes

* Added origional-fs polyfil for remote vs code ([#571](https://github.com/JohnstonCode/svn-scm/issues/571)) ([9da6001](https://github.com/JohnstonCode/svn-scm/commit/9da6001)), closes [#561](https://github.com/JohnstonCode/svn-scm/issues/561)

## [1.48.2](https://github.com/JohnstonCode/svn-scm/compare/v1.48.1...v1.48.2) (2019-05-10)


### Bug Fixes

* Fixed inline commands for remote changes group ([#568](https://github.com/JohnstonCode/svn-scm/issues/568)) ([8940f6f](https://github.com/JohnstonCode/svn-scm/commit/8940f6f))

## [1.48.1](https://github.com/JohnstonCode/svn-scm/compare/v1.48.0...v1.48.1) (2019-04-24)


### Bug Fixes

* Fixed deleting unversioned folders with nested files [#554](https://github.com/JohnstonCode/svn-scm/issues/554) ([#555](https://github.com/JohnstonCode/svn-scm/issues/555)) ([6cf322c](https://github.com/JohnstonCode/svn-scm/commit/6cf322c))

# [1.48.0](https://github.com/JohnstonCode/svn-scm/compare/v1.47.13...v1.48.0) (2019-04-10)


### Features

* Added revert and revert all command icons to SCM view ([#549](https://github.com/JohnstonCode/svn-scm/issues/549)) ([56a66d0](https://github.com/JohnstonCode/svn-scm/commit/56a66d0))

## [1.47.13](https://github.com/JohnstonCode/svn-scm/compare/v1.47.12...v1.47.13) (2019-04-09)


### Bug Fixes

* Fixed bug when svn path contains @ ([#548](https://github.com/JohnstonCode/svn-scm/issues/548)) ([523d46b](https://github.com/JohnstonCode/svn-scm/commit/523d46b))

## [1.47.12](https://github.com/JohnstonCode/svn-scm/compare/v1.47.11...v1.47.12) (2019-03-29)


### Performance Improvements

* All fs is done async ([#540](https://github.com/JohnstonCode/svn-scm/issues/540)) ([b26602f](https://github.com/JohnstonCode/svn-scm/commit/b26602f))

## [1.47.11](https://github.com/JohnstonCode/svn-scm/compare/v1.47.10...v1.47.11) (2019-03-28)


### Bug Fixes

* Fixed .asar file locking (close [#437](https://github.com/JohnstonCode/svn-scm/issues/437)) ([#539](https://github.com/JohnstonCode/svn-scm/issues/539)) ([66af99b](https://github.com/JohnstonCode/svn-scm/commit/66af99b))

## [1.47.10](https://github.com/JohnstonCode/svn-scm/compare/v1.47.9...v1.47.10) (2019-03-27)


### Bug Fixes

* Fixed watch files changes with external ([#538](https://github.com/JohnstonCode/svn-scm/issues/538)) ([2899a60](https://github.com/JohnstonCode/svn-scm/commit/2899a60))

## [1.47.9](https://github.com/JohnstonCode/svn-scm/compare/v1.47.8...v1.47.9) (2019-03-27)


### Bug Fixes

* Fixed ignore folder context on explorer (close [#438](https://github.com/JohnstonCode/svn-scm/issues/438)) ([#533](https://github.com/JohnstonCode/svn-scm/issues/533)) ([3354958](https://github.com/JohnstonCode/svn-scm/commit/3354958))

## [1.47.8](https://github.com/JohnstonCode/svn-scm/compare/v1.47.7...v1.47.8) (2019-03-27)


### Bug Fixes

* Fixed set changelist from command palette (close [#460](https://github.com/JohnstonCode/svn-scm/issues/460)) ([#532](https://github.com/JohnstonCode/svn-scm/issues/532)) ([93f1030](https://github.com/JohnstonCode/svn-scm/commit/93f1030))

## [1.47.7](https://github.com/JohnstonCode/svn-scm/compare/v1.47.6...v1.47.7) (2019-03-26)


### Bug Fixes

* Fixed high cpu usage by parallel svn processes (close [#463](https://github.com/JohnstonCode/svn-scm/issues/463)) ([#531](https://github.com/JohnstonCode/svn-scm/issues/531)) ([e70872c](https://github.com/JohnstonCode/svn-scm/commit/e70872c))

## [1.47.6](https://github.com/JohnstonCode/svn-scm/compare/v1.47.5...v1.47.6) (2019-03-26)


### Bug Fixes

* Fixed unable to commit (close [#515](https://github.com/JohnstonCode/svn-scm/issues/515)) ([#530](https://github.com/JohnstonCode/svn-scm/issues/530)) ([72d9bd8](https://github.com/JohnstonCode/svn-scm/commit/72d9bd8))

## [1.47.5](https://github.com/JohnstonCode/svn-scm/compare/v1.47.4...v1.47.5) (2019-03-16)


### Bug Fixes

* Removed sync fs calls from model ([#505](https://github.com/JohnstonCode/svn-scm/issues/505)) ([516dc22](https://github.com/JohnstonCode/svn-scm/commit/516dc22))

## [1.47.4](https://github.com/JohnstonCode/svn-scm/compare/v1.47.3...v1.47.4) (2019-03-15)


### Bug Fixes

* If encoding is passed to svn.ts it uses that rather than guessing ([#499](https://github.com/JohnstonCode/svn-scm/issues/499)) ([17c5438](https://github.com/JohnstonCode/svn-scm/commit/17c5438)), closes [#483](https://github.com/JohnstonCode/svn-scm/issues/483)

## [1.47.3](https://github.com/JohnstonCode/svn-scm/compare/v1.47.2...v1.47.3) (2019-03-15)


### Bug Fixes

* Make deletion modal less intrusive ([#498](https://github.com/JohnstonCode/svn-scm/issues/498)) ([1585771](https://github.com/JohnstonCode/svn-scm/commit/1585771)), closes [#487](https://github.com/JohnstonCode/svn-scm/issues/487)

## [1.47.2](https://github.com/JohnstonCode/svn-scm/compare/v1.47.1...v1.47.2) (2019-03-15)


### Bug Fixes

* Fixed windows network drive issues ([#497](https://github.com/JohnstonCode/svn-scm/issues/497)) ([6a6c846](https://github.com/JohnstonCode/svn-scm/commit/6a6c846)), closes [#466](https://github.com/JohnstonCode/svn-scm/issues/466) [#451](https://github.com/JohnstonCode/svn-scm/issues/451) [#494](https://github.com/JohnstonCode/svn-scm/issues/494)

## [1.47.1](https://github.com/JohnstonCode/svn-scm/compare/v1.47.0...v1.47.1) (2019-02-12)


### Bug Fixes

* path normalizer ([#477](https://github.com/JohnstonCode/svn-scm/issues/477)) ([db214dd](https://github.com/JohnstonCode/svn-scm/commit/db214dd))

# [1.47.0](https://github.com/JohnstonCode/svn-scm/compare/v1.46.4...v1.47.0) (2018-12-21)


### Bug Fixes

* Created matchAll function wrapper for minimatch so dir globs are properly ignored ([#432](https://github.com/JohnstonCode/svn-scm/issues/432)) ([dda6f13](https://github.com/JohnstonCode/svn-scm/commit/dda6f13))


### Features

* Added History lens ([#440](https://github.com/JohnstonCode/svn-scm/issues/440)) ([35988d1](https://github.com/JohnstonCode/svn-scm/commit/35988d1))

## [1.46.4](https://github.com/JohnstonCode/svn-scm/compare/v1.46.3...v1.46.4) (2018-12-05)


### Bug Fixes

* Fixed searching nested repositories ([#430](https://github.com/JohnstonCode/svn-scm/issues/430)) ([c82fa33](https://github.com/JohnstonCode/svn-scm/commit/c82fa33))

## [1.46.3](https://github.com/JohnstonCode/svn-scm/compare/v1.46.2...v1.46.3) (2018-11-28)


### Bug Fixes

* Fix ignore SCM context menu ([#425](https://github.com/JohnstonCode/svn-scm/issues/425)) ([8f55f24](https://github.com/JohnstonCode/svn-scm/commit/8f55f24))

## [1.46.2](https://github.com/JohnstonCode/svn-scm/compare/v1.46.1...v1.46.2) (2018-11-19)


### Bug Fixes

* Fixed svn status letter in file explorer ([#419](https://github.com/JohnstonCode/svn-scm/issues/419)) ([da656c2](https://github.com/JohnstonCode/svn-scm/commit/da656c2))

## [1.46.1](https://github.com/JohnstonCode/svn-scm/compare/v1.46.0...v1.46.1) (2018-11-19)


### Bug Fixes

* Changed "Pull selected changes" to "Update selected" to better reflect svn command name ([#416](https://github.com/JohnstonCode/svn-scm/issues/416)) ([4719239](https://github.com/JohnstonCode/svn-scm/commit/4719239))

# [1.46.0](https://github.com/JohnstonCode/svn-scm/compare/v1.45.4...v1.46.0) (2018-11-19)


### Features

* Added config option to choose changes left click command ([#417](https://github.com/JohnstonCode/svn-scm/issues/417)) ([dc661cc](https://github.com/JohnstonCode/svn-scm/commit/dc661cc))

## [1.45.4](https://github.com/JohnstonCode/svn-scm/compare/v1.45.3...v1.45.4) (2018-11-17)


### Bug Fixes

* Fixed credentials for remote changes (Close [#401](https://github.com/JohnstonCode/svn-scm/issues/401)) ([#413](https://github.com/JohnstonCode/svn-scm/issues/413)) ([75600e5](https://github.com/JohnstonCode/svn-scm/commit/75600e5))

## [1.45.3](https://github.com/JohnstonCode/svn-scm/compare/v1.45.2...v1.45.3) (2018-11-17)


### Bug Fixes

* Fixed set changelist context menu ([#404](https://github.com/JohnstonCode/svn-scm/issues/404)) ([7c0886c](https://github.com/JohnstonCode/svn-scm/commit/7c0886c))

## [1.45.2](https://github.com/JohnstonCode/svn-scm/compare/v1.45.1...v1.45.2) (2018-11-13)


### Bug Fixes

* Removed jschardet and iconv-lite from vsix ([#409](https://github.com/JohnstonCode/svn-scm/issues/409)) ([710090a](https://github.com/JohnstonCode/svn-scm/commit/710090a))

## [1.45.1](https://github.com/JohnstonCode/svn-scm/compare/v1.45.0...v1.45.1) (2018-11-09)


### Bug Fixes

* Removed no open repositories message ([#407](https://github.com/JohnstonCode/svn-scm/issues/407)) ([7618332](https://github.com/JohnstonCode/svn-scm/commit/7618332))

# [1.45.0](https://github.com/JohnstonCode/svn-scm/compare/v1.44.4...v1.45.0) (2018-10-30)


### Features

* Added set change list to explorer context ([#399](https://github.com/JohnstonCode/svn-scm/issues/399)) ([9a90fa7](https://github.com/JohnstonCode/svn-scm/commit/9a90fa7)), closes [#252](https://github.com/JohnstonCode/svn-scm/issues/252)

## [1.44.4](https://github.com/JohnstonCode/svn-scm/compare/v1.44.3...v1.44.4) (2018-10-26)


### Bug Fixes

* Fixed compatibility with SlikSVN ([#397](https://github.com/JohnstonCode/svn-scm/issues/397)) ([21b4f6d](https://github.com/JohnstonCode/svn-scm/commit/21b4f6d))

## [1.44.3](https://github.com/JohnstonCode/svn-scm/compare/v1.44.2...v1.44.3) (2018-10-25)


### Bug Fixes

* Removed revert confirmation alert (close [#395](https://github.com/JohnstonCode/svn-scm/issues/395)) ([#396](https://github.com/JohnstonCode/svn-scm/issues/396)) ([4dce3c9](https://github.com/JohnstonCode/svn-scm/commit/4dce3c9))

## [1.44.2](https://github.com/JohnstonCode/svn-scm/compare/v1.44.1...v1.44.2) (2018-10-23)


### Bug Fixes

* Improved svn detection (close [#389](https://github.com/JohnstonCode/svn-scm/issues/389)) ([#391](https://github.com/JohnstonCode/svn-scm/issues/391)) ([dabb916](https://github.com/JohnstonCode/svn-scm/commit/dabb916))

## [1.44.1](https://github.com/JohnstonCode/svn-scm/compare/v1.44.0...v1.44.1) (2018-10-17)


### Bug Fixes

* Fix Svn not found on vs code reload ([a167caf](https://github.com/JohnstonCode/svn-scm/commit/a167caf))

# [1.44.0](https://github.com/JohnstonCode/svn-scm/compare/v1.43.0...v1.44.0) (2018-10-16)

### Features

- Added command Open Changes with PREV ([#378](https://github.com/JohnstonCode/svn-scm/issues/378)) ([9353d14](https://github.com/JohnstonCode/svn-scm/commit/9353d14))
