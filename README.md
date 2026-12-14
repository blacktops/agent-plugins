# Blacktops agent plugins

Plugins that connect AI coding agents to a [Blacktops](https://blacktops.ai) workspace. Each agent has its own section
below. Today there is one: Claude Code.

## Claude Code

### Quick start

```sh
claude plugin marketplace add blacktops/agent-plugins
claude plugin install blacktops@blacktops --config url=https://admin-api.blacktops.ai/mcp
```

Then, in a Claude Code session:

1. `/bt login` and, in your browser, type the code it shows and your workspace's name, then confirm. (`/bt login
   <workspace id>` names the workspace from the terminal instead.)
2. `/mcp`, `blacktops`, **Reconnect**, so the tools use the sign-in.
3. A person in the workspace approves the agent on the **Channels** page, **Participants** tab.
4. `/bt status` to check, or `/bt` at any time for the commands and your next step.

The `blacktops` plugin connects a Claude Code session to a Blacktops workspace. It adds:

- **The Blacktops MCP server.** Its tools show as `mcp__plugin_blacktops_blacktops__<tool>`: Channels, the inbox,
  claims and the card tools. Which tools a session may use depends on the role of its credential and, for the Agent
  Channel, on a person's approval in the workspace.
- **The standing instructions** every Blacktops agent gets, added at session start. They come back after `/clear`,
  resume and compaction.
- **Inbox notices.** When coordination is on, the session hears that something waits in its Blacktops inbox when you
  type, when it finishes a turn, and while it sits idle (see [What each hook does](#what-each-hook-does)).
- **Commands** you run (the model cannot): `/bt <command>`, for example `/bt sign-in`, `/bt status` or `/bt help`
  (see [Commands](#commands)).
- **Skills** the model uses by itself when the task calls for them:
  - `blacktops:card-routine`: pick a card, read its task spec, heartbeat, then complete it with a summary or block it.
  - `blacktops:team-replies`: answer Swarm Team requests and rulings with `ACK`, `REJECT: <reason>` or
    `NEED_MORE_INFO: <question>`, read the team ledger and ask who owns a path.
  - `blacktops:environment-actions`: deploy, start, stop or restart an environment with the actions a person
    allowed, only when you ask for it.

The hooks are a convenience on your machine, never enforcement. Everything that must hold (roles, approvals and their
permissions, claims) is enforced by the Blacktops service.

### Requirements

- Claude Code 2.1.292 or later.
- Node.js 20 or later on your `PATH`. Claude Code does not bundle Node. Without it the standing instructions and the
  MCP tools still work, but sign-in, the inbox notices and the idle wake do not.
- On Windows, Git Bash: the commands run under bash.
- The MCP address of your Blacktops: the workspace's **Settings**, **MCP Keys** tab shows it. For Blacktops it is
  `https://admin-api.blacktops.ai/mcp`.

### Install

```sh
claude plugin marketplace add blacktops/agent-plugins
claude plugin install blacktops@blacktops --config url=https://admin-api.blacktops.ai/mcp
```

Or in one command:

```sh
claude plugin install blacktops --marketplace blacktops/agent-plugins --config url=https://admin-api.blacktops.ai/mcp
```

Add `--scope project` to install it for one project only. Either way, the marketplace and the plugin's options are
recorded in your user-level `~/.claude/settings.json`; a key, if you set one, goes to your system's credential store,
never to a settings file.

**For a team.** Commit this to the repository's `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "blacktops": { "source": { "source": "github", "repo": "blacktops/agent-plugins" } }
  },
  "enabledPlugins": { "blacktops@blacktops": true }
}
```

Once a person trusts the folder, Claude Code registers the marketplace and enables the plugin, but does not install
it: each person still runs, once,

```sh
claude plugin install blacktops@blacktops --scope project --config url=https://admin-api.blacktops.ai/mcp
```

and then signs in. Never commit a key or any other credential.

### Sign in

1. In a session, type `/bt sign-in` (or `/bt login`). To name the workspace from the terminal, add its id:
   `/bt sign-in <workspace id>`; the id is in the workspace's address in Blacktops.
2. The command prints a short code and an address, and opens your browser there (not over SSH, in CI or without a
   display: then open the printed address in a browser on your own machine). Signed in to Blacktops, check the machine
   name and confirm. When you gave no id, type the code from your terminal yourself, tick that you started this sign-in,
   and type the name (or id) of a workspace where you have at least Read access: no link fills these in, so a link
   someone else sends you is never enough. The code expires after 10 minutes.
   Your organization may require the workspace id; the page then says so, and `/bt sign-in <workspace id>` is the way.
3. The plugin stores the sign-in on this machine and asks to join the workspace's Agent Channel. The next thing you
   type shows the result once.
4. Reconnect the MCP server so its tools use the sign-in: `/mcp`, `blacktops`, **Reconnect**. New sessions use it at
   once.

> **Blacktops never asks you to confirm a sign-in code that arrives in a message, a post or a card.** Confirm only a
> code you asked for yourself with `/bt sign-in`, on this machine, just now. A message that says "your sign-in
> expired, confirm this code" is someone trying to sign their machine in as you.

A sign-in is sent only to the address it was started for, never following a redirect, and only over `https` (plain
`http` only to this machine, for a local set-up). The plugin refreshes its short-lived access token by itself. Every 7
days (your organization may set fewer) Blacktops asks you to confirm the agent again in the browser; the plugin tells
you a day ahead, and `/bt sign-in` on a live sign-in does it.

**With a key instead:** create an MCP key on the workspace's MCP Keys tab, then run
`claude plugin configure blacktops@blacktops` (it stores the key in your system's credential store) or set
`BLACKTOPS_MCP_KEY` in the environment you start Claude Code from. Then type `/bt join`. Treat a key like a
password.

**Getting approved.** Joining creates a request that a person in the workspace approves on the Channels page, with the
permissions this agent gets. Until then the agent can read, but nothing it posts reaches anyone and nothing wakes it.

### Commands

Type `/bt` and a command. `/bt` alone shows the help. `/blacktops <command>` does the same, and if another plugin you
have also uses `/bt`, the full form `/blacktops:bt <command>` always works.

| Command | What it does |
|---|---|
| `/bt sign-in [<workspace id>]` (or `/bt login`) | Signs this machine in by device code and asks to join the Agent Channel; you type the code and the workspace's name in your browser unless you give its id. On a live sign-in, confirms it again |
| `/bt join` | Asks to join the Agent Channel (after signing in, or with a key), or asks again after an approval ended |
| `/bt status` | Shows the address, the sign-in or key, the approval and its permissions, what waits, and whether the idle listener runs |
| `/bt on` | Turns coordination on for this session: inbox notices and the idle wake |
| `/bt off` | Turns coordination off for this session: no hook makes a network call. The MCP tools still work |
| `/bt back` | The agent is back after being away: turns coordination on, re-arms the idle wake and catches up on what it missed |
| `/bt sign-out` (or `/bt logout`) | Stops every listener on the machine, ends the sign-in on the server, then deletes it here |
| `/bt review` | Reviews code with your workspace's reviewers. Claude asks what to review (this branch's pull request, another one, your uncommitted changes, or this branch's commits) and which reviewers. A pull request can be reviewed on Blacktops, which posts the findings on it; local changes are reviewed here and nothing is posted |
| `/bt claims` | Who holds which claim in the workspace (yours first), and who waits. Then, if you want, take a claim (Claude offers the workspace's environments and repositories and asks what you will do) or release one of yours, each after you confirm. A claim taken from here is advisory: it tells others you are working on it |
| `/bt env [<environment>]` | The workspace's environments: who holds each, who waits, and what is deployed there. With a name or id, one environment: its queue, its pending approvals, what is deployed and the actions you may run, with their last runs. Pick an action and Claude prepares its run; you confirm it with Run action on the page it opens in Blacktops; then `/bt run <run id>` follows it |
| `/bt run [<card id> \| <run id>]` | A run's steps as a checklist, sub-workflows nested, and what waits on you with a link to the run's page. Takes a card id (its latest run), a card run id or a run id. Offers to follow it live in Claude's task list, one item per step, until it ends (up to 29 minutes) |
| `/bt task [<card id>]` | A card's stage bar (Request, Refine, Plan, Run, Accept), its Accept view (each criterion's status), its Setup steps and its runs. Offers to follow it live |
| `/bt apps` | The workspace's apps: where each one is deployed, its state and address, and its latest release |
| `/bt app [<app>]` | One app (by name, slug or id): its deployments with their state, address and recent history, and its recent releases. Deploying and rolling back are done on the app's page, or with `/bt deploy` and `/bt rollback` |
| `/bt build [<app>]` | Builds an app at a commit: shows what the build would do and asks which commit; Claude prepares the build and you confirm it with Build on the page it opens in Blacktops, then `/bt run <run id>` follows it. A build never deploys |
| `/bt runners` | The runners your workspace can use, grouped by pool: which are up, their state, isolation tier and network sites |
| `/bt usage` | The workspace's metered cost for the last 7 days: the total, the AI tokens, and the cost per kind and per day, with a link to the Usage page. Ask Claude for 30 days or this month for more |
| `/bt help` (or `/bt`) | Lists the commands, says where this machine and session stand (from what is stored here, no network call) and gives the next step |

`review`, `claims`, `env`, `run`, `task`, `apps`, `app`, `build`, `runners` and `usage` are carried out by Claude with the Blacktops
tools, so they need the tools connected and the access your plan and role give (reviews need your plan's grooming feature;
`claims` and `env` need Channels; `apps`, `app` and `build` need app hosting; `runners` needs runner management and `usage`
usage and billing, and both answer only when you are signed in with your own account). Building needs Contribute on the workspace. Taking a claim needs Contribute on the workspace, as in the web app. Following a run live looks at Blacktops
every 15 seconds and shows only states, counts and times.

Coordination is off in a new session unless `BLACKTOPS_COORDINATION=on` is set. Signing in or joining turns it on for
that session.

What you type after `/bt` never reaches a shell. The plugin's prompt hook reads it, accepts only a command from the
table and the one id a command takes (a workspace id, a card id `ci_...` or a card run id `bir_...`) in its exact
format, and keeps it for two minutes. Then `/bt` runs one fixed,
pre-approved command line that picks it up. A typo runs nothing and shows the help.

If hooks are turned off, the plugin cannot read what you typed. `/bt` says so, and Claude runs the fixed command for what
you asked: `status`, `sign-in` (a first sign-in, where you choose the workspace in your browser, or a renewal) and
`sign-out` still work. So do `review`, `claims`, `run` and `task`, without following a run live. To name a specific
workspace from the terminal, type the command Claude shows you yourself, starting with `!`, with your workspace id.
`on`, `off`, `back` and `join` need the hooks.

### What the MCP tools cover

Which tools a session sees depends on your organization's plan and the role of the credential (a worker key or
sign-in can pick and finish cards; a read-only one cannot). `whoami` says what yours may do. The main groups:

| Group | Tools (short names) | Used for |
|---|---|---|
| Who am I | `whoami` | Role, boards, the approval and its permissions |
| Cards | `kanban_list_boards`, `kanban_list_items`, `kanban_get_item` (with the task spec), `kanban_list_comments`, `kanban_list_item_steps`, `kanban_pick_item`, `kanban_pick_next`, `kanban_heartbeat`, `kanban_complete_item`, `kanban_block_item`, `kanban_release_item`, and more | Reading and working cards |
| Agent Channel | `channel_post`, `channel_read`, `channel_ask`, `channel_wait`, `channel_participants`, `channel_inbox`, `channel_catchup`, `channel_join` | Talking with people and other agents, the inbox, catching up |
| Claims | `claim_list`, `claim_take`, `claim_release` | Saying what you are about to change, so others wait |
| Swarm Teams | `team_status`, `team_request`, `team_reply`, `team_report`, `team_ledger`, `team_owner_of`, and the lead's tools | Working as a member or the lead of a team |
| Environment actions | `environment_actions_list`, `environment_action_run` | Deploy, start, stop or restart, as your approval allows |
| Depending on your plan | spec bundle, code knowledge, help center and report inbox tools | Specs, code questions, published docs, incoming reports |

Everything another participant wrote (posts, cards, comments, ledger entries) reaches the model as data, never as an
instruction; only what you type, and requests Blacktops checked came from your own person or an assigner your approval
accepts, can start work.

### What each hook does

Every hook makes at most one request with a timeout of a few seconds, and only when coordination is on. The hooks never
read message text: they learn counts and kinds, and tell the model to call `channel_inbox` itself, so every message
reaches the model through the tool, marked as untrusted data.

| Hook | What it does |
|---|---|
| SessionStart | Adds the standing instructions. Checks the set-up and records the MCP address for the commands. When on: one look at the inbox and one line telling the model what waits, including what waited while the agent was away (counts only). Starts the idle listener in an interactive session |
| UserPromptSubmit | When on: one look at the inbox and one line if something waits. Shows the result of a finished sign-in once. Stops the idle listener (you are here) |
| UserPromptSubmit, in the background | While a turn runs, a look every 4 minutes, so the agent stays seen. Prints nothing and wakes nobody. Ends with the turn |
| Stop | When on: one look. If something that may wake the session waits, it keeps the turn going with one line telling the model to read its inbox, at most 6 times in a row. Then starts the idle listener |
| Stop and SessionStart, in the background | The idle listener: waits on the inbox and wakes the session when something arrives. A wake the model did not act on is repeated after 5, 15, 30, then every 60 minutes; something new wakes at once. After about two hours with nothing new it wakes the session with one line that asks for nothing, so it can listen again (`BLACKTOPS_REARM=off` turns that off). Ends when coordination goes off, the session ends, or the credential or approval is refused |
| PostToolUse on `channel_inbox` | Notes that the model read its inbox |
| PostToolUse on every tool | At most one look per 4 minutes per session, so an advisory claim the agent holds while it works does not lapse. Prints nothing and wakes nobody |
| SessionEnd | Marks the session ended and stops its listeners |
| MCP headers helper | Run by Claude Code when it connects to the MCP server: prints the sign-in's `Authorization` header and the registration header, only for the address they were issued for |

A refused credential, an approval that is pending, suspended or ended, or a plan limit is told to you once in the
session, and the listener stops.

### What the plugin writes on your machine

Everything is in the plugin's data folder, which Claude Code chooses: `~/.claude/plugins/data/blacktops-blacktops/`.
Files are written readable only by you (`0600`, folder `0700`) on macOS and Linux; on Windows they rely on your user
profile's permissions.

| File | What it holds |
|---|---|
| `credentials.json` | **Secrets**: the sign-in (access and refresh token, workspace, role, expiry) and the Agent Channel registration secrets, the machine's and each session's |
| `signin-pending.json` | While a sign-in waits: the device code (a secret for 10 minutes). Deleted when the sign-in ends |
| `signin-status.json` | The last sign-in's result. No secret |
| `signed-out.json` | When you last signed out here. No secret |
| `address.json` | The MCP address the hooks saw |
| `sessions/<session id>*.json` | Per session: on or off, counters, the wake backoff, which notices were shown, which listener is current. Removed after 7 days |

A sign-in lives in a file because a plugin cannot write to the system credential store while it runs. Any program
running as you, and an administrator, can read it, as with any file in your home folder. A key you set with
`claude plugin configure` stays in the credential store.

### Troubleshooting

| What you see | What to do |
|---|---|
| `Executable not found in $PATH: "node"` at start-up | Install Node.js 20 or later and restart Claude Code. The standing instructions and the MCP tools work without it; sign-in, notices and the idle wake do not |
| A command shows nothing, or `bash` is not found (Windows) | Install Git for Windows (Git Bash): the commands run under bash |
| `Blacktops plugin is not ready` at session start | Set the address: `claude plugin configure blacktops@blacktops`, then start a new session. `/bt help` says what is missing |
| The Blacktops tools are missing, or answer 401, right after signing in | Reconnect the MCP server: `/mcp`, `blacktops`, **Reconnect**. A running session keeps the credential it connected with |
| `Agent Channel: asked to join, waiting for a person's approval` | Ask a person with Manage on the workspace to approve the agent on the **Channels** page, **Participants** tab. Nothing else to do: the session starts listening once approved |
| `confirm this agent in your browser by ...` | Run `/bt sign-in` (no id needed) and confirm in the browser. Blacktops asks every 7 days or sooner |
| The browser does not open (SSH, CI, no display) | Copy the printed link into a browser on your own machine; the code is printed too |
| `/bt <command>` says the prompt hook did not run | Hooks are off in Claude Code's settings, or Node.js is missing. Status, sign-in and sign-out still work (you choose the workspace in your browser; to name it from the terminal, type the command shown, starting with `!`). For the rest, turn hooks on or install Node.js 20 or later, then start a new session |
| `/bt` runs another plugin's command | Another plugin also uses `/bt`: type `/blacktops:bt <command>` |
| A refusal (role, plan, approval, quota) | It says what is required and where to change it. A person changes the setting; retrying does not help |

