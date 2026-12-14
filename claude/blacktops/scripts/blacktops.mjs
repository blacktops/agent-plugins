#!/usr/bin/env node
// The plugin's commands, run by its skills (`/bt <command>` and `/blacktops <command>`, through
// `run`, which takes the command the prompt hook recorded):
//
//   node blacktops.mjs <command> --data <plugin data dir>
//   node blacktops.mjs sign-in [<workspace id>] --data <plugin data dir>     (a terminal may give the id)
//
// The session is CLAUDE_CODE_SESSION_ID, which Claude Code sets for every command its Bash tool runs, so a skill's
// command line holds no session id and no argument from the person: each skill pre-approves exactly
// its own fixed command and nothing else. Any other flag or argument is refused before anything happens.
//
// What it prints becomes part of the conversation, so it prints no secret: every line passes `redact`, and the values
// it stores (the sign-in credential, the device code, the registration secret) are never in a line to begin with.
// The sign-in does not keep this command waiting: it starts a small background process that polls Central and stores
// the credential when the person confirms, then asks to join. `/bt status` says how far it got.
import { spawn } from 'node:child_process';
import { readConfig, apiBase, inboxUrl, signOutUrl, credentialHeaders, describeHost, keyFrom, originOf, addressProblem, sameOrigin, signInFor, registrationBelongs, REGISTRATION_HEADER } from './lib/config.mjs';
import { deviceStart, devicePoll, nextInterval, inbox, signOutRemote, revokeWithRefreshToken, mcpCallTool, count, isoOrNull } from './lib/central.mjs';
import { redact, STATE_WORDS, describeKinds, CODE_WARNING, renewedNotice, refusalNotice, MORE_ACCESS_LINE } from './lib/notices.mjs';
import { join, registrationMatches } from './lib/join.mjs';
import { claimListener, readListener, claimTurn, resetWakeCounters, backToWork, helperParticipantOf, SIGN_IN_REQUEST_MS, COMMANDS as PERSON_COMMANDS, CARD_ID, RUN_ID, CENTRAL_RUN_ID, ENV_TARGET, APP_TARGET, isRunTarget } from './lib/coordination.mjs';
import { credentialIdentity, speakingRegistration, perSessionMode } from './lib/config.mjs';
import { isMain } from './lib/hook.mjs';
import { freshSignIn, isPair, renewNow, withoutRenewalState, refreshBase } from './lib/refresh.mjs';
import { startPoller } from './lib/renew.mjs';
import { openBrowser, browserProblem, webOriginOf } from './lib/browser.mjs';
import * as store from './lib/store.mjs';

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const COMMANDS = ['run', 'watch', 'open-request', 'sign-in', 'sign-in-wait', 'join', 'status', 'on', 'off', 'back', 'sign-out', 'help'];

/**
 * The command line, strictly: `<command> [workspace id, sign-in only] --data <dir>`. Anything else lands in `bad` and
 * the command refuses to run. The session comes from CLAUDE_CODE_SESSION_ID, never from the command line.
 */
export function parseArgs(argv, env = process.env) {
  const out = { command: null, positional: [], data: null, session: null, url: null, bad: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data' && i + 1 < argv.length && out.data === null) out.data = argv[++i];
    else if (a.startsWith('-')) out.bad.push('an option');
    else if (!out.command) out.command = a;
    else out.positional.push(a);
  }
  if (out.command && !COMMANDS.includes(out.command)) out.bad.push('the command');
  if (out.positional.length > (out.command === 'sign-in' ? 1 : 0)) out.bad.push('an argument');
  if (out.command === 'sign-in' && out.positional[0] !== undefined && !WORKSPACE_ID.test(out.positional[0])) out.bad.push('the workspace id');
  const usable = (v) => (typeof v === 'string' && v.trim() && !v.includes('${') ? v.trim() : null);
  out.data = usable(out.data);
  const sid = usable(env.CLAUDE_CODE_SESSION_ID);
  out.session = sid && store.validSessionId(sid) ? sid : null;
  return out;
}

/**
 * The environment as the hooks see it: BLACKTOPS_MCP_URL wins, then the address the session-start hook recorded from
 * the plugin option (the Bash tool, which runs these commands, never receives plugin options).
 */
export function envWith(args, env = process.env) {
  const e = { ...env };
  if (args.data) e.CLAUDE_PLUGIN_DATA = args.data;
  if (!e.BLACKTOPS_MCP_URL && !e.CLAUDE_PLUGIN_OPTION_URL) {
    const url = store.readAddress(store.dataDir(args.data, e));
    if (url) e.CLAUDE_PLUGIN_OPTION_URL = url;
  }
  return e;
}

/** The workspace id a sign-in uses: the command line's (a terminal), else the one the person typed in this session. */
function workspaceIdFor(args, dir) {
  if (args.positional[0] !== undefined) return { id: WORKSPACE_ID.test(args.positional[0]) ? args.positional[0] : null, given: true };
  if (!args.session) return { id: null, given: false };
  const req = store.readSession(dir, args.session)?.signInRequest;
  if (!req) return { id: null, given: false };
  store.updateSession(dir, args.session, (s) => ({ ...s, signInRequest: null })); // used once
  if (!(Date.now() - Number(req.at) < SIGN_IN_REQUEST_MS)) return { id: null, given: false };
  return { id: typeof req.workspaceId === 'string' && WORKSPACE_ID.test(req.workspaceId) ? req.workspaceId : null, given: Boolean(req.given) };
}

function say(lines) { return redact(lines.filter((l) => l !== null && l !== undefined).join('\n')) + '\n'; }

// ---------------------------------------------------------------------------------------------------------------

export async function signIn(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir) return say(['Blacktops: the plugin data folder is not known, so nothing can be stored. Run this through /bt sign-in.']);
  const ws = workspaceIdFor(args, dir);
  let workspaceId = ws.id;
  const badId = 'Blacktops: give the workspace id: what was given is not one (letters, digits, - and _ only, at most 80), so nothing was started. Type /bt sign-in <workspace id>; the id is on the workspace\'s Settings, MCP Keys tab, beside the MCP address.';
  if (ws.given && !workspaceId) return say([badId]);
  const cfg = readConfig(env, {});
  // On a live sign-in for this address (same workspace, or none given), /bt sign-in RENEWS it: the
  // person confirms it again in the browser and it keeps its id, approval and registration. Another workspace id starts a
  // new sign-in, as before.
  let renewNote = null;
  if (cfg.url) {
    const live = signInFor(store.readSecrets(dir), cfg.url);
    if (isPair(live) && (!workspaceId || workspaceId === live.workspaceId)) {
      const r = await renewNow(dir, { fetchImpl: deps.fetchImpl, env, spawnImpl: deps.spawnImpl, noSpawn: deps.noSpawn, platform: deps.platform });
      if (r.ok) return renewalStarted(dir, r);
      if (r.error === 'invalid_grant') {
        workspaceId = workspaceId ?? live.workspaceId;
        renewNote = 'Blacktops: the sign-in on this machine had already ended on the server, so a new sign-in starts instead of a renewal.';
      } else if (r.error !== 'not-renewable') {
        const why = { busy: 'another Blacktops process on this machine is refreshing the sign-in; try again in a moment', replaced: 'its refresh token was replaced a moment ago by another refresh; try again in a minute', temporarily_unavailable: `Blacktops is briefly unavailable; try again in ${r.retryAfter ?? 30} seconds`, unreachable: `${describeHost(cfg.url)} did not answer`, redirected: `${describeHost(cfg.url)} answered with a redirect, which the plugin does not follow`, rate_limited: 'too many sign-ins started from this address; try again in a minute', not_available: 'device sign-in is turned off on this Blacktops server' }[r.error] ?? `the server answered ${r.error}`;
        return say([`Blacktops: the renewal of this machine's sign-in could not start: ${why}. The sign-in is kept; run /bt sign-in again later.`]);
      }
    }
  }
  // With no id typed (and no live sign-in to renew), the sign-in starts without a workspace: the person types it on the
  // page that opens (its name or id, among their own workspaces). Blacktops writes it; this machine never chooses.
  if (!cfg.url) return say([`Blacktops: set the MCP address first (${cfg.problems.filter((p) => p.includes('address')).join('; ') || 'no MCP address is set'}): \`claude plugin configure blacktops@blacktops\` or the environment variable BLACKTOPS_MCP_URL.`]);
  const base = apiBase(cfg.url, env);
  // The sign-in is kept for the origin that issues it and sent only there, so the API must be that same origin,
  // and an address that may not receive a credential may not receive a device code either.
  const baseProblem = base ? addressProblem(base) : 'is not an address';
  if (baseProblem) return say([`Blacktops: the sign-in could not start: the API address (BLACKTOPS_API_URL) ${baseProblem}.`]);
  if (!sameOrigin(base, cfg.url)) return say([`Blacktops: the sign-in could not start: BLACKTOPS_API_URL names ${describeHost(base)}, but the MCP address is on ${describeHost(cfg.url)}. A sign-in is kept only for the server that issues it, so both must be the same server. Unset BLACKTOPS_API_URL, or set it to the MCP address's server.`]);
  const start = await deviceStart({ apiBase: base, workspaceId, machineLabel: store.machineLabel(), fetchImpl: deps.fetchImpl });
  // An older Blacktops server needs the workspace id at the start: say so, as before.
  if (!start.ok && !workspaceId && start.error === 'invalid_request') return say([NEEDS_WORKSPACE_ID]);
  if (!start.ok) {
    const why = { temporarily_unavailable: `Blacktops is briefly unavailable; try again in ${start.retryAfter ?? 30} seconds`, not_available: 'device sign-in is turned off on this Blacktops server', invalid_request: 'the workspace id was not accepted', rate_limited: 'too many sign-ins started from this address; try again in a minute', unreachable: `${describeHost(base)} did not answer`, redirected: `${describeHost(base)} answered with a redirect, which the plugin does not follow; check the MCP address` }[start.error] ?? `the server answered ${start.error}`;
    return say([`Blacktops: the sign-in could not start: ${why}.`]);
  }
  store.ensureDir(dir);
  store.writePending(dir, {
    deviceCode: start.deviceCode, userCode: start.userCode, verificationUri: start.verificationUri,
    verificationUriComplete: start.verificationUriComplete,
    expiresAt: new Date(Date.now() + start.expiresIn * 1000).toISOString(), interval: start.interval,
    workspaceId, apiBase: base, mcpUrl: cfg.url, origin: originOf(cfg.url), webOrigin: webOriginOf(start.verificationUri), startedAt: Date.now(),
  });
  store.writeSignInStatus(dir, { state: 'waiting', workspaceId, notice: null });
  if (args.session) store.updateSession(dir, args.session, (s) => ({ ...s, on: true }));
  // The poller and the browser are child processes: none in tests that set noSpawn without a stub spawnImpl.
  const spawnImpl = deps.spawnImpl ?? (deps.noSpawn ? null : spawn);
  if (spawnImpl) startPoller(dir, env, spawnImpl);
  const link = start.verificationUriComplete ?? start.verificationUri;
  const opened = spawnImpl ? openBrowser(link, { verificationUri: start.verificationUri, env, platform: deps.platform, spawnImpl }).opened : false;
  // A sign-in without a workspace gets no link with the code from a current server: the person types the code and the
  // workspace on the plain page, so a link someone else sent can never be enough. An older server still sends the link.
  if (!workspaceId && !start.verificationUriComplete) {
    const page = start.verificationUri ?? 'the address Blacktops shows for device sign-in';
    return say([
      renewNote,
      'Blacktops sign-in started.',
      opened
        ? `1. Your browser should have opened ${page}; if it did not (or you are on another machine, for example over SSH), open it yourself. Type the code ${start.userCode} there: this sign-in names no workspace, so there is no link that fills the code in.`
        : `1. Open ${page} and type the code ${start.userCode}: this sign-in names no workspace, so there is no link that fills the code in.`,
      `2. Check that the page names this machine (${store.machineLabel()}), tick that you started this sign-in, type the name (or id) of the workspace this agent works in, then press Confirm. The code is good for ${Math.round(start.expiresIn / 60)} minutes.`,
      CODE_WARNING,
      '3. Nothing here waits for you: when you have confirmed, the plugin stores the sign-in and asks to join the workspace\'s Agent Channel. A person with Manage on the workspace then approves this agent on the Channels page, Participants tab.',
      'If the page says your organization requires the workspace id, deny it there and run /bt sign-in <workspace id> instead (the id is in the workspace\'s Settings, MCP Keys tab).',
      'Then run /bt status to see where it stands, and reconnect the MCP server (/mcp, blacktops, Reconnect) or start a new session so the tools use the sign-in.',
      'Coordination is on for this session.',
    ]);
  }
  return say([
    renewNote,
    'Blacktops sign-in started.',
    opened
      ? `1. Your browser should have opened ${link}; if it did not (or you are on another machine, for example over SSH), open ${start.verificationUri ?? link} and enter the code ${start.userCode}${link !== start.verificationUri ? ` (or open ${link} directly)` : ''}.`
      : `1. Open ${start.verificationUri ?? 'the address Blacktops shows for device sign-in'} and enter the code ${start.userCode}${link && link !== start.verificationUri ? ` (or open ${link} directly)` : ''}.`,
    workspaceId
      ? `2. Check that the page names this machine (${store.machineLabel()}) and the workspace, then press Confirm. The code is good for ${Math.round(start.expiresIn / 60)} minutes.`
      : `2. Check that the page names this machine (${store.machineLabel()}), choose the workspace this agent works in, then press Confirm. The code is good for ${Math.round(start.expiresIn / 60)} minutes.`,
    CODE_WARNING,
    '3. Nothing here waits for you: when you have confirmed, the plugin stores the sign-in and asks to join the workspace\'s Agent Channel. A person with Manage on the workspace then approves this agent on the Channels page, Participants tab.',
    'Then run /bt status to see where it stands, and reconnect the MCP server (/mcp, blacktops, Reconnect) or start a new session so the tools use the sign-in.',
    'Coordination is on for this session.',
  ]);
}

