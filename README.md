# workgraphd

> **This repository moved.** The code is now in the `workgraphd` directory of [gjtorikian/workgraph](https://github.com/gjtorikian/workgraph). This repository is an archive. It gets no more changes.

Local TypeScript supervisor for pi-workgraph. The workg CLI, the Rex actions and the optional bot adapter use the same authenticated v1 API. Run one supervisor on the machine with the repositories, Pi, Git and provider credentials. Rex connects clients to that machine. Keep HTTP on loopback.

## First run

Use Node 22.16 or newer. From a source checkout run `npm ci`, `npm run typecheck` and `npm test`. Prepend `bin/` to PATH or install the packed npm module. A standalone install needs no dashboard checkout.

```sh
# Use either a staged copy of the old registry or a fresh registration.
workgraphd config stage "$HOME/.config/pi-workgraph-ui"
# For a fresh registry instead, use workgraphd project add /absolute/repo Project
workgraphd serve --observer
```

In a second terminal, use `workg doctor`, `workg inbox --all` and `workg rex install`. The observer opens project databases read-only and maintains a private index. It does no migrations, child launches, automatic reviews or write commands. It sees changes to issue stores. The registry and PR cache are snapshots, and coordinator status refers to this process. Use the original owner for live control during migration.

Configuration defaults to `~/.config/workgraphd` and service state defaults to `~/.local/state/workgraphd`, respecting XDG directories. Override with WORKGRAPHD_CONFIG_DIR and WORKGRAPHD_STATE_DIR. The daemon creates profile.json, a local token, a stable host identity and a SQLite journal. Protect these directories. The profile contains the token path. Never copy credentials to a phone or a public repo. Configuration can include a private .env file. Preserve WORKGRAPH_STORE, PI_CODING_AGENT_DIR and the original Git and Pi settings.

## Host tasks and subscriptions

The active host resolves a free-form task through `POST /api/v1/task-plans`. The operator chooses an exact plan and submits it through the normal receipt API. A subscribed checkout uses the existing issue workflow. Standalone tasks are addressed as `tasks/ID` in the same Inbox. No synthetic repository is added. The command `workg subscriptions` shows only watched repositories.

For a request like `fix https://github.com/example/demo/issues/931`, the host reads the issue title, body and paginated comments with `gh` when the operator submits `run` or `create`. Preview makes no issue lookup. Up to five distinct issue URLs share 40,000 characters of quoted reference text. Longer excerpts are marked. The host never follows links in that text or uses it to grant permissions. A lookup failure rejects the command before creating work. A repeated command ID returns the saved receipt. Explicit GitHub issue imports include comments within the existing import size limit.

For a task about one GitHub PR, the host can match a subscription by its Git origin or use a named checkout. Multiple matches appear as separate choices. Paths supplied by the operator take precedence. A read-only question such as `Why is https://github.com/example/platform/pull/17 failing?` shows a GitHub checks preview when the checkout matches. Only starting that task fetches check status and a bounded error excerpt from up to three failed Actions jobs. The host checks the job repository, run, job ID and PR commit. Pi receives that evidence as untrusted data and has file inspection tools only. No polling subscription is created.

For a writable, unsubscribed Git checkout the plan pins the committed HEAD, current branch and GitHub origin when present. The host makes a private local clone under its task directory, removes the remote and runs a coordinator on one private issue. A user can continue that result without subscribing. A missing check prompts for `/check COMMAND` through the versioned decision mechanism before any model work. Only supply a trusted single-line verification command.

The host can draft that command. A draft needs one PR link in the request, in the repository of the checkout. The words of the request select the kinds of check: format, lint, types, build and test. A request that refers to CI also uses the names of the failed checks on the PR. The PR file list selects the packages. The draft runs only script names from each package manifest, and it prefers a script that reports over a script that writes. The decision carries the draft as `suggestedAnswer`. The host applies a draft only when it arrives in an answer command. When the evidence is not sufficient, the host asks the plain question.

A request to change one PR starts from the PR head. The request must name the PR as the place of the work, for example `fix the lint errors on PR_URL` or `get PR_URL green`. The checkout must be a one-off checkout of the PR's repository. The host reads the open PR on submission and pins its head commit. If the checkout does not have that commit, the host fetches `refs/pull/N/head` into the private clone only. The operator's checkout, branch and index do not change. The host refuses a PR from a fork, because the task runs the PR's code and the host cannot push to a fork. The result stays local until the operator sends `push`. That push obeys the rules for a review edit: the PR head must not move, and the branch must not be a base branch. A link in any other position is a reference only, and the task keeps the commit of the checkout.

Scratch work, non-Git folders, comparisons and patch-only reviews use the existing single-agent paths.

### Review and delivery

New implementations use `planned` unless System One reports at least 60% probability of low priority. That shortcut selects `reviewed` and skips the written plan. Both paths stop locally. `PWUI_TRIAGE=0` disables the shortcut. The daemon suppresses automatic finalization and outcome jobs even when an older registry or environment includes them. `workgraph_delivery=manual` carries the same boundary to the core. Existing historical issues keep their previous state.

The Inbox projects a closed, accepted issue with matching proof as **verified**. `workg diff REF` compares the reviewed Git tree with its base. `workg close REF` archives it locally. `workg deliver REF --preview` reads only local data. After operator confirmation, the versioned `deliver` command checks the proof and GitHub destination again, verifies the branch is unused and the remote base matches, creates a commit from the reviewed tree, pushes a new branch and opens one pull request with `gh`. It never merges. An uncertain response leaves a receipt for inspection and blocks another publication attempt for the issue.

Delivery honors `commit.gpgSign` in the original checkout, including repository-specific signing keys for one-off tasks. A required signature must succeed before the push. If Git cannot sign, the verified change stays local and can be retried. The preview never signs. A remote using SSH may also require separate approval to read or push. For example, a locked 1Password vault can block either step even when the app remembers a previous approval.

On an existing project PR, `workg push REF` or an explicit `commit and push` follow-up grants the host permission to fast-forward that PR’s exact head. A request during implementation waits for successful verification and independent review. `fix and push` starts the fix and requests publication. Use `cancel push` to withdraw a pending request. The worker keeps its changes local. The host checks the verified tree, target repository and branch, ancestry and remote head before updating GitHub. A changed head, fork, default branch or missing proof blocks publication. Slack reactions cannot grant a push. A new PR uses the delivery preview.

### Local archive

The v1 `close` action archives a result on the host. An unclaimed, escalated failure or a confirmed halt can be archived without changing its original phase or recording a successful check. The host retains the checkout and linked PR. An open PR alone does not bring an explicitly archived result back to the Inbox. Check the card's current actions before submitting. An active lease, unanswered decision or unconfirmed cancellation on stopped work requires separate handling.

### Workspace search

Run `workg workspaces add ~/Developer/platform --name "acme monorepo"` to name a trusted Git checkout without subscribing. Use `workg workspaces` to list names or `workg workspaces remove "acme monorepo"` to forget a name. The CLI uses the host's authenticated `/workspaces` read and versioned command API. The resolver reads `workspaces.json` beside the service profile at preview time. The default search roots are `~/Developer`, `~/src` and `~/code`.

```json
{
  "roots": ["~/Developer", "~/src"],
  "aliases": {"example monorepo": "~/src/example"}
}
```

Roots replace the defaults. A bounded search checks up to three directory levels, skipping symlinks, hidden folders and checkout contents. Exact aliases and explicit paths skip the model. For other requests a tool-free Pi invocation extracts repository names from the request. The host resolves local paths, returns choices for ambiguity and rechecks workspace identity before launching work.

### Reading implementation reports

Inbox rows carry a short activity preview. Opening the issue or running `workg show REF` reads the public Markdown output for its current successful implementation or revision. The host checks the project session directory, recorded execution and output preview before opening the report in the client. Missing, expired, oversized (over 1 MiB) or mismatched reports leave the preview available. Metadata-only projects omit the report. For an accepted change, the detail also includes any saved findings from the review recorded for that tree.

### On-demand PR reviews

With the `slack-review-links` capability, `POST /api/v1/task-plans` accepts a Slack message permalink alone or after `review`. The host uses Pi’s `slack_read_thread`, verifies the channel and timestamp, then resolves the GitHub PRs in that message. The preview includes `via: "slack"`. Reviewers receive pinned GitHub targets. Slack text, permalinks and MCP credentials stay out of their prompts. Missing or inaccessible links stop before workspace inference.

With `review-batches`, preview 2 to 20 distinct PR links in one request. The server validates each head, matches any stacked branches in the same repository and creates separate private review tasks in one transaction. A new review on an existing task pins the latest head and starts a fresh conversation. Questions about an earlier result use its saved findings.

The host uses the installed Pi package's MCP runtime and OAuth store in a short-lived process. This integration was tested with Pi 1.6.0 from Homebrew. Pi's CLI currently has no command to invoke one MCP tool. A package layout or Slack response format change can make lookups unavailable. Use `pi mcp list` and, if needed, `pi mcp login slack` on the work host. The global server must be named `slack`, use `https://mcp.slack.com/mcp` and permit `slack_read_thread`. The lookup ignores project configuration and never calls a model or a Slack write tool.

Task workers still use `--no-mcp`. An allowlist of built-in file tools alone can leave additional MCP tools available, including tools that post messages. The separate Slack reaction client supplies GitHub links or explicit work requests. Its bot token and channel membership play no role in the operator's permalink lookup.

### Slack thread imports

With `slack-thread-imports`, an explicit `workg import PROJECT "$link"` uses the same Pi connection to copy the full discussion into a project issue and start work. The link can point to the parent or any reply. The host follows Slack pagination, verifies the parent and linked message and rejects incomplete results before creating issues. The description holds the thread text and author labels returned by Slack, including text beyond the usual 10,000-character import limit. No attachments are downloaded.

The parent timestamp and channel identify the thread within each project. Existing issues imported from a reply are recognized by their saved Slack URL. Repeated imports keep the original snapshot unless you explicitly request a duplicate. Workgraph never polls Slack for subsequent replies. Personal lookups use Pi's OAuth store. Keep any bot credentials in the independent reaction client.

### Queue capacity

`GET /api/v1/work` reports `taskCapacity`. Host tasks share a ceiling of 80% of available logical CPUs, rounded down with a minimum of one worker. Read-only inspections and private reviews share the review limit. Independent scratch tasks and isolated Git workflows can run at the same time, even if multiple PRs share a source. Each workflow has its own coordinator, checkout and cancellation signal. Direct writes to the same directory or an ancestor or descendant must take turns. Set `WORKGRAPHD_REVIEW_CONCURRENCY` or `WORKGRAPHD_SCRATCH_CONCURRENCY` to a positive integer to lower that group’s limit.

The scheduler staggers starts and checks CPU and memory use across the machine. At 80% use of either resource it holds new starts until each pressured resource falls to 70%. Existing processes keep running. Project coordinators have their own limits and contribute to the measured host load. Inspect `task.queuePosition`, `task.waitingFor`, `task.queueReason` and `task.runningTasks` for the reason a particular card is waiting.

For a running private workflow, `phase` comes from the coordinator. Use `displayState` to group work. Review and verification both report `reviewing`, and revisions report `working`. The most recent worker in `current` may have already finished while the next step starts. Wait for `task.state` to reach `verified` before treating a change as ready.

### Review context and standalone tasks

A subscription takes precedence. Otherwise the host matches the base repository against the GitHub `origin` of explicitly named checkout roots with a commit. Exactly one matching checkout gives a requested review the PR title, description, pinned patch and three tools for committed files. The host uses the first available local commit in this order — PR head, PR base, checkout HEAD. The review records that commit and reuses it on follow-up. The patch determines what changed.

Pi runs in the private task directory. Its only tools are `repo_read`, `repo_list` and `repo_search`, supplied by the packaged review source extension. They query Git objects at that commit with lazy fetching disabled. They never read local edits, follow symlinks or run code from a PR. Treat committed files as data shared with the selected model. Subscribed project reviews follow their existing policy.

### Start edits from a completed review

A reply such as `Handle all the MEDIUM/LOW work` starts a separate local workflow on **Enter** in the Inbox or on submission in Rex. The operator can preview edits first with **e** in the Inbox, **Inspect run → Start local edits** in Rex or `workg fix REF "Fix the test" --preview` in a shell. The original review keeps its read-only tools. A named checkout containing the reviewed PR commit is sufficient. No repository subscription is created.

Send `reviewTarget` and the request as `description` to `POST /api/v1/task-plans` with the host ID. The host supplies the checkout and returns a `review-edits` action. Previewing has no side effects. The client submits the action unchanged in a command envelope when the operator requests local edits. The host rechecks the card version, workspace and open PR head, then queues a task in a detached copy at that commit. The initial findings and latest exchange on the reviewed revision travel as reference material. The new task runs checks and independent review locally.

With `review-edit-push`, a direct review reply such as `ok make the edits` authorizes the client to add `pushReviewedHead` with the displayed commit to that action or a project review follow-up. The host records the exact PR branch and commit in the command receipt. It pushes the verified tree once, provided the repository, branch and head still match. A verified local edit can also receive `workg push tasks/EDIT_ID`. A Slack reaction, saved instruction or worker report cannot grant a push. Approval, merge and PR creation remain separate.

Each task created from a review exposes `task.editSource.issueId` and `task.editSource.headSha`. Clients can navigate between an open review and its edits without parsing titles. The read-only diff endpoint still verifies the saved proof for an archived task. Archiving disables delivery.

Repeated requests on the same review, workspace, PR commit and instruction reuse an open active, waiting or verified edit task. Workgraph preserves the original scope when resolving a verification question. When configured checks and root detection yield nothing, a complete PR file list can select the affected Rush or npm packages in the isolated checkout. Before testing, Workgraph checks each package in the edit checkout and installs missing dependencies using the repository’s Rush wrapper or a package lockfile. Temporary checkouts used to test against the base commit get their own setup. It asks for an explicit `/check COMMAND` if it cannot cover every file. A reply of `/check auto` on a waiting review edit task rechecks the PR head and retries detection.

The host binds the checkout identity to the preview and checks it again before starting Pi. Unknown and ambiguous matches get the patch alone with tools disabled. An existing patch-only conversation keeps those permissions. Naming a checkout starts no coordinator, discovery or repository polling. Linked PR status still refreshes independently.

Each standalone task has its own directory. Scratch directories are under `$WORKGRAPHD_STATE_DIR/tasks` and persisted requests, results, and trace events are in `state.db`. Protect these as private data. Writable Pi runs have shell access with the operator's permissions. Only use trusted paths. Multi-workspace comparisons use inspection tools. Single-agent host tasks have a 30-minute limit per attempt. Private Git workflows get two hours overall. Pi Workgraph sets its own implementation and revision limits, which default to 90 minutes per attempt. After an interruption, inspect the workspace before resuming. See the [daily guide](https://github.com/gjtorikian/workg/blob/main/docs/daily-use.md) for examples.

## Test one real pull request

Use this from any directory on the work host with Git, an authenticated `gh`, Pi and `workg` on PATH. The installed observer can stay running.

```sh
pr='https://github.com/OWNER/REPO/pull/123'
workgraphd review-pr "$pr" --check
workgraphd review-pr "$pr" --rex
```

`--check` reads GitHub metadata and the patch, prints the open PR's URL, head SHA and byte count, and exits before invoking Pi. The patch must be nonempty and at most 100,000 bytes.

`--rex` starts a real Pi review with your provider credentials and may incur model charges. It fetches the base commit into a temporary directory and supplies the PR changes as a patch. The launcher invokes `workg review` against a temporary host restricted to that URL and head. Coordinators and automatic reviews stay disabled. Pi has read-only tools. Findings print in the launching terminal and stay off GitHub.

Join the **Review OWNER/REPO PR #123 …** session in Rex. Scroll with the arrow keys. **Tab** shows reviewer runs and **Enter** opens tool events.

- **Ask Pi** by typing a question or suggestion and pressing **Enter**. Each message starts a read-only Pi run with the patch and previous findings and may incur model charges.
- **Approve & Merge** by typing `/merge` or `merge` and pressing **Enter** after a completed review. Check the PR and commit, then type `yes` and press **Enter** to confirm. **Esc** cancels.

Only the confirmed merge command can write to GitHub in this session. It uses the host's `gh` account to approve when needed and squash-merge the reviewed commit. It requires successful checks and a repository that allows squash merges. Missing checks, unfinished checks and failed checks stop the action. If the revision changes, start a fresh review. GitHub may retain an approval even if the merge fails. No merge is queued for later.

Leave the launcher open while you work. It prints the first review. Revised findings appear in Rex. After you finish, press Return at the launcher's final prompt to close the monitor and remove the temporary checkout and history. Omit `--rex` to print a single review and exit without opening a monitor.

## macOS service

Run after initializing the directories. Use the permanent absolute location of the daemon.

```sh
plist="$HOME/Library/LaunchAgents/com.workgraph.workgraphd.plist"
umask 077
python3 scripts/launch-agent.py --node "$(command -v node)" \
  --daemon "$HOME/.local/lib/workgraphd/bin/workgraphd" \
  --config "$HOME/.config/workgraphd" --state "$HOME/.local/state/workgraphd" \
  --port 4520 > "$plist"
plutil -lint "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl print "gui/$(id -u)/com.workgraph.workgraphd"
# Stop before offline administration or replacement
launchctl bootout "gui/$(id -u)/com.workgraph.workgraphd"
```

The agent uses the standard macOS scheduling policy so the API can answer Rex while workers run builds. It writes `service.log` and `service.err` under the state directory. Reconnect via Rex after login. Closing the terminal leaves the service running.

For .NET checks, run `"$HOME/.dotnet/dotnet" --list-sdks` or use the location of your SDK. Pass `--dotnet-root "$HOME/.dotnet"` to `launch-agent.py` if that installation lists the required SDK. The generator checks the installation and puts it first on the service's `PATH` for `dotnet test`. It also sets `DOTNET_ROOT` for app hosts. This affects every project on that Workgraph host. The interactive shell keeps its own tool selection. Generate a replacement plist in a temporary file, validate it and reload the service when idle.

For Rust projects with a pinned toolchain, use `--rustup-bin "$HOME/.cargo/bin"` or `--rustup-bin "$(brew --prefix rustup)/bin"` when rendering the LaunchAgent. The selected directory must include executable rustup, cargo and rustc proxies. Confirm the intended version with `cargo --version` from the project using the same path.

If Rex shows a timeout, check `workg status` and the two logs before restarting. A delayed snapshot can leave the previous task state on screen while workers are still running. The Inbox retries on its own. A restart interrupts those workers. After a long pause, `service.err` records the timer delay and how much CPU time the daemon used over that interval. Sleep can also cause a delay.

For an existing LaunchAgent, `plutil -extract ProcessType raw "$plist"` shows the policy on disk. If it says `Background`, use `plutil -replace ProcessType -string Standard "$plist"` and `plutil -lint "$plist"` to keep the same paths, mode and environment. The change takes effect at the next login or when you unload and load the job while it is idle. A kickstart alone reuses the loaded definition.

### Daily operation on the active service

The active host tracks only PRs linked to project issues and private tasks. It records GitHub head, check counts, review status, conflicts, discussion counts and merge state. `workg prs --refresh` requests the same bounded sweep. Only the host's existing approval and delivery commands can write to GitHub. Reads never start reviews or import a backlog.

`GET /api/v1/brief` returns pending requests, observed changes and priced usage. Ordinary Inbox reads and Slack heartbeats leave the shared cursor untouched. Send the displayed cursor and host ID to `POST /api/v1/brief/read` to advance it monotonically. `GET /api/v1/stats` groups recorded implementation evidence by run and observed models. Missing prices stay unknown. The journal retains compact change labels, identifiers and usage counters separately from expiring tool previews.

For silent Slack intake, set up the bot's [reaction listener](https://github.com/gjtorikian/gjt-bot-ian#board-reactions). Its authenticated heartbeat reports only configured reactions, mode and the most recent disposition. Restarting the host clears this status until the next heartbeat.

See the [daily guide](https://github.com/gjtorikian/workg/blob/main/docs/daily-use.md) or run `workg guide`. Register trusted Git roots with `workg projects add .` while the host is running. Eligible local work may launch immediately. `workg projects remove NAME` requires confirmation and an idle project. It keeps the checkout and store. Both operations use authenticated v1 commands and receipts. The offline admin commands below are still available during maintenance.

`workg discover` uses the host's GitHub CLI account for a one-time search. It filters up to 100 recent results in each category to registered GitHub origins and reports limits and partial failures. Discovery never imports work. `workg status` includes last contact from a Slack adapter that identifies itself with `X-Workgraph-Client: slack` on an authenticated Inbox read. This timestamp resets at restart.

### Worktrees after a merge

The active host checks for a clean implementation checkout when it observes a merged delivery, including cached merges at startup. This covers subscribed projects and private implementation tasks. A PR imported for review, a closed PR without a merge and a local result awaiting publication each leave files in place. Observer and temporary PR sessions perform no cleanup.

The host verifies the delivery URL and commit, accepted tree, issue and run identity, Pi manifest, Git registration, branch and checkout path. It skips active work, locks, hidden index entries, submodules, edits, untracked files and ignored files. A delivered tree may still have staged changes because publishing uses the reviewed Git tree. Those files stay put. Run `workg show REF` to see the latest cleanup result. The next linked PR check retries skipped checkouts. Use `workg prs --refresh` for an immediate check.

Removal uses `git worktree remove` without force. The source checkout, private task base, branch, issue history and manifest remain. A receipt beside `workspace.json` pins the retained commit for a later Pi follow-up. Install the matching pi-workgraph adapter with the host to support reattachment. Back up the receipt with the manifest.

### Move an existing board to the active service

1. Stop intake and the Slack scheduler. Drain the old server, disable its restarter and stop the observer. Record intentional coordinator stops. Only one supervisor may own the stores.
2. Compare the staged registry with the original using `workgraphd config check "$HOME/.config/pi-workgraph-ui/registry.json"`. Check that the PR caches agree, the service uses the same Pi directory and store policy, and any required import credentials are in the private daemon environment.
3. Run `workgraphd inspect` and reconcile live work before proceeding. Back up with `workgraphd backup "$backup/sqlite"` under a fresh private directory. Save the other files listed under Operation and the observer plist. Verify the copy with `node --import tsx scripts/verify-restore.mjs "$backup/sqlite" "$legacyCheckout" "$(command -v workg)"`.
4. Run the disposable rehearsal below. After it passes, regenerate the LaunchAgent with `--active --port 4517` in place of `--port 4520`. Keep the original config and state paths. Bootstrap it and compare `workg doctor --json` and `workg inbox --all --json` with the observer. Check the host ID, project IDs, pauses, attention and any active runs. Reopen the Inbox using `workg rex open`.
5. Point the bot's `WORKG_PROFILE` at the absolute path to the daemon's `profile.json`. Retain its seen file, schedules, run history and thread sessions. Resume at most one scheduler.

For rollback, stop intake and drain the active service. Check pending commands and external effects before switching back. Preserve the latest stores and receipts. Restoring the observer plist and bootstrapping it again returns to read-only operation. Verify host identity and issue state before enabling a writer.

## Operation

Run offline commands after draining and stopping this service. Every administrator takes the profile lock.

- `inspect` reports stores, issues and leases. `backup NEW_DIRECTORY` snapshots the registry, PR cache and databases using the SQLite backup API and verifies their integrity. Also preserve service state, Pi settings, proofs, attachments, retained worktrees, refs, manifests and bot state separately.
- `config export`, `config check FILE` and `config apply FILE` validate and replace a registry while preserving the previous copy. The check reports changed sections. Protect exported settings.
- `project add PATH [NAME]`, `project remove ID`, `project group ID NAME`, `project pause ID`, `project unpause ID` and `attachment add ID FILE` manage registrations, coordinator auto-start and images. A coordinator pause does not suspend other automation.
- `serve --active` enables automation and commands on port 4517. Drain and disable the old owner and restarter first. Reconcile stale leases and interrupted effects, test backups, preserve manual coordinator stops and use an isolated single-project registry for the canary. An active service starts automation immediately. `--legacy` additionally enables the old unauthenticated loopback routes for temporary compatibility. Keep it off unless needed.
- In tests only, a different active port requires an explicit WORKGRAPHD_SANDBOX containing every repository and resolved database. Isolate configuration, state, Pi and external executables too. A port number alone does not isolate a project.
- Check a lost reply with `workg command UUID`. Pending receipts become unknown on restart. Use `workg reconcile UUID` on a merge notice to verify the pinned PR on GitHub and record its observed outcome. `workgraphd reconcile UUID --github --preview` shows the evidence without recording it. Neither operation retries delivery or approval. If verification is inconclusive, investigate the work store, Git and the provider before using `workgraphd reconcile UUID EVIDENCE` offline.

## History and tests

The v1 contract lives in [contract](contract). The journal holds redacted event previews for up to 30 days or 1 GiB of event bodies with periodic pruning. Receipt keys, trace identity and expiration markers persist separately. Use WORKGRAPHD_METADATA_ONLY with comma-separated project IDs to suppress new event previews for those projects. Existing history and underlying issue artifacts remain. Redaction is best effort. Treat the journal as private. Public summaries and tool events depend on executor support. Missing data is explicit. The structured Pi review runner uses read-only tools and limits patch size to 100 KB.

Run `node --import tsx scripts/benchmark.mjs /absolute/path/to/workg` to exercise a disposable registry. The supervisor, shared projections and their existing tests originate from pi-workgraph-ui at f12f08f under the included MIT license. The transition module in shared/plan-review.ts is pinned from pi-workgraph. Keep it synchronized when changing plan policy.

For a migration rehearsal, run `node --import tsx scripts/verify-restore.mjs BACKUP_DIRECTORY LEGACY_CHECKOUT /absolute/path/to/workg` from this checkout. It restores the database snapshots into a temporary directory, verifies integrity, reads them with the observer and compares identity, status, column, attention, actionable decisions and PR state with the legacy reader. It exercises neither external providers nor worktree recovery.

## Rehearse implementation and local review

With Pi on the path and a local pi-workgraph development checkout, run the following command. The rehearsal uses the real Pi coordinator, test executors and a simulated System One response. It uses a temporary Pi home, disables network Git, and checks the two planning paths, the missing-check prompt, diff, PR preview and archive. It creates no PR.

```sh
node --import tsx scripts/rehearse-workflow.mjs "$(command -v workg)" "$HOME/Developer/pi-workgraph"
```

## Rehearse the operator flow

Run these commands in the source checkout with the development dependencies installed.

```sh
node --import tsx scripts/rehearse.mjs "$(command -v workg)"
node --import tsx scripts/rehearse.mjs "$(command -v workg)" --rex
```

The first command uses disposable Git and SQLite data, simulated GitHub and Pi processes, and the installed client to test review, tools, answering, restart and receipt replay. The second adds Mac and iPhone checks. Run `workg rex install` after updating the CLI. The legacy argument for an absolute path to workgraph.lua still works when the file matches the installed bundle.

To include [gjt-bot-ian](https://github.com/gjtorikian/gjt-bot-ian), supply its local source checkout. The rehearsal uses the real bot adapters and a simulated Slack client. It verifies that an existing decision stays silent, a new review generates one notification and retrying the same reaction after restart returns the original receipt. Without `--rex` it also names a second checkout, submits a private review through a reaction, checks the one-line DM and removes the name without subscribing.

```sh
WORKGRAPHD_REHEARSAL_BOT="$HOME/Developer/gjt-bot-ian" \
  node --import tsx scripts/rehearse.mjs "$(command -v workg)"
```

1. Keep the launcher open and join the temporary **Workgraph rehearsal** session on both devices. In the iPhone palette, choose **Workgraph · Inspect rehearsal**. Only this action uses the temporary profile. Return in the launcher also requests the picker.
2. Choose **Sample decision → implementer · interrupted → tool-end · check → Answer decision**. The compatibility failure is a fixture. Type an answer, cancel at the preview and confirm the sample still needs a decision. Repeat and choose **Send answer** once.
3. Press Return in the launcher if it is waiting. It checks for an existing answer before opening a picker. After restart it verifies the receipt, exactly one answer, and the ready state. Press Esc back to the Inbox on both devices. The separate sample PR can still need attention.
4. Press Return in the launcher to finish. To stop early, type **q** and Return at its prompt. The launcher closes its temporary monitor and stops the test server.

If Rex skips a prompt, the same Inbox stays open. Pressing **a** on the sample decision tests the terminal answer path separately. Record native picker and Activity results on the phone before signing off on device support.