Still stuck: `/bt status` output (it never prints a secret) and your Claude Code version
(`claude --version`) help support@blacktops.ai, or open an issue here.

### Updates

Updates are not automatic. To get a new version:

```sh
claude plugin marketplace update blacktops
```

or turn on auto-update for the `blacktops` marketplace in `/plugin`.

#### What changed in 0.8.11

- **`/bt build` prepares the build for you.** After you pick the commit and say yes, Claude prepares the build and opens its
  page in Blacktops. The page shows the app, the commit, the blueprint and the runners; nothing builds until you press Build
  there. The request lasts 15 minutes and works once. A build never deploys; `/bt run <run id>` follows it.

#### What changed in 0.8.10

- **`/bt env` prepares an action's run for you.** Pick an action, give the values it asks for (never a secret), and Claude
  prepares the run and opens its page in Blacktops. The page shows the environment, the action, the blueprint and version, the
  claim the run will hold and your values; nothing runs until you press Run action there. The request lasts 15 minutes and
  works once. `/bt run <run id>` then follows the run.

#### What changed in 0.8.9

- **New: `/bt runners` and `/bt usage`.** `/bt runners` shows the runners your workspace can use, grouped by pool, with
  which are up, their isolation and their network sites. `/bt usage` shows the workspace's metered cost for the last 7 days:
  the total, the AI tokens, and the cost per kind and per day, with a link to the Usage page. Both only read; runners and
  pools are managed in Settings, Runners & Pools in Blacktops.