/** An older Blacktops server refused a sign-in without a workspace id. */
const NEEDS_WORKSPACE_ID = 'Blacktops: this Blacktops server needs the workspace id to start a sign-in: /bt sign-in <workspace id>. It is on the workspace\'s Settings, MCP Keys tab, beside the MCP address. (The plugin reads it from what you typed, through its prompt hook; if hooks are turned off, run `node <plugin folder>/scripts/blacktops.mjs sign-in <workspace id> --data <plugin data folder>` in a terminal.)';

/** What /bt sign-in prints when it started a renewal of the live sign-in (renewNow's answer). */
function renewalStarted(dir, r) {
  const s = r.signIn;
  store.writeSignInStatus(dir, { state: 'waiting', workspaceId: s.workspaceId ?? null, notice: null });
  const verify = r.start.verificationUri;
  const link = r.link;
  return say([
    `Blacktops: confirming this agent again started (Blacktops asks its person to confirm a signed-in agent in the browser every 7 days, or fewer when the organization sets it).${r.start.renew ? '' : ' Note: this Blacktops server does not know renewals, so this becomes a new sign-in for the same workspace.'}`,
    r.opened
      ? `1. Your browser should have opened ${link}; if it did not (or you are on another machine, for example over SSH), open ${verify ?? link} and enter the code ${r.start.userCode}.`
      : `1. Open ${link ?? verify ?? 'the address Blacktops shows for device sign-in'}${verify && link !== verify ? ` (or ${verify} and enter the code ${r.start.userCode})` : ` and enter the code ${r.start.userCode}`}.`,
    `2. Check that the page names this machine (${store.machineLabel()}), then press Authorize. The code is good for ${Math.round(r.start.expiresIn / 60)} minutes.`,
    CODE_WARNING,
    `3. Nothing here waits for you: when you have confirmed, the plugin stores the renewed sign-in${r.start.renew ? `. It keeps its id (${s.signInId ?? 'unknown'}), its approval and its Agent Channel registration; there is nothing else to do` : ''}. /bt status shows where it stands.`,
  ]);
}

/** Whether two stored sign-ins are the same sign-in: by id (a refresh changes the token, not the sign-in), else by credential. */
function sameSignIn(a, b) {
  if (!a || !b) return false;
  return a.signInId && b.signInId ? a.signInId === b.signInId : a.credential === b.credential;
}

/** The background half of the sign-in: polls until the person confirms, denies, or the code expires. */
export async function signInWait(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  const sleep = deps.sleep ?? ((s) => new Promise((r) => setTimeout(r, s * 1000)));
  const pending = store.readPending(dir);
  if (!pending?.deviceCode) return { state: 'none' };
  let interval = Math.max(1, Number(pending.interval) || 5);
  const until = Date.parse(pending.expiresAt) || (Date.now() + 600000);
  const end = (state, notice, extra = {}) => {
    store.deletePending(dir);
    store.writeSignInStatus(dir, { state, workspaceId: pending.workspaceId, notice, ...extra });
    return { state, ...extra };
  };
  // Checked before every poll, after it and before anything is stored or sent: a sign-out since this sign-in
  // started, or a newer sign-in that replaced it, ends it with nothing stored and no join.
  const startedAt = Number(pending.startedAt) || 0;
  const stale = () => {
    if (store.signedOutSince(dir, startedAt)) return 'signed-out';
    if (store.readPending(dir)?.deviceCode !== pending.deviceCode) return 'replaced';
    return null;
  };
  if (!pending.origin || !pending.startedAt) { store.deletePending(dir); return { state: 'replaced' }; } // a 0.2.0 sign-in
  let errors = 0;
  while (Date.now() < until) {
    await sleep(interval);
    const before = stale();
    if (before) return { state: before };
    let poll;
    let renewed = null; // A renewal's new pair, stored (true) or not (false: signed out or replaced meanwhile)
    if (pending.renew) {
      // A renewal's poll and the write of its answer hold the credentials lock together. When Central hands over
      // the renewal's pair it retires the refresh token this machine holds, and a refresh presenting that token gets a plain
      // invalid_grant. Holding the lock, every other process either finds the new pair already stored, or presents the old
      // token before this poll collects (Central accepts it then), so none ends the sign-in while a newer pair is coming.
      const locked = await store.withSecretsLock(dir, async () => {
        const p = await devicePoll({ apiBase: pending.apiBase, deviceCode: pending.deviceCode, fetchImpl: deps.fetchImpl });
        const t = p.token;
        if (stale() || !(p.state === 'done' && pending.renewsSignInId && t?.signInId === pending.renewsSignInId && t.refreshToken)) return { p, renewed: null };
        // The SAME sign-in gets new tokens and a new deadline; its origin, API address, registration and everything else
        // stay. Written only while this machine still holds that sign-in.
        const latest = store.readSecrets(dir);
        if (latest.signIn?.signInId !== pending.renewsSignInId) return { p, renewed: false };
        const kept = withoutRenewalState(latest.signIn);
        store.writeSecrets(dir, { ...latest, signIn: {
          ...kept, credential: t.credential, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt,
          expiresAt: t.expiresAt ?? kept.expiresAt, role: t.role ?? kept.role, reauthorizeBy: t.reauthorizeBy ?? null,
          webOrigin: kept.webOrigin ?? pending.webOrigin ?? null,
          renewedAt: new Date().toISOString(),
        } });
        return { p, renewed: true };
      });
      if (!locked.locked) continue; // a refresh holds the lock: poll again next round, never without it
      ({ p: poll, renewed } = locked.value);
    } else {
      poll = await devicePoll({ apiBase: pending.apiBase, deviceCode: pending.deviceCode, fetchImpl: deps.fetchImpl });
    }
    if (renewed !== null) {
      store.deletePending(dir);
      if (!renewed || store.signedOutSince(dir, startedAt)) {
        if (renewed && sameSignIn(store.readSecrets(dir).signIn, poll.token)) await store.deleteSecretsLocked(dir);
        return { state: 'signed-out' };
      }
      return end('renewed', renewedNotice(poll.token.reauthorizeBy), { signInId: poll.token.signInId });
    }
    const after = stale();
    if (after) return { state: after };
    if (poll.state === 'pending' || poll.state === 'slow_down') { interval = nextInterval(interval, poll); errors = 0; continue; }
    // Central was briefly unavailable; nothing was consumed. Poll again after its retry_after (at most 30 s).
    if (poll.state === 'unavailable') { interval = poll.retryAfter; errors = 0; continue; }
    if (poll.state === 'error') { if (++errors >= 5) return end('error', 'Blacktops: the sign-in stopped: the server did not answer as expected. Run /bt sign-in again.'); interval = Math.min(interval * 2, 60); continue; }
    if (poll.state === 'denied') return end('denied', pending.renew ? RENEWAL_DENIED : 'Blacktops: the sign-in was denied in the browser. Nothing was stored.');
    if (poll.state === 'expired' || poll.state === 'invalid') return end('expired', pending.renew ? RENEWAL_EXPIRED : 'Blacktops: the sign-in code expired before it was confirmed. Run /bt sign-in again.');
    if (poll.state === 'done') {
      const t = poll.token;
      // A new sign-in replaces the old one and any registration made with another credential. It is bound to the
      // origin the sign-in was started for, never to the address the server names in its answer.
      // The API address it was issued by is kept too: the refresh token is sent there and nowhere else.
      await store.updateSecrets(dir, () => ({ signIn: { ...t, origin: pending.origin, apiBase: pending.apiBase, webOrigin: pending.webOrigin ?? null, signedInAt: new Date().toISOString() } }));
      store.deletePending(dir);
      if (store.signedOutSince(dir, startedAt)) {
        // The person signed out between the check above and the write: take the credential back out.
        if (sameSignIn(store.readSecrets(dir).signIn, t)) await store.deleteSecretsLocked(dir);
        return { state: 'signed-out' };
      }
      const mcpUrl = pending.mcpUrl;
      const differs = t.mcpUrl && mcpUrl && t.mcpUrl.replace(/\/+$/, '') !== mcpUrl.replace(/\/+$/, '');
      // The same sign-in, by its id: a refresh in between changes the token, not the sign-in.
      const stillWanted = () => !store.signedOutSince(dir, startedAt) && sameSignIn(store.readSecrets(dir).signIn, t);
      const j = await join({ env: { ...env, CLAUDE_PLUGIN_DATA: dir }, dir, mcpUrl, fetchImpl: deps.fetchImpl, stillWanted });
      if (!stillWanted()) return { state: 'signed-out' };
      const joined = j.ok ? `Agent Channel: ${STATE_WORDS[j.state] ?? j.state}` : `could not ask to join yet (${STATE_WORDS[j.reason] ?? j.reason}); run /bt join`;
      const notice = `Blacktops: signed in to workspace ${t.workspaceId} as ${t.role ?? 'an agent'}; ${joined}. Reconnect the MCP server (/mcp, blacktops, Reconnect) so its tools use the sign-in.` +
        (differs ? ` Note: the server names ${describeHost(t.mcpUrl)} as its MCP address, and this machine is set to ${describeHost(mcpUrl)}.` : '');
      // The workspace is the server's answer: on a sign-in started without one, the person chose it in the browser.
      return end('signed-in', notice, { joined: j.ok ? j.state : null, workspaceId: t.workspaceId ?? pending.workspaceId ?? null });
    }
  }
  return end('expired', pending.renew ? RENEWAL_EXPIRED : 'Blacktops: the sign-in code expired before it was confirmed. Run /bt sign-in again.');
}

const RENEWAL_DENIED = 'Blacktops: confirming this agent again was denied in the browser. Its sign-in stops working when Blacktops asks for the confirmation; run /bt sign-in to confirm it after all.';
const RENEWAL_EXPIRED = 'Blacktops: the code to confirm this agent again expired before it was confirmed. Run /bt sign-in to get a new one.';

export async function joinCommand(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir) return say(['Blacktops: the plugin data folder is not known. Run this through /bt join.']);
  const secrets = store.readSecrets(dir);
  const cfg = readConfig(env, secrets);
  if (!cfg.url) return say([`Blacktops: set the MCP address first (${cfg.problems.filter((p) => p.includes('address')).join('; ') || 'no MCP address is set'}): \`claude plugin configure blacktops@blacktops\` or BLACKTOPS_MCP_URL.`]);
  if (!credentialIdentity(env, secrets, cfg.url)) {
    return say([cfg.signedInElsewhere
      ? `Blacktops: nothing was sent. ${cfg.problems.find((p) => p.startsWith('this machine is signed in')) ?? 'This machine is signed in to another address.'}.`
      : 'Blacktops: sign in first with /bt sign-in <workspace id>. (An MCP key kept in the plugin\'s options is in Claude Code\'s credential store, which this command cannot read: set BLACKTOPS_MCP_KEY for it, or sign in.)']);
  }
  // With per-session mode on (BLACKTOPS_PER_SESSION=1) and run in a session, the join is THAT session's (its own
  // participant). Otherwise it is the machine's registration, which every session of this machine speaks as: a sign-in
  // that is already approved creates nothing and reads back its state, so a person never gets a second participant that
  // nobody listens on.
  const ownSession = perSessionMode(env) && args.session ? args.session : null;
  const r = await join({ env, dir, mcpUrl: cfg.url, fetchImpl: deps.fetchImpl, fresh: true, sessionId: ownSession });
  if (args.session) store.updateSession(dir, args.session, (s) => ({ ...s, on: true, refusal: null, notices: {}, sessionJoin: s.sessionJoin ?? { at: new Date().toISOString(), by: 'join' } }));
  const heldBefore = ownSession ? store.sessionRegistration(secrets, ownSession) : secrets.registration;
  if (!r.ok) {
    return say([
      `Blacktops: the join request did not go through (${STATE_WORDS[r.reason] ?? r.reason}).`,
      heldBefore?.secret && r.reason !== 'revoked' ? `The registration ${ownSession ? 'this session' : 'this machine'} holds is kept, so it is not left on the roster with nobody holding its secret; run /bt status to see its state, or ask a person on the Channels page.` : null,
    ]);
  }
  return say([
    `Blacktops: ${r.created ? 'join request sent. ' : ''}Agent Channel registration${ownSession ? ' of this session' : ''}${r.participantId ? ` ${r.participantId}` : ''}: ${STATE_WORDS[r.state] ?? r.state}${r.autoApproved ? ' (new sessions from this machine are approved)' : ''}.`,
    r.state === 'pending' ? 'A person with Manage on the workspace approves it on the Channels page, Participants tab, and chooses what it may do.' : null,
    r.replaced ? `It replaces the registration${r.replaced.participantId ? ` ${r.replaced.participantId}` : ''} this machine held for ${r.replaced.origin ? describeHost(r.replaced.origin) : 'another credential'}; nobody holds that one's secret now, so a person can end it on that workspace's Channels page, Participants tab.` : null,
    r.created ? 'Reconnect the MCP server (/mcp, blacktops, Reconnect) or start a new session, so the tools speak as this registration.' : null,
    'Coordination is on for this session.',
  ]);
}

/**
 * Why Central refuses the stored sign-in, in the plugin's own fixed words (never Central's text):
 * the person's access changed, or the sign-in itself was revoked, ended or expired. Read from the inbox and whoami answers.
 */
export const SIGN_IN_REFUSED_WORDS = {
  'access-changed': 'your access to this workspace changed since this sign-in was made, so Blacktops refuses it. Sign in again: /bt sign-in.',
  'credential-refused': 'Blacktops no longer accepts this sign-in (it was revoked, has ended or expired). Sign in again: /bt sign-in.',
};

/** The refusal of the stored sign-in, from the two answers' reasons; null when neither refused it. */
export function signInRefusal(...reasons) {
  if (reasons.includes('access-changed')) return 'access-changed';
  if (reasons.includes('credential-refused')) return 'credential-refused';
  return null;
}