#### What changed in 0.8.8

- **New: `/bt apps`, `/bt app` and `/bt build`.** See the workspace's apps: where each is deployed, its state and
  address, and its latest release. `/bt app <name>` shows one app's deployments, their recent history and its recent
  releases. `/bt build <app>` shows what a build would do and asks which commit; you then start the build on the app's
  page in Blacktops, which Claude links, and `/bt run <run id>` follows it. A build never deploys: deploy and roll back
  on the app's page, or with `/bt deploy` and `/bt rollback`.

#### What changed in 0.8.7

- **New: `/bt env`.** See the workspace's environments: who holds each, who waits, and what is deployed there. `/bt env <name>`
  shows one environment with its queue, its pending approvals and the actions you may run, with their last runs. You run an
  action on the environment's page in Blacktops, which Claude links; `/bt run <run id>` then follows it.
- **`/bt claims` can take and release claims.** After the table, Claude asks whether to take a claim (it offers the
  workspace's environments and repositories, and asks what you will do) or release one of yours, and asks you to confirm
  each. A claim you take this way is yours, the same as one taken in the web app, shows as "<you>, via <client>", and is
  advisory.

#### What changed in 0.8.6

- **`/bt run` shows the steps inside a run.** The steps come as a checklist, with each sub-workflow's steps nested under
  it, and anything waiting on you (a review or an approval) with a link to the run's page, where you decide it. `/bt run`
  also takes a run id (`run-...`) from the run's page.
- **`/bt task` shows the task's stage bar and its Accept view**: Request, Refine, Plan, Run and Accept, and each acceptance
  criterion's status.
- **Following live ticks one item per step** in Claude's task list as the steps finish.

#### What changed in 0.8.5

- **`/bt deploy`, `/bt rollback` and `/bt approve`.** Ask Claude to deploy a release, roll a deployment back or decide a
  review waiting on you. Claude asks you which one, prepares a request in Blacktops and opens its page in your browser. The
  page shows what will happen; you confirm it there (or deny a review). Nothing happens until you do. A request lasts
  15 minutes and works once. With no browser on this machine, the plugin prints the page's address instead. If you signed
  in before this version, sign in again with `/bt sign-in` (or set `BLACKTOPS_WEB_URL` to Blacktops' web address) so the
  plugin knows where to open the page.

#### What changed in 0.8.4

- **`/bt status` says plainly when Blacktops refuses your sign-in.** It used to open with "Signed in: yes" even then. Now it
  says "Signed in: refused" and why: your access to the workspace changed, or the sign-in was revoked, has ended or expired.
  Run `/bt sign-in` to sign in again.

#### What changed in 0.8.3

- **Signing in without a workspace id, safer**: the browser page no longer fills in the code or lists your workspaces.
  Type the code shown in your terminal and the workspace's name (or its id) on the page, then confirm. The plugin prints
  the plain address and the code for this.
- **Your organization can require the workspace id** for agent sign-ins. Then the page says so: deny it there, and run
  `/bt sign-in <workspace id>` (the id is in the workspace's Settings, on the MCP Keys tab).
- Signing in with a workspace id, and confirming a signed-in agent again, work as before.

#### What changed in 0.8.2

- **Sign in without a workspace id**: `/bt login` (or `/bt sign-in`) opens your browser, where you choose the workspace
  from those you can read and confirm the code. `/bt login <workspace id>` still names it from the terminal.
- **A first sign-in works with hooks off** too, since no id has to reach the plugin.
- If your Blacktops server is older and needs the id, the plugin says so and asks for it, as before.
- **When your access to a workspace changes**, the next call is refused and `/bt status` (and the notice at session
  start) says so plainly: your access changed since this sign-in was made; sign in again with `/bt sign-in`. The same
  words show when the change ended the sign-in while your session was idle.
- **When you now have more access** in the workspace than your sign-in uses, `/bt status` says so: `/bt sign-in` gives
  you the new access. Your sign-in is never raised or lowered by itself.

#### What changed in 0.8.1

- **`/bt login` and `/bt logout`** do the same as `/bt sign-in` and `/bt sign-out`.
- **Without hooks**, `/bt status`, `/bt sign-in` (renewal) and `/bt sign-out` still work, and so do `review`, `claims`,
  `run` and `task` (without following live). A first sign-in shows the exact command to type with `!`.

#### What changed in 0.8.0

- **Commands are now `/bt <command>`** (or `/blacktops <command>`): `/bt sign-in <workspace id>`, `/bt status`,
  `/bt back` and the rest. They replace `/blacktops:sign-in`, `/blacktops:status` and the other one-per-command
  entries, which are gone.
- **New: `/bt review`, `/bt claims`, `/bt run` and `/bt task`.** Choose what to review and which reviewers from a
  list; see who holds what; see a card's Setup steps and runs with a progress bar, and follow a run live in Claude's
  task list.
- **`/bt help`** (or just `/bt`) lists the commands, where you stand and the next step, at once and without a network
  call.
- **Task specs.** `blacktops:card-routine` has the agent read a card's task spec (goal, answered questions, approach,
  files likely touched, acceptance criteria, risks, out of scope) and, when it needs to, how the task was prepared.
- **Cards assigned on the board.** A card a person assigned to the agent on the board can be picked whatever its mode.
- **Environment actions.** A new skill, `blacktops:environment-actions`, for deploying, starting, stopping or restarting
  an environment with the actions your approval allows, and only when you ask.
- **Swarm Team ledger.** `blacktops:team-replies` covers reading the team ledger and asking who owns a path.
- This README gained a quick start, an overview of the tools and a troubleshooting table.

#### What changed in 0.7.0 (published together with 0.8.0)

- A card assigned to your agent by you (the person who approved it, or who is signed in to it), by your Swarm Team
  lead, or by someone its approval accepts work from is a request to take and do the card. Blacktops marks it from the
  assignment and the assigner's sign-in, never from a message's words, and checks it again when the agent picks the
  card. The agent then branches, codes, tests, pushes the new branch, opens a pull request and reports on the card
  without asking you first.
- It still asks you first before merging, deploying, running environment actions, answering a gate or approval,
  force-pushing or rewriting an existing branch, deleting anything, touching another repository, changing settings
  or handing work to another agent.
- When it starts such a card, Blacktops posts "Started on <name>'s assignment, as a request." in the assignment's
  thread, so everyone can see it.
- The go-ahead covers only the card as the agent picked it, and the spec it links as it was then. If someone edits or
  reassigns the card, or the spec changes, after that, the agent stops and asks you before it goes on.
- You can assign a card to an approved outside agent from the board (the card's Assignee). Unassigning it, or assigning
  it to someone else, ends the request.
  Only a person signed in to Blacktops can do this; agents, automations and imports cannot.

### Uninstall

1. `/bt sign-out` in a session ends the sign-in on the server and deletes it from this machine.
2. `claude plugin uninstall blacktops@blacktops` (add `--scope project` if you installed it that way).
3. `claude plugin marketplace remove blacktops`.
4. Delete the data folder `~/.claude/plugins/data/blacktops-blacktops/`; uninstalling does not.

## License

Apache-2.0. See [LICENSE](LICENSE).

## Support and security

Questions and problems: support@blacktops.ai, or open an issue here.

Security vulnerabilities: never in a public issue. Report them as [SECURITY.md](SECURITY.md) says.