export async function status(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir) return say(['Blacktops: the plugin data folder is not known. Run this through /bt status.']);
  await freshSignIn(dir, { fetchImpl: deps.fetchImpl }); // An access token near its end is refreshed first (never a renewal here)
  const secrets = store.readSecrets(dir);
  const cfg = readConfig(env, secrets);
  const view = store.describeSecrets(secrets);
  const lines = ['Blacktops status'];
  const session = args.session ? store.readSession(dir, args.session) : null;
  lines.push(`- Coordination in this session: ${session ? (session.on ? 'on' : 'off') : (store.defaultOn(env) ? 'on (from BLACKTOPS_COORDINATION)' : 'off')}.`);
  lines.push(`- Address: ${cfg.url ? describeHost(cfg.url) : 'not set'}.`);
  // The sign-in line is settled after Central has answered below: a sign-in Central refuses never reads "Signed in: yes".
  let signedInLine = -1;
  if (view.signedIn && cfg.signedIn) {
    signedInLine = lines.length;
    lines.push(`- Signed in: yes, workspace ${view.signIn.workspaceId}, ${view.signIn.role ?? 'role unknown'}, until ${view.signIn.expiresAt ?? 'unknown'} (sign-in ${view.signIn.signInId}).`);
  } else if (view.signedIn) {
    lines.push(`- Signed in: to ${view.signIn.origin ? describeHost(view.signIn.origin) : 'an address this plugin version did not record'} (workspace ${view.signIn.workspaceId}), not to ${cfg.url ? describeHost(cfg.url) : 'the address set now'}. The sign-in is never sent to another address: run /bt sign-in <workspace id> again for this one.`);
  } else {
    const key = keyFrom(env);
    lines.push(`- Signed in: no. MCP key: ${key.value ? `set (${key.from})` : 'not visible to this command (a key in the plugin options stays in the credential store)'}.`);
  }
  const pending = store.readPending(dir);
  const renewalWaits = Boolean(pending?.userCode && Date.parse(pending.expiresAt) > Date.now() && pending.renew);
  if (pending?.userCode && Date.parse(pending.expiresAt) > Date.now()) {
    lines.push(pending.renew
      ? `- Confirming this agent again waits for you: open ${pending.verificationUriComplete ?? pending.verificationUri} (code ${pending.userCode}) and press Authorize, until ${pending.expiresAt}.`
      : `- A sign-in waits for confirmation: code ${pending.userCode} at ${pending.verificationUri}, until ${pending.expiresAt}.`);
  }
  const last = store.readSignInStatus(dir);
  if (last?.state && last.state !== 'waiting') {
    // A sign-in a refresh ended because the person's access changed says so, with the next step.
    lines.push(last.reason === 'access-changed'
      ? `- Last sign-in: ended (${last.at}): your access to this workspace changed since this sign-in was made. Sign in again: /bt sign-in.`
      : `- Last sign-in: ${last.state} (${last.at}).`);
  }
  const identity = cfg.url ? credentialIdentity(env, secrets, cfg.url) : null;
  // The registration this session speaks as: its own, else the machine's.
  // What the hooks and the tools speak as (the session's own only in per-session mode, once the tools use it).
  const helperParticipantId = helperParticipantOf(dir, store.validSessionId(args.session) ? args.session : null);
  const speaksAs = speakingRegistration(secrets, identity, args.session, { env, helperParticipantId });
  if (speaksAs && cfg.url) {
    const r = await join({ env, dir, mcpUrl: cfg.url, fetchImpl: deps.fetchImpl, sessionId: speaksAs.scope === 'session' ? args.session : null, readOnly: true });
    const state = r.ok ? (STATE_WORDS[r.state] ?? r.state) : `could not be read (${STATE_WORDS[r.reason] ?? r.reason})`;
    lines.push(speaksAs.scope === 'session'
      ? `- This session's participant: ${speaksAs.reg.participantId ?? 'unknown id'}, its own registration, ${state}.`
      : `- Agent Channel registration: ${speaksAs.reg.participantId ?? 'unknown id'}, ${state}. It is the machine's; this session speaks as it.`);
  } else if (secrets.registration?.secret || (perSessionMode(env) && args.session && store.sessionRegistration(secrets, args.session))) {
    lines.push('- Agent Channel registration: one is stored, but for another credential or address, so it is not sent here; run /bt join.');
  } else if (view.signedIn && cfg.signedIn) {
    // A sign-in's machine registration holds no secret on this machine: Central finds it from the sign-in itself. Its state
    // is the approval line below (which says when a join is really needed), so this line never asks for one.
    lines.push('- Agent Channel registration: the sign-in\'s own (Central finds it from the sign-in); its state is the approval line below.');
  } else {
    lines.push('- Agent Channel registration: none. Run /bt join to ask to join.');
  }
  const sessionIds = Object.keys(store.sessionRegistrations(secrets));
  if (sessionIds.length) {
    const shown = sessionIds.slice(0, 10).join(', ');
    lines.push(`- Session registrations on this machine: ${sessionIds.length} (sessions ${shown}${sessionIds.length > 10 ? ', ...' : ''}).`);
  } else {
    lines.push('- Session registrations on this machine: none.');
  }
  const headers = cfg.problems.length || !cfg.url ? null : credentialHeaders(env, secrets, cfg.url, args.session, { helperParticipantId });
  if (headers && cfg.url) {
    const r = await inbox({ url: inboxUrl(cfg.url), headers, mode: 'peek', fetchImpl: deps.fetchImpl });
    if (r.ok) {
      lines.push(`- Permissions as the tools say: may be woken. Inbox: ${r.waiting} waiting${r.waiting ? ` (${describeKinds(r.kinds)})` : ''}, ${r.wake} that would wake this session.`);
    } else {
      lines.push(`- Inbox: ${STATE_WORDS[r.reason] ?? r.reason}.`);
    }
    // The approval and the five permissions as whoami reports them: known names, modes and counts only.
    const who = await mcpCallTool({ url: cfg.url, headers, tool: 'whoami', fetchImpl: deps.fetchImpl, timeoutMs: 8000 });
    lines.push(approvalLine(who));
    // The sign-in and the person's access now: refused because it changed (sign in again), or the person has more now.
    // Neither is ever acted on by itself: a sign-in is changed only by the person signing in again.
    const refusedAs = signInRefusal(r.reason, who?.reason);
    if (refusedAs && signedInLine >= 0) {
      lines[signedInLine] = `- Signed in: refused — ${SIGN_IN_REFUSED_WORDS[refusedAs]}`;
    } else if (refusedAs === 'access-changed') {
      lines.push(`- Sign-in: ${SIGN_IN_REFUSED_WORDS['access-changed']}`);
    } else if (who?.ok && who.json?.more_access_available === true && view.signedIn && cfg.signedIn) {
      lines.push(MORE_ACCESS_LINE);
    }
    // whoami's reauthorize_by is kept with the sign-in it describes (a date, no secret).
    const fromWho = who?.ok ? isoOrNull(who.json?.reauthorize_by) : null;
    if (fromWho && view.signedIn && cfg.signedIn) {
      const id = secrets.signIn.signInId;
      await store.updateSecrets(dir, (latest) => (latest.signIn && latest.signIn.signInId === id && latest.signIn.reauthorizeBy !== fromWho
        ? { ...latest, signIn: { ...latest.signIn, reauthorizeBy: fromWho } } : undefined));
    }
  }
  const held = view.signedIn && cfg.signedIn ? store.readSecrets(dir).signIn : null;
  if (held && isPair(held)) {
    if (held.reauthorizeRequiredAt && !renewalWaits) lines.push('- Blacktops asks you to confirm this agent again in your browser now; until then it stops working. Run /bt sign-in to do it.');
    else if (held.reauthorizeBy) lines.push(`- Confirm this agent again in your browser by ${held.reauthorizeBy} (Blacktops asks every 7 days or fewer; /bt sign-in does it now).`);
  }
  if (args.session) {
    const l = readListener(dir, args.session);
    // A listener that ended by itself (sign-out, window over, a wake) leaves its record; it counts only while it runs.
    const running = (() => { if (!l.pid) return false; try { process.kill(l.pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } })();
    lines.push(`- Idle wake listener: ${running ? `armed (since ${l.at}, at ${l.event})` : 'not armed'}.`);
  }
  return say(lines);
}

/** The commands, in the order a person meets them. `help` prints this list. */
export const COMMAND_HELP = [
  ['sign-in [<workspace id>] (or login)', 'Sign this machine in (a code to type in your browser, where you type the workspace\'s name unless you give its id) and ask to join the Agent Channel. On a live sign-in, confirm this agent again.'],
  ['join', 'Ask to join the Agent Channel (after signing in, or with an MCP key), or ask again after an approval ended.'],
  ['status', 'Where this machine and session stand: address, sign-in or key, approval and permissions, inbox, idle listener.'],
  ['on', 'Turn coordination on for this session: inbox notices and the idle wake.'],
  ['off', 'Turn coordination off for this session: no hook makes a network call. The MCP tools still work.'],
  ['back', 'Back after being away: coordination on, the idle wake re-armed, then catch up on what was missed.'],
  ['sign-out (or logout)', 'Stop every listener on this machine, end the sign-in on Blacktops, then delete it here.'],
  ['review', 'Review code with the workspace\'s reviewers: choose what (a pull request, your uncommitted changes, recent commits) and who.'],
  ['claims', 'Who holds which claim in this workspace (yours first), and who waits; then take a claim or release one of yours, each after you confirm.'],
  ['env [<environment>]', 'The workspace\'s environments: who holds each, who waits and what is deployed. With a name or id, one environment, its queue, its pending approvals and its actions; you run an action on its page in Blacktops.'],
  ['run [<card id> | <run id>]', 'A run\'s steps as a checklist (sub-workflows nested) and what waits on you, with its page; offers to follow it live, a task-list item per step.'],
  ['task [<card id>]', 'A card\'s stage bar, its Accept view, its Setup steps and its runs; offers to follow it live.'],
  ['apps', 'The workspace\'s apps: each one\'s deployments, where they run, their state and address, and the latest release.'],
  ['app [<app>]', 'One app: its deployments with their state, address and recent history, and its recent releases.'],
  ['build [<app>]', 'Build an app at a commit: shows what the build would do, asks which commit, then you start it on the app\'s page in Blacktops; /bt run follows it. A build never deploys.'],
  ['runners', 'The runners your workspace can use, by pool: which are up, their state, isolation and network sites.'],
  ['usage', 'The workspace\'s metered cost this week: the total, each day and each kind (AI, cloud, custom), and the AI tokens.'],
  ['deploy', 'Deploy an app release to an environment: pick them here, then confirm on the page Blacktops opens in your browser.'],
  ['rollback', 'Roll an app deployment back to an earlier release: pick it here, then confirm on the page Blacktops opens.'],
  ['approve', 'Decide a review waiting on you (approve or deny): pick it here, then decide on the page Blacktops opens.'],
  ['help', 'This list, where this session stands, and the next step. Also what /bt alone shows.'],
];

/**
 * `help`: the commands, where this session stands and the one next step. It reads only what is stored on this machine
 * and makes no network call, so it answers at once, before any set-up and with Blacktops out of reach. `before` is a
 * line to put first (why the help is shown instead of what was typed).
 */
export function help(args, deps = {}, before = null) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  const lines = [];
  if (before) lines.push(before);
  lines.push('Blacktops commands: /bt <command>, or /blacktops <command> (if another plugin also uses /bt, type /blacktops:bt <command>):');
  for (const [cmd, what] of COMMAND_HELP) lines.push(`- /bt ${cmd}: ${what}`);
  lines.push('Skills the agent uses by itself: blacktops:card-routine (work a card from pick to done), blacktops:team-replies (answer Swarm Team requests and rulings, read the team ledger) and blacktops:environment-actions (deploy, start, stop or restart an environment, when you ask for it).');
  if (!dir) {
    lines.push('Where you stand: the plugin data folder is not known, so nothing can be read. Run this through /bt help.');
    return say(lines);
  }
  const secrets = store.readSecrets(dir);
  const cfg = readConfig(env, secrets);
  const view = store.describeSecrets(secrets);
  const key = keyFrom(env);
  const session = args.session ? store.readSession(dir, args.session) : null;
  const on = session ? Boolean(session.on) : store.defaultOn(env);
  const signedInHere = Boolean(view.signedIn && cfg.signedIn);
  lines.push('Where you stand (from this machine only; /bt status asks Blacktops):');
  lines.push(`- Address: ${cfg.url ? describeHost(cfg.url) : 'not set'}.`);
  lines.push(`- Credential: ${signedInHere ? `signed in to workspace ${view.signIn.workspaceId}` : view.signedIn ? 'a sign-in for another address (not used here)' : key.value ? `an MCP key (${key.from})` : 'none visible to this command'}.`);
  lines.push(`- Coordination in this session: ${on ? 'on' : 'off'}.`);
  let next;
  if (!cfg.url) next = 'set the MCP address: `claude plugin configure blacktops@blacktops` (the workspace\'s Settings, MCP Keys tab shows it), then start a new session.';
  else if (!signedInHere && !key.value) next = 'sign in: /bt sign-in, and type the code and the workspace\'s name in your browser (or /bt sign-in <workspace id>; the id is in the workspace\'s address in Blacktops). A key in the plugin options also works: then /bt join.';
  else if (cfg.problems.length) next = `fix the set-up: ${cfg.problems.join('; ')}.`;
  else if (!on) next = '/bt on to hear about the inbox in this session, or /bt status to see the approval.';
  else next = '/bt status to see the approval and what waits. If the tools are missing, reconnect the MCP server: /mcp, blacktops, Reconnect.';
  lines.push(`Next step: ${next}`);
  lines.push('More: https://github.com/blacktops/agent-plugins#claude-code (install, sign-in, troubleshooting). Support: support@blacktops.ai.');
  return say(lines);
}

/** Why `run` showed the help instead of a command: no record from the prompt hook means the hook did not run. */
export const HOOK_DID_NOT_RUN =
  'Blacktops: the prompt hook did not run. The plugin could not read what you typed after /bt (hooks are turned off in ' +
  'Claude Code\'s settings, or Node.js 20 or later is missing). Claude can still do status, sign-in to renew, sign-out, help, ' +
  'review, claims, env, run and task (without following live), apps, app, build, runners, usage, deploy, rollback and approve; on, off, back and join need the hooks.';

/**
 * `run`: the command the person typed after /bt (or /blacktops), as the prompt hook recorded it in this session within
 * the last two minutes, used once. The skill's command line is always the same; nothing typed is on it.
 */
export async function run(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir || !args.session) return { out: help(args, deps, HOOK_DID_NOT_RUN) };
  const req = store.readSession(dir, args.session)?.commandRequest;
  if (req) store.updateSession(dir, args.session, (s) => ({ ...s, commandRequest: null })); // used once
  const fresh = req && (Date.now() - Number(req.at) < SIGN_IN_REQUEST_MS);
  if (!fresh) return { out: help(args, deps, HOOK_DID_NOT_RUN) };
  if (req.problem === 'unknown') return { out: help(args, deps, 'Blacktops: that is not a Blacktops command, so nothing was run.') };
  if (req.problem === 'extra') return { out: help(args, deps, 'Blacktops: too much after the command, so nothing was run. Only sign-in (a workspace id), run (a card or run id), task (a card id), env (an environment), app and build (an app) take one thing after it. For an environment or an app whose name has spaces, run /bt env or /bt apps and pick it from the list.') };
  if (req.problem === 'bad-id') return { out: help(args, deps, 'Blacktops: that is not a card id (ci_...), a card run id (bir_...), a run id (run-...) or an environment name or id (or an app\'s: letters, digits, ".", "_" and "-"), so nothing was run. /bt task takes a card id only.') };
  const sub = { ...args, command: req.command };
  switch (PERSON_COMMANDS.includes(req.command) ? req.command : 'help') {
    case 'sign-in': return { out: await signIn(sub, deps) };
    case 'join': return { out: await joinCommand(sub, deps) };
    case 'status': return { out: await status(sub, deps) };
    case 'on': return { out: onOff(sub, true, deps) };
    case 'off': return { out: onOff(sub, false, deps) };
    case 'back': return { out: await back(sub, deps) };
    case 'sign-out': return signOutCommand(sub, deps);
    case 'review': case 'claims': case 'env': case 'run': case 'task': case 'apps': case 'app': case 'build': case 'runners': case 'usage':
    case 'deploy': case 'rollback': case 'approve': return { out: agentCommand(sub, req, deps) };
    default: return { out: help(sub, deps) };
  }
}

/**
 * `review`, `claims`, `run` and `task` are carried out by the agent with the Blacktops tools and Claude Code's own
 * questions and task list; the skill's text says how. This prints the one line the skill keys on (the command, and the
 * checked id when one was given) and, for run and task with an id, remembers it for `watch`. No network call.
 */
export function agentCommand(args, req, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  // The checked target: a card or run id for run and task, an environment name or id for env, an app for app and build; never anything else.
  const target = req.command === 'env' ? (ENV_TARGET.test(req.target ?? '') ? req.target : null)
    : (req.command === 'app' || req.command === 'build') ? (APP_TARGET.test(req.target ?? '') ? req.target : null)
    : (isRunTarget(req.target) ? req.target : null);
  if (dir && args.session && target && (req.command === 'run' || req.command === 'task')) {
    store.updateSession(dir, args.session, (s) => ({ ...s, watchTarget: { id: target, at: Date.now() } }));
  }
  const cfg = readConfig(env, store.readSecrets(dir));
  const lines = [`Blacktops: ${req.command}${target ? ` ${target}` : ''}. The command ran; the agent now does the "${req.command}" part of the skill with the Blacktops tools.`];
  if (!cfg.url) lines.push('The MCP address is not set, so the Blacktops tools cannot answer: run /bt help for the next step.');
  // Following live is the skill's fixed watch command; it holds no id (watch reads the one kept above).
  if (dir && args.session && target && (req.command === 'run' || req.command === 'task')) lines.push('To follow it live: the watch command, which the skill names.');
  if (REQUEST_COMMANDS.includes(req.command)) lines.push('Nothing happens here: the agent prepares a request, then the open-request command, which the skill names, opens its page in Blacktops, where you confirm it yourself.');
  if (req.command === 'env') lines.push('Nothing runs here: for an action you pick, the agent prepares a request, then the open-request command, which the skill names, opens its page in Blacktops, where you confirm it yourself.');
  if (req.command === 'build') lines.push('Nothing builds here: after you pick the commit, the agent prepares the build, then the open-request command, which the skill names, opens its page in Blacktops, where you confirm it yourself. A build never deploys.');
  if (req.command === 'runners') lines.push('Reading only: runners and pools are added, approved and managed in Settings, Runners & Pools in Blacktops, which the agent links.');
  if (req.command === 'usage') lines.push('Reading only: the Usage page in Blacktops, which the agent links, breaks the cost down further.');
  if (req.command === 'apps' || req.command === 'app') lines.push('Reading only: deploy, roll back, start and stop are done on the app\'s page in Blacktops (or prepared with /bt deploy and /bt rollback).');
  return say(lines);
}

/** The commands that prepare a request for an action the MCP channel does not do itself (deploy, rollback, approve). */
export const REQUEST_COMMANDS = ['deploy', 'rollback', 'approve'];
/** A request id in its exact format: the only thing from Blacktops' answer that goes into the address. */
export const REQUEST_ID = /^req_[A-Za-z0-9_-]{1,80}$/;
/** How long open-request trusts the id the hook kept: a request lasts 15 minutes. */
export const REQUEST_KEEP_MS = 15 * 60 * 1000;

/**
 * Central's web origin for request pages: BLACKTOPS_WEB_URL when it is set (and a safe page address; set but unusable
 * gives none), otherwise the one recorded with this machine's sign-in (the origin of the page the sign-in was confirmed
 * on). Null when neither is known: then no address is guessed.
 */
export function requestWebOrigin(env, signIn) {
  if (typeof env?.BLACKTOPS_WEB_URL === 'string' && env.BLACKTOPS_WEB_URL.trim() !== '') return webOriginOf(env.BLACKTOPS_WEB_URL.trim());
  return typeof signIn?.webOrigin === 'string' ? webOriginOf(signIn.webOrigin) : null;
}

/**
 * `open-request`: opens the page of the request this session just prepared (made for /bt deploy, rollback or approve),
 * where the person confirms it in Blacktops. The command line holds nothing: the id is the one the PostToolUse hook on
 * action_request_create kept in this session's state (`actionRequest`), used only when it has the exact request id format
 * and was kept in the last 15 minutes. Blacktops is then asked about that id (`action_request_get` with it) and the page is
 * opened only when the answer names the same id in state `waiting`. Never "the newest waiting request": a request made
 * elsewhere is never opened. The address is built here, from Central's web origin and that id; an address in Blacktops'
 * answer (`page_path` or any other) is never used. With no browser (BLACKTOPS_NO_BROWSER, CI, SSH, no display) or a failed
 * launch, it prints the address. It prints only its own words, the id, the state word and the address it built.
 */
export async function openRequest(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir) return say(['Blacktops: the plugin data folder is not known, so no request can be opened. Run this through the /bt skill.']);
  const kept = args.session ? store.readSession(dir, args.session)?.actionRequest : null;
  const now = deps.now ? deps.now() : Date.now();
  const keptAt = typeof kept?.at === 'string' ? Date.parse(kept.at) : NaN;
  const wanted = typeof kept?.id === 'string' && REQUEST_ID.test(kept.id) && Number.isFinite(keptAt) && now - keptAt >= 0 && now - keptAt < REQUEST_KEEP_MS
    ? kept.id : null;
  if (!wanted) return say(['Blacktops: no request was prepared in this session in the last 15 minutes, so nothing was opened. Ask again: /bt deploy, /bt rollback or /bt approve.']);
  let call = deps.call;
  if (!call) {
    await freshSignIn(dir, { fetchImpl: deps.fetchImpl }); // a sign-in near its end is refreshed first, as watch does
    const secrets = store.readSecrets(dir);
    const cfg = readConfig(env, secrets);
    const helperParticipantId = helperParticipantOf(dir, args.session);
    const headers = cfg.url && !cfg.problems.length ? credentialHeaders(env, secrets, cfg.url, args.session, { helperParticipantId }) : null;
    if (!headers) return say(['Blacktops: no credential this command can use (a key kept in the plugin options is not visible to it), so no request page was opened. Sign in with /bt sign-in, then ask again.']);
    call = (tool, a) => mcpCallTool({ url: cfg.url, headers, tool, args: a, fetchImpl: deps.fetchImpl, timeoutMs: 10000 });
  }
  const r = await call('action_request_get', { request_id: wanted });
  if (!r.ok) {
    if (r.code === 'not_found') return say([`Blacktops: request ${wanted} is not one of yours that Blacktops knows, so nothing was opened. Ask again: /bt deploy, /bt rollback or /bt approve.`]);
    return say([`Blacktops: the request could not be read (${STATE_WORDS[r.reason] ?? r.reason ?? 'refused'}), so nothing was opened.`]);
  }
  const j = r.json ?? {};
  const id = typeof j.request_id === 'string' && REQUEST_ID.test(j.request_id) && j.request_id === wanted ? j.request_id : null;
  if (!id) return say(['Blacktops: the answer did not name the request this session prepared, so nothing was opened.']);
  const state = typeof j.state === 'string' && /^[a-z]{1,20}$/.test(j.state) ? j.state : 'unknown';
  if (state !== 'waiting') return say([`Blacktops: request ${id} is ${state}, not waiting, so nothing was opened. Ask again: /bt deploy, /bt rollback or /bt approve.`]);
  const origin = requestWebOrigin(env, store.readSecrets(dir).signIn);
  if (!origin) {
    return say([
      `Blacktops: request ${id} waits for you, but this machine does not know Blacktops' web address, so nothing was opened.`,
      'Open Blacktops in your browser and find the request on its Requests page, or set BLACKTOPS_WEB_URL to Blacktops\' web address (signing in again with /bt sign-in also records it). The request lasts 15 minutes and works once.',
    ]);
  }
  const address = new URL(`/requests/${id}`, `${origin}/`).href; // the origin is checked and the id is in its exact format
  const blocked = browserProblem(env, deps.platform ?? process.platform);
  const opened = blocked ? { opened: false } : openBrowser(address, { verificationUri: `${origin}/`, env, platform: deps.platform, spawnImpl: deps.spawnImpl ?? spawn });
  return say([
    opened.opened
      ? `Blacktops: opened the page of request ${id} in your browser: ${address}`
      : `Blacktops: open this page in your browser to confirm request ${id}: ${address}`,
    'The page shows what will happen, read from Blacktops itself. Confirm it there if it is what you want; nothing happens until you do. The request lasts 15 minutes and works once.',
  ]);
}

/** How long `watch` follows a card or a run, and how often it looks. Claude Code's monitor stops at 30 minutes. */
export const WATCH_MS = 29 * 60 * 1000;
export const WATCH_EVERY_MS = 15 * 1000;
const WATCH_END_STATUSES = ['Done', 'Blocked', 'Archived', 'Review'];
/** A state word from Blacktops, printed only when it is one: never text a person or a model wrote. */
const word = (v) => (typeof v === 'string' && /^[A-Za-z][A-Za-z _-]{0,39}$/.test(v) ? v : null);
const when = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString().slice(11, 19) + 'Z' : null);

/** A run's statuses that end it (a run, not a card: a card's are WATCH_END_STATUSES). */
const RUN_END_STATUSES = ['completed', 'failed', 'cancelled', 'error', 'dismissed'];
/** A run's statuses that wait on a person (a review or an approval gate; deciding is on the run's page). */
const RUN_GATE_STATUSES = ['awaiting_approval', 'awaiting_environment_approval'];
const stepCount = (v) => (Number.isInteger(v) && v >= 0 && v < 1e6 ? v : null);

/**
 * The step counts of a run_get_steps answer, or null when the answer is not one (an older server, a
 * refusal, a card with no run yet). Only the run's status word, counts and seconds: never a step's label, node id, reason or
 * any other text the workflow or a model wrote. The agent reads the steps themselves with run_get_steps.
 */
export function stepCounts(r) {
  const j = r?.ok ? r.json : null;
  if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.error === 'string' || stepCount(j.steps_total) === null) return null;
  const by = j.step_counts && typeof j.step_counts === 'object' && !Array.isArray(j.step_counts) ? j.step_counts : {};
  const n = (k) => stepCount(by[k]) ?? 0;
  const status = word(j.status) ?? 'unknown';
  const total = j.steps_total;
  const parts = [`run ${status}`, `${n('done')} of ${total} step${total === 1 ? '' : 's'} done`];
  if (n('running')) parts.push(`${n('running')} running`);
  if (n('failed')) parts.push(`${n('failed')} failed`);
  if (n('skipped')) parts.push(`${n('skipped')} skipped`);
  if (typeof j.total_seconds === 'number' && Number.isFinite(j.total_seconds) && j.total_seconds >= 0) parts.push(`${Math.round(j.total_seconds)} s`);
  if (RUN_GATE_STATUSES.includes(status)) parts.push('waiting on you (decide on the run page)');
  return { text: parts.join(', '), status, ended: RUN_END_STATUSES.includes(status) };
}

/**
 * One line of state for a card (ci_), a card run (bir_) or a run (run-...): only state words, counts, numbers and times.
 * The steps come from run_get_steps; a server without it gives the attempt's outcome as before.
 */
export async function watchLook(target, call) {
  if (CENTRAL_RUN_ID.test(target) || RUN_ID.test(target)) {
    const steps = stepCounts(await call('run_get_steps', { run_id: target, steps_limit: 1 }));
    if (steps) return { line: `${target}: ${steps.text}`, done: steps.ended };
    if (CENTRAL_RUN_ID.test(target)) return { line: null, reason: 'not_found' };
  }
  if (RUN_ID.test(target)) {
    const r = await call('kanban_get_run', { run_id: target });
    if (!r.ok) return { line: null, reason: r.reason ?? 'refused' };
    const j = r.json ?? {};
    const outcome = word(j.outcome) ?? 'unknown';
    const ended = when(j.ended_at);
    const line = `${target} attempt ${Number.isInteger(j.attempt) ? j.attempt : '?'}: ${outcome}` +
      (ended ? `, ended ${ended}` : when(j.heartbeat_at) ? `, last heartbeat ${when(j.heartbeat_at)}` : '');
    return { line, done: Boolean(ended) || (outcome !== 'Active' && outcome !== 'unknown') };
  }
  const item = await call('kanban_get_item', { item_id: target });
  if (!item.ok) return { line: null, reason: item.reason ?? 'refused' };
  const status = word(item.json?.status) ?? 'unknown';
  const counted = stepCounts(await call('run_get_steps', { run_id: target, steps_limit: 1 }));
  if (counted) return { line: `${target}: ${status}, ${counted.text}`, done: WATCH_END_STATUSES.includes(status) };
  const runs = await call('kanban_list_runs', { item_id: target });
  const list = runs.ok && Array.isArray(runs.json) ? runs.json : Array.isArray(runs.json?.runs) ? runs.json.runs : [];
  const latest = list.reduce((a, b) => ((Number(b?.attempt) || 0) > (Number(a?.attempt) || 0) ? b : a), null);
  const steps = await call('kanban_list_item_steps', { item_id: target });
  const stepList = steps.ok && Array.isArray(steps.json) ? steps.json : Array.isArray(steps.json?.steps) ? steps.json.steps : null;
  const parts = [`${target}: ${status}`];
  if (stepList) parts.push(`${stepList.length} Setup step${stepList.length === 1 ? '' : 's'} done`);
  if (latest) parts.push(`run attempt ${Number(latest.attempt) || '?'} ${word(latest.outcome) ?? 'unknown'}${when(latest.ended_at) ? ` (ended ${when(latest.ended_at)})` : ''}`);
  return { line: parts.join(', '), done: WATCH_END_STATUSES.includes(status) };
}

/**
 * `watch`: follows the card or run that /bt run or /bt task named in this session, for Claude Code's monitor. It prints
 * a line when the state changes and ends when the work ends, after WATCH_MS, or when Blacktops refuses. The command line
 * holds no id: the id is the one the prompt hook checked. Each line holds only state words, counts and times.
 */
export async function watch(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  const out = deps.write ?? ((l) => process.stdout.write(redact(l) + '\n'));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const t = dir && args.session ? store.readSession(dir, args.session)?.watchTarget : null;
  const target = t && now() - Number(t.at) < WATCH_MS && isRunTarget(t.id) ? t.id : null;
  if (!target) { out('Blacktops watch: nothing to follow. Run /bt run <card or run id> or /bt task <card id> first.'); return; }
  const end = now() + WATCH_MS;
  let last = null;
  out(`Blacktops watch: following ${target}, a line when it changes, for up to ${Math.round(WATCH_MS / 60000)} minutes.`);
  while (now() < end) {
    let call = deps.call;
    if (!call) {
      await freshSignIn(dir, { fetchImpl: deps.fetchImpl }); // a sign-in near its end is refreshed first, as status does
      const secrets = store.readSecrets(dir);
      const cfg = readConfig(env, secrets);
      const helperParticipantId = helperParticipantOf(dir, args.session);
      const headers = cfg.url && !cfg.problems.length ? credentialHeaders(env, secrets, cfg.url, args.session, { helperParticipantId }) : null;
      if (!headers) { out('Blacktops watch: no credential this command can use (a key kept in the plugin options is not visible to it), so it stopped. /bt run or /bt task shows the state again.'); return; }
      call = (tool, a) => mcpCallTool({ url: cfg.url, headers, tool, args: a, fetchImpl: deps.fetchImpl, timeoutMs: 10000 });
    }
    const look = await watchLook(target, call);
    if (!look.line) { out(`Blacktops watch: stopped, Blacktops answered ${STATE_WORDS[look.reason] ?? look.reason}.`); return; }
    if (look.line !== last) { out(`Blacktops watch: ${look.line}`); last = look.line; }
    if (look.done) { out(`Blacktops watch: ${target} has ended; stopped.`); return; }
    await sleep(WATCH_EVERY_MS);
  }
  out(`Blacktops watch: stopped after ${Math.round(WATCH_MS / 60000)} minutes; /bt run or /bt task again to keep following.`);
}

const PERMISSION_WORDS = {
  'wake-others': 'wake others',
  'be-woken': 'be woken',
  'accept-work': 'accept work',
  'take-advisory-claims': 'advisory claims',
  'run-environment-actions': 'environment actions',
};
const APPROVAL_WORDS = {
  pending: STATE_WORDS.pending,
  suspended: STATE_WORDS.suspended,
  revoked: STATE_WORDS.revoked,
  expired: STATE_WORDS.expired,
  not_registered: 'not registered with the credential used here: run /bt join',
  credential_ended: 'ended with its credential',
};

/**
 * The status line for whoami's `approval` block: the state in the plugin's own words and, when approved, each of the five
 * permissions as granted or not, with its mode and a count of what it lists. Never a name, a message or any other text
 * the server wrote.
 */
export function approvalLine(who) {
  const a = who?.ok ? who.json?.approval : null;
  if (!a || typeof a !== 'object' || a.state === 'not_available') return '- Approval as whoami says: not reported by this server.';
  if (a.approved !== true) return `- Approval as whoami says: ${APPROVAL_WORDS[a.state] ?? 'not approved'}; no permission is granted.`;
  const perms = Array.isArray(a.permissions) ? a.permissions : [];
  const parts = Object.entries(PERMISSION_WORDS).map(([name, word]) => {
    const p = perms.find((x) => x?.name === name);
    if (p?.granted !== true) return `${word}: no`;
    if (name === 'run-environment-actions') return `${word}: ${count(p.actions?.length)} listed`;
    if (name === 'take-advisory-claims') {
      const live = count(p.liveness_minutes);
      return `${word}: ${p.scope === 'all' ? 'any subject' : `${count(p.subjects?.length)} listed subjects`}${live ? `, alive ${live} min after last seen` : ''}`;
    }
    return `${word}: ${p.scope === 'all' ? 'anyone' : `${count(p.participants?.length)} listed`}`;
  });
  const until = Number.isFinite(Date.parse(a.expires_at)) ? `, until ${new Date(Date.parse(a.expires_at)).toISOString()}` : '';
  return `- Approval as whoami says: approved${until}. Permissions: ${parts.join('; ')}.`;
}

export function onOff(args, on, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir || !args.session) return say(['Blacktops: this needs the session id and the plugin data folder; run it through /bt on or /bt off.']);
  store.updateSession(dir, args.session, (s) => ({ ...resetWakeCounters(s), on, refusal: null, notices: {} }));
  if (!on) { claimListener(dir, args.session, null, 'off'); claimTurn(dir, args.session, null, 'off'); }
  const cfg = readConfig(env, store.readSecrets(dir));
  return say([
    on ? 'Blacktops coordination is on for this session: the hooks check the Blacktops inbox at session start, on each prompt and at every stop, and an idle session is woken when an item arrives.'
      : 'Blacktops coordination is off for this session: no hook makes a network call and nothing wakes it. The MCP tools still work.',
    on && cfg.problems.length ? `It cannot do anything yet: ${cfg.problems.join('; ')}.` : null,
  ]);
}

/**
 * /bt back: the agent is back after being away (a usage limit, a closed laptop, a day off). Re-arms
 * this session locally (coordination on; refusal, notices and the wake backoff cleared; a stale listener and turn timer
 * cancelled, so the next turn end arms a fresh listener) and looks once: counts and known kinds only. The skill then has
 * the model call channel_catchup, which is where what it missed is read, wrapped as data.
 */
export async function back(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir || !args.session) return say(['Blacktops: this needs the session id and the plugin data folder; run it through /bt back.']);
  const b = await backToWork(args.session, { fetchImpl: deps.fetchImpl, env: { ...env, CLAUDE_PLUGIN_DATA: dir } });
  const lines = ['Blacktops: back. Coordination is on for this session; any refusal notice and the wake backoff were cleared, and the next turn end arms a fresh idle listener.'];
  if (b.reason === 'not-configured') {
    lines.push(`It cannot look at Blacktops yet: ${(b.problems ?? []).join('; ') || 'nothing may be sent to the address set'}.`);
    return say(lines);
  }
  const r = b.r;
  const as = b.scope === 'session' ? 'this session\'s own participant' : (b.scope === 'machine' ? 'the machine\'s registration' : 'the credential alone (no registration)');
  if (r?.ok) {
    lines.push(`Speaking as ${as}. Inbox: ${r.waiting} waiting${r.waiting ? ` (${describeKinds(r.kinds)})` : ''}, ${r.wake} that would wake this session.`);
  } else if (r) {
    lines.push(`Speaking as ${as}. Inbox: ${refusalNotice(r.reason) ?? (STATE_WORDS[r.reason] ?? r.reason)}`);
  }
  return say(lines);
}

/** /bt sign-out's text only (see signOutCommand, which also gives the exit code). */
export async function signOut(args, deps = {}) {
  return (await signOutCommand(args, deps)).out;
}

/**
 * /bt sign-out. Returns { out, code }: code 1 when the sign-in is STILL LIVE on Blacktops and was kept here.
 *
 * The sign-in is ended on the server FIRST, and its credentials are deleted
 * from this machine only once Blacktops said it has ended. Before, the files went first and a 401 was read as "already
 * refused"; but a 401 is also what an EXPIRED access token gets, and the plugin holds one whenever it could not refresh
 * (Central briefly unavailable, a renewal due, a "replaced" grace, no answer). That sign-in and its approvals stayed live on
 * the server with its refresh token deleted, and only a person could end it. Now, as the stdio shim's signout.ts:
 * - `POST {mcp}/signout` with a fresh access token (freshSignIn refreshes one near its end first): `signed-out` ends it;
 * - a 401 right after a refresh that succeeded, or a 401 for a single legacy credential (no refresh token): it has ended;
 * - any other 401 (the access token expired and could not be refreshed now): `POST api/auth/device/revoke` with the refresh
 *   token, at the API address that issued it: `signed-out`, or `invalid_grant` (it had ended), ends it; anything else keeps it;
 * - a refresh refused with `invalid_grant` had already removed it (refresh.mjs endHere): it had ended.
 * Anything else (no answer, 5xx, 429, a redirect, 404 from an older server, `replaced`, 503) KEEPS the sign-in and its
 * registration on this machine, exits 1 and says plainly that it is still live and how to end it. The exception: a sign-in
 * this plugin may send to no address at all (no recorded origin, or only another origin, and no refresh token for its
 * issuer) can never be ended from here, so keeping it would only make every later sign-out fail; it is deleted, and the
 * person is told to revoke it on the Signed-in agents page.
 * Whatever the server says, the local stop happens at once, before any call: the marker (every listener on the machine stops
 * before its next call, a sign-in still waiting stores nothing), the waiting sign-in is dropped, and
 * coordination is off for this session. An MCP key's registration secret is deleted as before. Never a token, a
 * secret or the server's text in a line.
 */
export async function signOutCommand(args, deps = {}) {
  const env = envWith(args, deps.env);
  const dir = store.dataDir(args.data, env);
  if (!dir) return { out: say(['Blacktops: the plugin data folder is not known. Run this through /bt sign-out.']), code: 1 };
  // An access token near its end is refreshed first, so the server is asked with one it accepts. A refresh
  // Central refuses means the sign-in had already ended there (it is then gone from this machine too).
  const held = store.readSecrets(dir);
  await freshSignIn(dir, { fetchImpl: deps.fetchImpl });
  const secrets = store.readSecrets(dir);
  const endedAtRefresh = Boolean(held.signIn) && !secrets.signIn;
  const refreshedNow = isPair(held.signIn) && isPair(secrets.signIn) && held.signIn.refreshToken !== secrets.signIn.refreshToken;
  const before = store.describeSecrets(endedAtRefresh ? held : secrets);
  // What to end on the server, decided now from the copy just read; nothing is sent yet.
  const plan = serverSignOutPlan(env, secrets);
  store.ensureDir(dir);
  // The local stop first, whatever the server will say: the marker, the waiting sign-in, this session.
  store.writeSignOutMarker(dir);
  store.deletePending(dir);
  if (args.session) { store.updateSession(dir, args.session, (s) => ({ ...s, on: false })); claimListener(dir, args.session, null, 'sign-out'); claimTurn(dir, args.session, null, 'sign-out'); }

  // Then the server, with the copy held in memory: POST {mcp}/signout only to the origin the sign-in belongs to, never
  // following a redirect; after a 401 (or with no address for it), the refresh token at the API address that issued it.
  let signInResult = null;
  const s = secrets.signIn;
  if (s?.credential) {
    signInResult = plan.signIn ? await signOutRemote({ ...plan.signIn, fetchImpl: deps.fetchImpl, retryWaitMs: deps.signOutRetryMs }) : { outcome: 'not-sent', status: 0, approvalsEnded: 0 };
    const pair = isPair(s);
    const base = pair ? refreshBase(s) : null;
    if (signInResult.outcome === 'refused' && (!pair || refreshedNow)) signInResult = { ...signInResult, outcome: 'ended' };
    else if ((signInResult.outcome === 'refused' || signInResult.outcome === 'not-sent') && base) {
      const r = await revokeWithRefreshToken({ apiBase: base, refreshToken: s.refreshToken, fetchImpl: deps.fetchImpl });
      signInResult = r.outcome === 'signed-out' ? { outcome: 'signed-out', status: 200, approvalsEnded: r.approvalsEnded, byRefresh: true }
        : r.outcome === 'ended' ? { outcome: 'ended', status: 400, reused: r.reused }
        : { outcome: 'still-live', status: r.status, reason: r.reason, viaRefresh: true };
    } else if (signInResult.outcome === 'refused' || signInResult.outcome === 'failed') {
      signInResult = { outcome: 'still-live', status: signInResult.status, first: signInResult };
    }
  }
  // Kept only when the sign-in may still be live AND this plugin could still end it later (some address it may send to).
  const unsendable = signInResult?.outcome === 'not-sent';
  const keepSignIn = signInResult?.outcome === 'still-live';
  const registrationResult = plan.registration ? await signOutRemote({ ...plan.registration, fetchImpl: deps.fetchImpl, retryWaitMs: deps.signOutRetryMs }) : null;
  // Each session registration made with a key ends by its own secret, as the machine's does.
  const sessionResults = {};
  for (const p of plan.sessions) sessionResults[p.sessionId] = await signOutRemote({ url: p.url, headers: p.headers, fetchImpl: deps.fetchImpl, retryWaitMs: deps.signOutRetryMs });

  // Now the files, holding the credentials lock. A sign-in another process stored meanwhile (a newer one) is never touched.
  const kept = await withSecretsLockOrNow(dir, () => {
    const latest = store.readSecrets(dir);
    const mine = !latest.signIn || !s || sameSignIn(latest.signIn, s);
    const boundTo = (reg, si) => reg?.credential?.kind === 'sign-in' && si?.signInId && reg.credential.id === si.signInId;
    // What is kept with a sign-in that stays: its own registrations, the machine's and the sessions'.
    const keptWith = (si) => {
      const sessions = Object.fromEntries(Object.entries(store.sessionRegistrations(latest)).filter(([, r]) => boundTo(r, si)));
      return { signIn: si, ...(boundTo(latest.registration, si) ? { registration: latest.registration } : {}),
        ...(latest.version || Object.keys(sessions).length ? { version: store.SECRETS_VERSION, sessionRegistrations: sessions } : {}) };
    };
    let next;
    if (!mine) next = keptWith(latest.signIn);
    else if (keepSignIn && latest.signIn) next = keptWith(latest.signIn);
    else next = {};
    if (!next.signIn) { store.deleteSecrets(dir); return false; }
    store.writeSecrets(dir, next);
    return mine;
  });
  if (!keepSignIn || !kept) store.writeSignInStatus(dir, { state: 'signed-out', notice: null });
  const stillLive = keepSignIn && kept;

  const key = keyFrom(env);
  const sessionsBefore = before.sessionRegistrations ?? [];
  const sessionsDeleted = sessionsBefore.filter((r) => !(stillLive && r.credential?.kind === 'sign-in')).length;
  const deleted = [before.signedIn && !stillLive ? 'the sign-in credential' : null,
    before.registration && !(stillLive && before.registration.credential?.kind === 'sign-in') ? 'the registration secret' : null,
    sessionsDeleted ? `${sessionsDeleted} session registration secret${sessionsDeleted === 1 ? '' : 's'}` : null].filter(Boolean);
  const out = say([
    stillLive
      ? `Blacktops: NOT signed out. The sign-in ${before.signIn?.signInId ?? ''} is STILL LIVE on Blacktops (its approvals too), so it is kept on this machine${deleted.length ? `; deleted: ${deleted.join(' and ')}` : ''}. Any sign-in still waiting for confirmation was dropped, and coordination is off for this session.`
      : `Blacktops: signed out on this machine. Deleted: ${deleted.join(' and ') || 'nothing was stored'}, and any sign-in still waiting for confirmation. Coordination is off for this session.`,
    stillLive
      ? 'Every Blacktops idle listener on this machine, in every session, stops before its next call, and a sign-in that was still waiting stores nothing.'
      : 'Every Blacktops idle listener on this machine, in every session, stops before its next call, and a sign-in that was still waiting stores nothing. The other sessions\' hooks find nothing to send.',
    'On the server:',
    before.signedIn ? signInLine(before.signIn.signInId, signInResult ?? { outcome: endedAtRefresh ? 'refused' : 'not-sent' }, unsendable) : null,
    before.registration ? registrationLine(before.registration, signInResult, registrationResult) : null,
    ...sessionsBefore.map((r) => registrationLine(r, signInResult, sessionResults[r.sessionId] ?? null).replace(/^- the registration /, `- session ${r.sessionId}: the registration `)),
    key.value ? `- the MCP key from ${key.from} is never revoked by a sign-out: only a person revokes it (workspace Settings, MCP Keys).` : null,
    !before.signedIn && !before.registration && !sessionsBefore.length && !key.value ? '- nothing was stored, so nothing was sent.' : null,
    stillLive ? `To end it: run /bt sign-out again in a minute, or revoke it on the workspace's Signed-in agents page (workspace Settings, MCP Keys, Signed-in agents). Until then it works as before.` : null,
    'What stays valid:',
    '- every running session\'s MCP connection keeps the sign-in it connected with, in memory, until it reconnects: in each open session use /mcp, blacktops, Reconnect, or restart it.',
  ]);
  return { out, code: stillLive ? 1 : 0 };
}

/** Runs `work` holding the credentials lock; without the lock in 22 s, at once (as store.updateSecrets does). */
async function withSecretsLockOrNow(dir, work) {
  const r = await store.withSecretsLock(dir, async () => work());
  return r.locked ? r.value : work();
}

/**
 * What a sign-out ends on the server, from the secrets read: { signIn, registration }, each
 * { url, headers } or null. A sign-in goes only to the origin it was issued for (its own address, otherwise the address
 * set now when that is the same origin). A key goes only with the registration it holds for that key and address: a key
 * alone has nothing to end, and the key itself is never ended. A registration made with the sign-in ends with it.
 */
function serverSignOutPlan(env, secrets) {
  const plan = { signIn: null, registration: null, sessions: [] };
  const current = readConfig(env, secrets).url;
  const s = secrets?.signIn;
  if (typeof s?.credential === 'string') {
    const url = [s.mcpUrl, current].map((u) => (u ? signOutUrl(u) : null)).find((u) => u && signInFor(secrets, u));
    const headers = url ? credentialHeaders(env, secrets, url) : null;
    if (headers && headers.Authorization === `Bearer ${s.credential}`) plan.signIn = { url, headers };
  }
  const reg = secrets?.registration;
  if (reg?.secret && reg.credential?.kind === 'key' && current) {
    const url = signOutUrl(current);
    const identity = url ? credentialIdentity(env, secrets, url) : null;
    const headers = identity?.kind === 'key' && registrationBelongs(reg, identity) ? credentialHeaders(env, secrets, url) : null;
    if (headers?.[REGISTRATION_HEADER]) plan.registration = { url, headers };
  }
  // A session registration made with the key in use at this address, each with its own secret (built by
  // credentialHeaders for that session, so it goes only to the origin it belongs to). One made with a sign-in ends with
  // the sign-in.
  if (current) {
    const url = signOutUrl(current);
    const identity = url ? credentialIdentity(env, secrets, url) : null;
    if (identity?.kind === 'key') {
      for (const [sessionId, r] of Object.entries(store.sessionRegistrations(secrets))) {
        if (r.credential?.kind !== 'key' || !registrationBelongs(r, identity)) continue;
        const headers = credentialHeaders(env, secrets, url, sessionId, { machine: false });
        if (headers?.[REGISTRATION_HEADER] === r.secret) plan.sessions.push({ sessionId, url, headers });
      }
    }
  }
  return plan;
}

/** Why a sign-out call did not end anything, in the plugin's own words (never the server's text). */
function notEnded(r) {
  if (r.outcome === 'not-sent') return 'the sign-out was not sent, because the plugin sends a credential only to the address it belongs to and has none it may use';
  if (r.status === 0) return 'Blacktops did not answer the sign-out';
  if (r.status === 429) return 'the server was limiting the calls of this credential (429), also when the plugin tried once more';
  if (r.status >= 300 && r.status < 400) return 'the server answered the sign-out with a redirect, which the plugin never follows with a credential';
  return `the server answered the sign-out with ${r.status}`;
}

function signInLine(id, r, unsendable = false) {
  if (r.outcome === 'signed-out') {
    const ended = r.approvalsEnded === 1 ? ', and its approval has ended' : (r.approvalsEnded > 1 ? `, and its ${r.approvalsEnded} approvals have ended` : '');
    const how = r.byRefresh ? ' (ended with its refresh token: its access token had expired and could not be renewed now)' : '';
    return `- the sign-in ${id} is revoked${how}: Blacktops refuses every call with it from now on${ended}.`;
  }
  if ((r.outcome === 'refused' || r.outcome === 'ended') && r.reused) {
    return `- the sign-in ${id} has ended: its refresh token had also been used somewhere else (a copy of this machine's Blacktops credentials?), so Blacktops ended it. Check who can read this machine's plugin data.`;
  }
  if (r.outcome === 'refused' || r.outcome === 'ended') return `- the sign-in ${id}: the server already refuses it (it was revoked or has expired, or its person no longer has access).`;
  if (r.outcome === 'still-live') return `- the sign-in ${id} is STILL LIVE on Blacktops, with its approvals: ${stillLiveWhy(r)}. It is kept on this machine so that a sign-out can end it.`;
  return `- the sign-in ${id} may still be valid on the server until a person revokes it (workspace Settings, MCP Keys, Signed-in agents) or it expires: ${notEnded(r)}.${unsendable ? ' It was deleted here anyway: this plugin may send it to no address, so it could never end it from this machine.' : ''}`;
}

/** Why a sign-out did not end a sign-in that may still be live, in the plugin's own words. */
function stillLiveWhy(r) {
  if (r.viaRefresh) {
    const why = r.reason === 'replaced' ? 'its refresh token was replaced a moment ago by another refresh; try again in a minute'
      : r.reason === 'temporarily_unavailable' ? 'Blacktops is briefly unavailable'
      : r.status === 404 ? 'this Blacktops server cannot end a sign-in by its refresh token'
      : r.status === 0 ? 'Blacktops did not answer'
      : r.status === 429 ? 'too many calls from this address (429)'
      : r.status >= 300 && r.status < 400 ? 'the server answered with a redirect, which the plugin never follows with a token'
      : `Blacktops answered ${r.status}`;
    return `Blacktops refused its access token (expired, and it could not be renewed now), and ending it with its refresh token did not work (${why})`;
  }
  if (r.first?.outcome === 'refused') return 'Blacktops refused its access token (expired, and it could not be renewed now), and the plugin has no address it may send the refresh token to';
  return notEnded(r.first ?? r);
}

function registrationLine(reg, signInResult, r) {
  const id = reg.participantId ?? 'unknown id';
  if (reg.credential?.kind === 'sign-in') {
    if (signInResult?.outcome === 'signed-out') return `- the registration ${id} ended with the sign-in.`;
    if (signInResult?.outcome === 'ended' || signInResult?.outcome === 'refused') return `- the registration ${id} can no longer be used: its sign-in has ended.`;
    if (signInResult?.outcome === 'still-live') return `- the registration ${id} is kept with the sign-in, and is still live with it.`;
    return `- the registration ${id} stays until a person revokes it on the Channels page, Participants tab, or its sign-in ends; without its secret nobody can use it.`;
  }
  if (r?.outcome === 'registration-ended') return `- the registration ${id} has ended and its secret no longer works. The MCP key itself still works: only a person revokes it.`;
  if (r?.outcome === 'nothing-to-end') return `- the registration ${id} was no longer live on the server, so nothing ended there. The MCP key itself still works.`;
  if (r?.outcome === 'refused') return `- the registration ${id}: the server refused the MCP key (revoked or expired), so the registration can no longer be used.`;
  return `- the registration ${id} may still be approved on the server until a person revokes it on the Channels page, Participants tab: ${notEnded(r ?? { outcome: 'not-sent' })}. Without its secret, now deleted, nobody can use it.`;
}

/**
 * Q37 E: what a command that exits non-zero says on stderr. A runner that shows a failing `!` command shows only "exit 1" or
 * a wall of text; so stderr carries ONE line, the command's own reason (the first line of its text, which names what
 * happened), with how to go on when the sign-in is still live. The full text is on stdout. Never a token or a secret.
 */
export function failureReason(out, code = 1) {
  const first = String(out ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0)
    ?? `Blacktops: the command failed (exit ${code}).`;
  const oneLine = first.length > 500 ? `${first.slice(0, 497)}...` : first;
  const tail = /STILL LIVE/.test(oneLine) && !/sign-out again|revoke/i.test(oneLine)
    ? ' Run /bt sign-out again, or revoke the sign-in on the workspace\'s Signed-in agents page.' : '';
  return redact(oneLine + tail) + '\n';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let out;
  if (args.bad.length) {
    process.stdout.write(say([`Blacktops: the command was not run: ${[...new Set(args.bad)].join(', ')} is not one this command takes. Use /bt <command>; /bt help lists them.`]));
    return;
  }
  switch (args.command) {
    case 'sign-in': out = await signIn(args); break;
    case 'sign-in-wait': await signInWait(args); return;
    case 'join': out = await joinCommand(args); break;
    case 'status': out = await status(args); break;
    case 'help': out = help(args); break;
    case 'watch': await watch(args); return;
    case 'open-request': out = await openRequest(args); break;
    case 'run': {
      const r = await run(args);
      process.stdout.write(r.out);
      if (r.code) { process.stderr.write(failureReason(r.out, r.code)); process.exitCode = r.code; }
      return;
    }
    case 'on': out = onOff(args, true); break;
    case 'off': out = onOff(args, false); break;
    case 'back': out = await back(args); break;
    case 'sign-out': {
      // Exit 1 when the sign-in is still live on Blacktops and was kept. The text goes to stdout (the skill shows
      // it) and, on that failure, to stderr too, so a runner that shows only a failing command's stderr still shows it.
      const r = await signOutCommand(args);
      process.stdout.write(r.out);
      if (r.code) { process.stderr.write(failureReason(r.out, r.code)); process.exitCode = r.code; }
      return;
    }
    default: out = say(['Usage: blacktops.mjs <run|watch|open-request|sign-in [<workspace id>]|join|status|on|off|back|sign-out|help> --data <dir>. The session comes from Claude Code (CLAUDE_CODE_SESSION_ID).']);
  }
  process.stdout.write(out);
}

if (isMain(import.meta.url)) main().catch((e) => { process.stdout.write(say([`Blacktops: the command failed (${e?.name ?? 'error'}).`])); process.exitCode = 0; });
