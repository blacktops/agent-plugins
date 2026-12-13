// The logic of every hook, as functions of (hook input, dependencies), so plain Node tests run them against a fake
// Central with no Claude Code session. The scripts in scripts/ are thin wrappers.
//
// Rules every function keeps:
// - Coordination off for the session: return at once, no network call.
// - At most one peek per hook (one retry only for a network failure), a few seconds of timeout, never a pull or an ack:
//   the model pulls through the tool, so item text arrives with Central's wrapping and never through a hook.
// - Only counts and known kinds come from Central; every sentence is the plugin's own (lib/notices.mjs).
// - A refusal is told to the person once per session and turns the listener off; it never loops.
// Away is normal:
// - Per-session registration is opt-in (BLACKTOPS_PER_SESSION=1). Then the session start joins a
//   session as its own participant once, when the machine already holds one, and a hook speaks as the session's own
//   registration only when the MCP headers helper recorded that the tools speak as that same one (approved, sent by the
//   helper); otherwise hooks and tools both speak as the machine's (lib/config.mjs speakingRegistration).
// - The interactive listener re-arms itself: at the end of a window with nothing new it wakes the session with one line
//   that asks for nothing, so the turn's Stop arms a fresh one. A wake the model did not pull is repeated after 5, 15,
//   30, then every 60 minutes; a new arrival wakes at once.
// - A heartbeat during turns (a peek at most every 4 minutes) keeps the agent seen, so an advisory claim held during
//   work does not lapse. It prints nothing and can never wake anyone.
// - The session start reads channel_catchup's counts and says, in the plugin's words, what waited while it was away.
import { readConfig, credentialHeaders, credentialIdentity, inboxUrl, registrationFor, speakingRegistration, perSessionMode, REGISTRATION_HEADER } from './config.mjs';
import { freshSignIn, isPair, renewIfDue, REAUTHORIZE_WARN_MS } from './refresh.mjs';
import { inbox, mcpCallTool, count } from './central.mjs';
import { waitingLine, refusalNotice, reauthorizeAheadNotice, rearmLine, catchupLine, sessionJoinNotice } from './notices.mjs';
import { join, holdsAnyRegistration } from './join.mjs';
import * as store from './store.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BLOCKS_IN_A_ROW = 6; // Claude Code ends the turn after 8 consecutive Stop blocks (measured)
export const WAIT_SECONDS = 50;
export const DEFAULT_WINDOW_SECONDS = 7000; // the hook's timeout is 7200 (enforced, works); the listener ends itself first
export const MAX_HEADLESS_WINDOW_SECONDS = 3300;
/** With re-arm on, a window is never shorter than this, so the re-arm wake comes at most every 10 minutes. */
export const MIN_REARM_WINDOW_SECONDS = 600;
/** A wait that answers within this with no wake counts as a quick return, and the listener pauses. */
export const QUICK_RETURN_MS = 3000;
/** A wake the model did not pull is repeated after these minutes (from the last wake); the last repeats. */
export const WAKE_BACKOFF_MINUTES = [5, 15, 30, 60];
/** The most often a heartbeat peeks during a turn (Central's advisory claims lapse after 15 quiet minutes). */
export const HEARTBEAT_MS = 4 * 60 * 1000;
export const TURN_TIMER_MAX_MS = 8 * 3600 * 1000;
export const CATCHUP_TIMEOUT_MS = 4000;
export const SESSION_JOIN_TIMEOUT_MS = 4000;
const CATCHUP_REFUSALS = ['pending', 'suspended', 'revoked', 'expired'];
export const LISTENER_REFUSALS = ['credential-refused', 'access-changed', 'pending', 'suspended', 'revoked', 'expired', 'no-be-woken', 'not-approved', 'plan', 'redirected'];
// How long a command the person typed stays good for the skill's command (see captureCommand).
export const SIGN_IN_REQUEST_MS = 120000;
/** While this agent's join waits for a person's approval, how often the idle listener looks whether it was approved. */
export const PENDING_CHECK_MS = 2 * 60 * 1000;
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * What every hook needs: the data folder, the stored secrets, the configuration and the request headers. `sessionId`
 * picks the registration: the session's own registration goes in the header when it holds one, otherwise the machine's.
 */
export function context(deps = {}, sessionId = null) {
  const env = deps.env ?? process.env;
  const dir = store.dataDir(null, env);
  const secrets = store.readSecrets(dir);
  const cfg = readConfig(env, secrets);
  const sid = store.validSessionId(sessionId) ? sessionId : null;
  // Headers only for the configured address's origin; null when anything is wrong with the address.
  const helperParticipantId = helperParticipantOf(dir, sid);
  const headers = cfg.problems.length || !cfg.url ? null : credentialHeaders(env, secrets, cfg.url, sid, { helperParticipantId });
  return { env, dir, sid, secrets, cfg, headers, url: cfg.url ? inboxUrl(cfg.url) : null, fetchImpl: deps.fetchImpl ?? globalThis.fetch };
}

/** The participant the MCP tools speak as for this session, as the headers helper recorded it, or null. */
export function helperParticipantOf(dir, sid) {
  if (!dir || !sid) return null;
  const p = store.readSession(dir, sid)?.helperRegistration;
  return typeof p === 'string' && /^xag_[A-Za-z0-9]{1,64}$/.test(p) ? p : null;
}

/**
 * The context after refreshing the sign-in when its access token is near its end (or, with `force`, after a
 * call was refused with it). Hooks that call Central use this; the others keep `context`.
 */
export async function freshContext(deps = {}, force = false, sessionId = null) {
  const env = deps.env ?? process.env;
  const dir = store.dataDir(null, env);
  if (dir) await freshSignIn(dir, { fetchImpl: deps.fetchImpl ?? globalThis.fetch, force, now: deps.now });
  return context(deps, sessionId);
}

/** What a renewal the prompt hook starts needs (the poller and the browser launcher); tests stub `spawnImpl`. */
function renewalDeps(deps, env) {
  return { now: deps.now, env, spawnImpl: deps.spawnImpl, noSpawn: deps.noSpawn, platform: deps.platform };
}

/**
 * From one day before the sign-in must be confirmed again, the person is told once per session (keyed by the
 * deadline, so a later deadline is told again). Not while a renewal is already due: its own notice says what to do.
 * Returns the line once, then null.
 */
export function reauthorizeAhead(ctx, sessionId, now = Date.now()) {
  const s = ctx.secrets?.signIn;
  if (!ctx.dir || !sessionId || !ctx.cfg?.signedIn || !isPair(s) || s.reauthorizeRequiredAt) return null;
  const by = Date.parse(s.reauthorizeBy);
  if (!Number.isFinite(by) || now < by - REAUTHORIZE_WARN_MS) return null;
  let told = false;
  store.updateSession(ctx.dir, sessionId, (st) => {
    if (st.reauthorizeToldFor === s.reauthorizeBy) return st;
    told = true;
    return { ...st, reauthorizeToldFor: s.reauthorizeBy };
  });
  return told ? reauthorizeAheadNotice(s.reauthorizeBy) : null;
}

/** The result of the last sign-in or renewal, told once on this machine, in the first prompt after it was written. */
function signInStatusNotice(ctx) {
  const status = store.readSignInStatus(ctx.dir);
  if (!status?.notice || status.shownAt) return null;
  store.writeSignInStatus(ctx.dir, { ...status, shownAt: new Date().toISOString() });
  return status.notice;
}

/**
 * One peek; when Central refuses the sign-in's access token (401) and the sign-in can refresh, refresh it once and peek
 * again. Returns { r, ctx } with the context the answer was had with.
 */
async function peek(ctx, deps, opts = {}) {
  const r = await inbox({ url: ctx.url, headers: ctx.headers, mode: 'peek', fetchImpl: ctx.fetchImpl, ...opts });
  if (r.ok || r.reason !== 'credential-refused' || ctx.cfg.credentialKind !== 'sign-in' || !isPair(ctx.secrets?.signIn)) return { r, ctx };
  const again = await freshContext(deps, true, ctx.sid);
  if (!again.headers || !again.url || again.headers.Authorization === ctx.headers.Authorization) return { r, ctx: again };
  return { r: await inbox({ url: again.url, headers: again.headers, mode: 'peek', fetchImpl: again.fetchImpl, ...opts }), ctx: again };
}

/** Whether two header sets carry the same credential and registration (compared, never printed). */
function sameCredential(a, b) {
  return Boolean(a && b) && a.Authorization === b.Authorization && (a[REGISTRATION_HEADER] ?? null) === (b[REGISTRATION_HEADER] ?? null);
}

/** The commands `/bt <command>` (and `/blacktops <command>`) run. `help` is also what `/bt` alone runs. */
export const COMMANDS = ['sign-in', 'join', 'status', 'on', 'off', 'back', 'sign-out', 'review', 'claims', 'env', 'run', 'task', 'apps', 'app', 'build', 'runners', 'usage', 'deploy', 'rollback', 'approve', 'help'];
/** Other names a person may type for a command: login is sign-in, logout is sign-out. */
export const ALIASES = { login: 'sign-in', logout: 'sign-out' };
/** A card id, a card run id and a Blacktops run id, in their exact formats: the only things `/bt run` and `/bt task` take. */
export const CARD_ID = /^ci_[A-Za-z0-9_-]{1,80}$/;
export const RUN_ID = /^bir_[A-Za-z0-9_-]{1,80}$/;
/** A Blacktops run id (`run-20261210-1a2b3c4d`), as the run page names it: any run, not only a card's. */
export const CENTRAL_RUN_ID = /^run-[0-9]{8}-[A-Za-z0-9]{1,40}$/;
/** What /bt run takes: a card id, a card run id or a Blacktops run id. */
export const isRunTarget = (v) => typeof v === 'string' && (CARD_ID.test(v) || RUN_ID.test(v) || CENTRAL_RUN_ID.test(v));
/**
 * What /bt env takes: an environment id or a one-word name (`staging`, `int2`, `env_...`). Letters, digits, `.`, `_` and `-`
 * only, at most 64 characters, so it can never carry a shell character, a space or a path. A name with spaces is picked from
 * the list `/bt env` shows instead.
 */
export const ENV_TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/**
 * What /bt app and /bt build take: an app's id, slug or one-word name (`shop`, `happ_...`). The same characters as
 * ENV_TARGET: letters, digits, `.`, `_` and `-`, at most 64, so it can never carry a shell character, a space or a path.
 * An app whose name has spaces is picked from the list `/bt apps` shows instead.
 */
export const APP_TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/**
 * What each command takes after its name: sign-in a workspace id, run a card or run id, task a card id, env an environment,
 * app and build an app; nothing else.
 */
const ARGUMENT = { 'sign-in': WORKSPACE_ID, run: { test: isRunTarget }, task: CARD_ID, env: ENV_TARGET, app: APP_TARGET, build: APP_TARGET };

/**
 * UserPromptSubmit, for `/bt <command>` or `/blacktops <command>` (full forms `/blacktops:bt` and `/blacktops:blacktops`)
 * typed by the person. The command must be one of COMMANDS and the one argument, for sign-in only, a workspace id in its
 * exact format; anything else is recorded as a problem, never as text. It is kept in the session's state for two minutes
 * and used once by the skill's fixed command (`blacktops.mjs run`), so nothing the person typed ever appears in a shell
 * command line. Only a prompt the person submits runs this hook; a Stop continuation or a wake does not.
 * Returns what was recorded, or null when the prompt is not one of these commands.
 */
export function captureCommand(input, deps = {}) {
  const env = deps.env ?? process.env;
  const dir = store.dataDir(null, env);
  const sid = input?.session_id;
  const m = /^\s*\/(?:blacktops:)?(?:bt|blacktops)(?:[ \t]+([^\r\n]*?))?[ \t]*$/.exec(String(input?.prompt ?? '').replace(/\s+$/, ''));
  if (!m || !dir || !store.sessionFile(dir, sid)) return null;
  const words = (m[1] ?? '').split(/[ \t]+/).filter(Boolean).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
  const typed = (words[0] ?? 'help').toLowerCase();
  const word = ALIASES[typed] ?? typed;
  const command = COMMANDS.includes(word) ? word : null;
  let problem = command ? null : 'unknown';
  if (command && words.length > (ARGUMENT[command] ? 2 : 1)) problem = 'extra';
  const raw = command && ARGUMENT[command] ? (words[1] ?? '') : '';
  const valid = raw.length > 0 && ARGUMENT[command].test(raw);
  // A wrong sign-in id is the sign-in command's to explain (as it always has); a wrong card or run id runs nothing.
  if (!problem && raw.length > 0 && !valid && command !== 'sign-in') problem = 'bad-id';
  const workspaceId = command === 'sign-in' && valid ? raw : null;
  const request = { command: problem ? null : command, problem, target: !problem && command !== 'sign-in' && valid ? raw : null, at: Date.now() };
  store.updateSession(dir, sid, (s) => ({
    ...s,
    commandRequest: request,
    // The sign-in command reads its workspace id from here, as it always has; any other command clears it.
    signInRequest: request.command === 'sign-in' ? { workspaceId, given: raw.length > 0, at: request.at } : null,
  }));
  return request;
}

/** The session's state, or a fresh one whose "on" comes from BLACKTOPS_COORDINATION. Not written. */
export function sessionState(ctx, sessionId) {
  return store.readSession(ctx.dir, sessionId) ?? { ...store.defaultSession(), on: store.defaultOn(ctx.env) };
}

// ---------------------------------------------------------------------------------------------------------------
// The listener's registration: its own small file, so it never races the session state the other hooks write.

export function listenerFile(dir, sessionId) {
  const f = store.sessionFile(dir, sessionId);
  return f ? f.replace(/\.json$/, '.listener.json') : null;
}
export function readListener(dir, sessionId) {
  try { return JSON.parse(fs.readFileSync(listenerFile(dir, sessionId), 'utf8')); } catch { return { generation: 0, pid: null }; }
}
/** A new generation; any older listener sees it and ends. `pid` null cancels without starting one. */
export function claimListener(dir, sessionId, pid, event) {
  return claimGeneration(listenerFile(dir, sessionId), readListener(dir, sessionId), pid, event);
}

function claimGeneration(f, current, pid, event) {
  if (!f) return null;
  const next = { generation: (current.generation || 0) + 1, pid, event: event ?? null, at: new Date().toISOString() };
  store.ensureDir(path.dirname(f));
  const tmp = `${f}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next), { mode: store.FILE_MODE });
  fs.renameSync(tmp, f);
  return next;
}

// The turn timer's registration, the same way: its own small file. A new turn, a Stop that ends the turn,
// SessionEnd and sign-out each take a new generation; the timer of an older one ends at its next look.
export function turnFile(dir, sessionId) {
  const f = store.sessionFile(dir, sessionId);
  return f ? f.replace(/\.json$/, '.turn.json') : null;
}
export function readTurn(dir, sessionId) {
  try { return JSON.parse(fs.readFileSync(turnFile(dir, sessionId), 'utf8')); } catch { return { generation: 0, pid: null }; }
}
export function claimTurn(dir, sessionId, pid, event) {
  return claimGeneration(turnFile(dir, sessionId), readTurn(dir, sessionId), pid, event);
}

// ---------------------------------------------------------------------------------------------------------------

/** A refusal the person has not been told about in this session: { systemMessage, line } once, then null. */
function tellOnce(ctx, sessionId, reason) {
  const text = refusalNotice(reason);
  let told = false;
  store.updateSession(ctx.dir, sessionId, (s) => {
    s.refusal = reason;
    s.notices = { ...(s.notices || {}) };
    if (text && !s.notices[reason]) { s.notices[reason] = new Date().toISOString(); told = true; }
    return s;
  });
  return told ? text : null;
}

function clearRefusal(ctx, sessionId, extra) {
  // A catch-up refusal's notice is kept: the inbox answering does not make it new again.
  store.updateSession(ctx.dir, sessionId, (s) => {
    s.refusal = null;
    s.notices = Object.fromEntries(Object.entries(s.notices || {}).filter(([k]) => k.startsWith('catchup:')));
    return extra ? extra(s) : s;
  });
}

/**
 * `channel_catchup` refused while the inbox answered. Told once per session in the plugin's words; the
 * listener is not turned off for it (the inbox decides that).
 */
function tellCatchupOnce(ctx, sessionId, reason) {
  const text = refusalNotice(reason);
  let told = false;
  store.updateSession(ctx.dir, sessionId, (s) => {
    const key = `catchup:${reason}`;
    s.notices = { ...(s.notices || {}) };
    if (text && !s.notices[key]) { s.notices[key] = new Date().toISOString(); told = true; }
    return s;
  });
  return told ? text : null;
}

/** The wake backoff and the Stop counter, reset: the model pulled or acknowledged, a person typed, or /bt back. */
export function resetWakeCounters(s) {
  s.blocks = 0;
  s.wokenAt = null;
  s.wakeWaiting = 0;
  s.wakeRepeats = 0;
  delete s.listenerWakes; // plugin 0.4.0's give-up counter
  return s;
}

function sessionRegistrationWanted(env) {
  return !/^(off|0|false|no)$/i.test(String(env.BLACKTOPS_SESSION_REGISTRATION || '').trim());
}

/**
 * At session start: join this session as its own participant, once, when coordination is on, the session
 * holds no registration of its own for the credential in use, and the machine already holds one (the machine's or another
 * session's) for that credential and address. Interactive sessions only: every `claude -p` run is a new session, and a
 * registration for each would fill the roster. Opt out with BLACKTOPS_SESSION_REGISTRATION=off. Best effort and short:
 * returns the notice to tell the person (once), or null.
 */
export async function sessionJoin(ctx, sid, deps = {}) {
  if (!ctx.dir || !sid || !ctx.cfg.url || !ctx.headers || !perSessionMode(ctx.env) || !sessionRegistrationWanted(ctx.env)) return null;
  if (String(ctx.env.CLAUDE_CODE_ENTRYPOINT || '').toLowerCase() !== 'cli') return null;
  if (store.readSession(ctx.dir, sid)?.sessionJoin) return null;
  const identity = credentialIdentity(ctx.env, ctx.secrets, ctx.cfg.url);
  if (!identity || registrationFor(ctx.secrets, identity, sid, { machine: false })) return null;
  if (!holdsAnyRegistration(ctx.secrets, identity)) return null;
  const r = await join({ env: ctx.env, dir: ctx.dir, mcpUrl: ctx.cfg.url, fetchImpl: ctx.fetchImpl, sessionId: sid, timeoutMs: deps.sessionJoinTimeoutMs ?? SESSION_JOIN_TIMEOUT_MS });
  // Asked once per session: an answer (a new registration, or a refusal) is final; no answer at all is tried again at the
  // next session start (a resume).
  if (!r.ok && (r.reason === 'unreachable' || r.reason === 'unavailable')) return null;
  const text = r.ok && r.created ? sessionJoinNotice(r) : null;
  store.updateSession(ctx.dir, sid, (s) => {
    s.sessionJoin = { at: new Date().toISOString(), state: r.ok ? r.state : null, created: Boolean(r.ok && r.created) };
    // The pending notice is this one: the peek's refusal right after is not told again.
    if (text && r.state === 'pending') s.notices = { ...(s.notices || {}), pending: new Date().toISOString() };
    return s;
  });
  return text;
}

/**
 * `channel_catchup` with { summary: true }. Only integers come from the answer; the sentence is the plugin's.
 * Returns { line } (null when all are zero), or { refused } with a known refusal reason, or {} (no answer, an older Central).
 */
export async function catchupSummary(ctx, deps = {}) {
  const r = await mcpCallTool({ url: ctx.cfg.url, headers: ctx.headers, tool: 'channel_catchup', args: { summary: true }, fetchImpl: ctx.fetchImpl, timeoutMs: deps.catchupTimeoutMs ?? CATCHUP_TIMEOUT_MS, totalMs: deps.catchupTimeoutMs ?? CATCHUP_TIMEOUT_MS });
  // A refusal counts only when Central answered with its structured { code, message } naming a state of this agent's
  // approval. Anything else (an unknown tool on an older Central, a generic "forbidden") says nothing about the agent:
  // the inbox peek beside it is what decides.
  if (!r.ok) return r.code && CATCHUP_REFUSALS.includes(r.reason) ? { refused: r.reason } : {};
  const j = r.json;
  if (!j || typeof j !== 'object' || j.summary !== true) return {};
  return { line: catchupLine({ waiting: count(j.waiting), openRequests: count(j.openRequests), openAssignments: count(j.openAssignments), reassigned: count(j.reassigned), away: j.presence === 'away' }) };
}

/** SessionStart: create the session's state; when on, one peek and a line for the model. */
export async function sessionStart(input, deps = {}) {
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  let ctx = await freshContext(deps, false, sid);
  if (ctx.dir) {
    store.pruneSessions(ctx.dir);
    // credentials.json becomes version 2 in place (the machine's registration is kept as it is), and a
    // session registration unused for 30 days is dropped from this machine.
    try { await store.migrateSecrets(ctx.dir); await store.pruneSessionRegistrations(ctx.dir); } catch { /* best effort */ }
    ctx = context(deps, sid);
  }
  if (ctx.dir && ctx.cfg.url) store.writeAddress(ctx.dir, ctx.cfg.url);
  const state = sessionState(ctx, sid);
  if (ctx.dir && sid) store.updateSession(ctx.dir, sid, (s) => ({ ...s, on: state.on, ended: false, workspaceId: ctx.secrets?.signIn?.workspaceId ?? s.workspaceId ?? null }));
  const lines = [];
  // Told whether coordination is on or off; the sign-in serves the MCP tools either way.
  let systemMessage = sid ? reauthorizeAhead(ctx, sid, (deps.now ?? Date.now)()) : null;
  if (!state.on) {
    lines.push('Blacktops coordination is off in this session: no hook checks the Blacktops inbox. The person turns it on with /bt on.');
    return { lines, systemMessage };
  }
  if (!ctx.headers || !ctx.url) return { lines, systemMessage };
  const tell = (text) => { if (text) { systemMessage = [systemMessage, text].filter(Boolean).join(' '); lines.push(text); } };
  // This session as its own participant (once, best effort), then every call below speaks as it.
  let joined = null;
  try { joined = await sessionJoin(ctx, sid, deps); } catch { /* never in the way of a session */ }
  if (joined) { tell(joined); ctx = context(deps, sid); }
  else if (sid) { try { await store.touchSessionRegistration(ctx.dir, sid); } catch { /* best effort */ } }
  lines.push('Blacktops coordination is on in this session: items addressed to you (direct posts, questions, cards assigned to you, claim grants, results of runs you started) wait in your Blacktops inbox. Read them with channel_inbox, not channel_read, and acknowledge each one when you have dealt with it.');
  // The peek and the catch-up counts together, so the hook stays within its timeout.
  const [peeked, caught] = await Promise.all([peek(ctx, deps), catchupSummary(ctx, deps).catch(() => ({}))]);
  const r = peeked.r;
  ctx = peeked.ctx;
  if (r.ok) {
    if (sid) clearRefusal(ctx, sid);
    if (r.waiting > 0) lines.push(waitingLine(r.waiting, r.kinds));
    if (caught.line) lines.push(caught.line);
    else if (caught.refused && sid) tell(tellCatchupOnce(ctx, sid, caught.refused));
  } else if (sid && LISTENER_REFUSALS.includes(r.reason)) {
    tell(tellOnce(ctx, sid, r.reason));
  }
  return { lines, systemMessage };
}

/** UserPromptSubmit: a person started a turn. Cancel the idle listener, reset the Stop counter, one peek. */
export async function promptPull(input, deps = {}) {
  let signingIn = false;
  try { signingIn = captureCommand(input, deps)?.command === 'sign-in'; } catch { /* never in the way of a prompt */ }
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  let ctx = await freshContext(deps, false, sid);
  const state = sessionState(ctx, sid);
  if (!ctx.dir || !sid) return null;
  // The person is at the keyboard, so a renewal that is due starts here and opens the browser (at most once per
  // code). Not for /bt sign-in itself: its command starts the renewal and opens the page.
  if (!signingIn) await renewIfDue(ctx.dir, { ...renewalDeps(deps, ctx.env), fetchImpl: ctx.fetchImpl });
  // The result of a sign-in or a renewal is told once on this machine, in the first prompt after it was written, then
  // never again; and a day before the sign-in must be confirmed again, once per session. Both whether
  // coordination is on or off: the sign-in serves the MCP tools either way.
  const messages = [signInStatusNotice(ctx), reauthorizeAhead(ctx, sid, (deps.now ?? Date.now)())].filter(Boolean);
  if (!state.on) return messages.length ? { systemMessage: messages.join(' ') } : null;
  claimListener(ctx.dir, sid, null, 'UserPromptSubmit');
  store.updateSession(ctx.dir, sid, (s) => resetWakeCounters(s));
  if (!ctx.headers || !ctx.url) return messages.length ? { systemMessage: messages.join(' ') } : null;
  const peeked = await peek(ctx, deps);
  const r = peeked.r;
  ctx = peeked.ctx;
  let additionalContext = null;
  if (r.ok) {
    clearRefusal(ctx, sid);
    if (r.waiting > 0) additionalContext = waitingLine(r.waiting, r.kinds);
  } else if (LISTENER_REFUSALS.includes(r.reason)) {
    const text = tellOnce(ctx, sid, r.reason);
    if (text) { messages.push(text); additionalContext = text; }
  }
  if (!additionalContext && !messages.length) return null;
  const out = {};
  if (messages.length) out.systemMessage = messages.join(' ');
  if (additionalContext) out.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext };
  return out;
}

/**
 * Stop: one peek; when something should wake the model, block the stop with one line, at most 6 times in a row. When the
 * turn ends (not blocked), the turn timer of this turn ends too. No network for that.
 */
export async function stopCheck(input, deps = {}) {
  const out = await stopCheckInner(input, deps);
  if (out?.decision !== 'block') {
    const ctx = context(deps);
    try { if (ctx.dir && store.validSessionId(input?.session_id) && fs.existsSync(turnFile(ctx.dir, input.session_id))) claimTurn(ctx.dir, input.session_id, null, 'Stop'); } catch { /* best effort */ }
  }
  return out;
}

async function stopCheckInner(input, deps = {}) {
  let ctx = context(deps);
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  const state = sessionState(ctx, sid);
  if (!state.on || !ctx.dir || !sid) return null;
  ctx = await freshContext(deps, false, sid);
  if (!ctx.headers || !ctx.url) return null;
  const { r } = await peek(ctx, deps);
  if (!r.ok) {
    if (LISTENER_REFUSALS.includes(r.reason)) {
      const text = tellOnce(ctx, sid, r.reason);
      if (text) return { systemMessage: text };
    }
    return null;
  }
  if (r.wake > 0 && (state.blocks || 0) < MAX_BLOCKS_IN_A_ROW) {
    clearRefusal(ctx, sid, (s) => { s.blocks = (s.blocks || 0) + 1; s.blockedAt = new Date().toISOString(); return s; });
    return { decision: 'block', reason: waitingLine(r.waiting || r.wake, r.kinds) };
  }
  clearRefusal(ctx, sid, (s) => { if (r.wake === 0) s.blocks = 0; return s; });
  return null;
}

/** PostToolUse on channel_inbox: the model pulled or acknowledged. Reset the Stop counter, keep the item ids. No network. */
export function inboxSeen(input, deps = {}) {
  const ctx = context(deps);
  const sid = input?.session_id;
  if (!ctx.dir || !sid || !store.readSession(ctx.dir, sid)) return null;
  const mode = String(input?.tool_input?.mode ?? 'pull');
  if (mode !== 'pull' && mode !== 'ack') return null;
  let ids = [];
  try { ids = [...new Set((JSON.stringify(input?.tool_response ?? '').match(/aib_[A-Za-z0-9_-]{1,80}/g) || []))]; } catch { /* none */ }
  store.updateSession(ctx.dir, sid, (s) => { resetWakeCounters(s); s.lastItems = store.rememberItems(s, ids.slice(0, 20)); s.lastPullAt = new Date().toISOString(); return s; });
  return null;
}

/**
 * PostToolUse on action_request_create: the request this session just prepared. Any answer of the tool first clears the
 * kept request, so a refusal after an earlier request leaves nothing to open. Then the answer's JSON `request_id` field
 * (never a scan of its text) is kept in the session's state (`actionRequest: { id, at }`) when it has the exact request id
 * format. The id and a time only; no network call.
 */
export function requestMade(input, deps = {}) {
  const ctx = context(deps);
  const sid = input?.session_id;
  if (!ctx.dir || !store.validSessionId(sid)) return null;
  const id = createdRequestId(input?.tool_response);
  const now = deps.now ? deps.now() : Date.now();
  store.updateSession(ctx.dir, sid, (s) => ({ ...s, actionRequest: id ? { id, at: new Date(now).toISOString() } : null }));
  return id;
}

/** The `request_id` field of an action_request_create answer (MCP text content holding JSON), when it is one; else null. */
export function createdRequestId(response) {
  const texts = [];
  const visit = (v) => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') {
      if (typeof v.request_id === 'string') texts.push(JSON.stringify({ request_id: v.request_id }));
      else if (typeof v.text === 'string') texts.push(v.text);
      else if (Array.isArray(v.content)) v.content.forEach(visit);
    }
  };
  visit(response);
  const ids = new Set();
  for (const t of texts) {
    let j = null;
    try { j = JSON.parse(t); } catch { continue; }
    if (j && typeof j === 'object' && !Array.isArray(j) && typeof j.request_id === 'string') ids.add(j.request_id);
  }
  if (ids.size !== 1) return null;
  const [id] = ids;
  return /^req_[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null;
}

/** SessionEnd: mark the session ended and cancel its listener and its turn timer. No network. */
export function sessionEnd(input, deps = {}) {
  const ctx = context(deps);
  const sid = input?.session_id;
  if (!ctx.dir || !sid || !store.readSession(ctx.dir, sid)) return null;
  store.updateSession(ctx.dir, sid, (s) => { s.ended = true; return s; });
  claimListener(ctx.dir, sid, null, 'SessionEnd');
  claimTurn(ctx.dir, sid, null, 'SessionEnd');
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The idle wake: an asyncRewake listener. Exit 2 with one line on stderr wakes the session.

/** Whether this session is interactive (`cli`), where the listener may run its long window and re-arm itself. */
function interactiveSession(env) {
  return String(env.CLAUDE_CODE_ENTRYPOINT || '').toLowerCase() === 'cli';
}

/** Whether the interactive listener wakes the session at the end of its window to re-arm (default on). */
export function rearmWanted(env) {
  return interactiveSession(env) && !/^(off|0|false|no)$/i.test(String(env.BLACKTOPS_REARM || '').trim());
}

/** How long the listener may run, in seconds, or 0 when it must not run at all for this event and session kind. */
export function listenerWindow(event, env, minRearmSeconds = MIN_REARM_WINDOW_SECONDS) {
  if (interactiveSession(env)) {
    const w = Number(env.BLACKTOPS_WAKE_WINDOW_SECONDS);
    const chosen = Number.isFinite(w) && w > 0 ? Math.min(Math.floor(w), DEFAULT_WINDOW_SECONDS) : DEFAULT_WINDOW_SECONDS;
    // Every window ends in a wake when re-arm is on, so a short one would wake the session in a loop.
    return rearmWanted(env) ? Math.max(chosen, minRearmSeconds) : chosen;
  }
  // Headless (`claude -p`, the SDK): never at SessionStart (its wake message is lost there); at Stop only when the
  // person opted in with a window, because the run stays alive until the listener ends. It never re-arms.
  if (event !== 'Stop') return 0;
  const w = Number(env.BLACKTOPS_HEADLESS_WAKE_SECONDS);
  return Number.isFinite(w) && w > 0 ? Math.min(Math.floor(w), MAX_HEADLESS_WINDOW_SECONDS) : 0;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export function backoffMs(attempt) {
  return Math.min(60000, 5000 * 2 ** Math.max(0, attempt - 1));
}

/** The pause after the n-th quick return in a row with no wake (5 s, 10 s, 20 s, ... at most 60 s). */
export function quickReturnPauseMs(n) {
  return backoffMs(Math.max(1, n));
}

/** How long after the last wake the same items wake the session again (5, 15, 30, then 60 minutes). */
export function wakeRepeatMs(repeats) {
  const i = Math.min(Math.max(0, Number(repeats) || 0), WAKE_BACKOFF_MINUTES.length - 1);
  return WAKE_BACKOFF_MINUTES[i] * 60000;
}

/**
 * Whether a wake for `waiting` items is due now, from the session's state. A new arrival (more waiting
 * than at the last wake) is due at once; the same items again only after the backoff. Returns { due, inMs }.
 */
export function wakeDue(state, waiting, nowMs) {
  const last = Date.parse(state?.wokenAt);
  if (!Number.isFinite(last)) return { due: true, inMs: 0 };
  if (waiting > (Number(state.wakeWaiting) || 0)) return { due: true, inMs: 0 };
  const at = last + wakeRepeatMs(state.wakeRepeats);
  return at <= nowMs ? { due: true, inMs: 0 } : { due: false, inMs: at - nowMs };
}

/**
 * Watches the credential a long-running hook started with: a sign-out anywhere on the machine since it started,
 * or a credential that is gone or replaced, ends it before it sends the old one again. A refreshed access token
 * of the SAME sign-in is not a changed credential. Neither is this session getting its own registration
 * for the same credential (the session start joined it); the hook takes the new headers and goes on. Returns
 * () => null | 'signed-out' | 'credential-changed', and keeps `ctx.headers` current.
 */
function credentialWatch(ctx, sid, startedAt) {
  const identity = credentialIdentity(ctx.env, ctx.secrets, ctx.cfg.url);
  return () => {
    if (store.signedOutSince(ctx.dir, startedAt)) return 'signed-out';
    const secrets = store.readSecrets(ctx.dir);
    const fresh = credentialHeaders(ctx.env, secrets, ctx.cfg.url, sid, { helperParticipantId: helperParticipantOf(ctx.dir, sid) });
    if (sameCredential(fresh, ctx.headers)) return null;
    const current = credentialIdentity(ctx.env, secrets, ctx.cfg.url);
    const sameIdentity = Boolean(fresh && identity && current) && current.kind === identity.kind && current.origin === identity.origin
      && (identity.kind === 'sign-in' ? Boolean(identity.id) && current.id === identity.id : current.fp === identity.fp);
    if (!sameIdentity) return 'credential-changed';
    const freshReg = fresh[REGISTRATION_HEADER] ?? null;
    const sameReg = freshReg === (ctx.headers[REGISTRATION_HEADER] ?? null);
    const nowOwn = registrationFor(secrets, current, sid, { machine: false })?.reg?.secret === freshReg && freshReg !== null;
    if (sameReg || nowOwn) { ctx.headers = fresh; return null; }
    return 'credential-changed';
  };
}

/**
 * Runs the listener. Returns { code, stderr, why } where code 2 wakes the session. `deps.parentAlive()` and
 * `deps.pollMs` let tests drive it; `deps.waitSeconds` shortens the long poll; `deps.repeatPollMs` how often a listener in
 * the wake backoff looks for a new arrival (default 60 s).
 */
export async function idleWake(event, input, deps = {}) {
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  const ctx = await freshContext(deps, false, sid);
  const pid = deps.pid ?? process.pid;
  const now = deps.now ?? (() => Date.now());
  const parentAlive = deps.parentAlive ?? defaultParentAlive;
  if (!ctx.dir || !sid) return { code: 0, why: 'no-session' };
  const window = listenerWindow(event, ctx.env, deps.minRearmWindowSeconds ?? MIN_REARM_WINDOW_SECONDS);
  if (!window) return { code: 0, why: 'not-armed' };
  const initial = sessionState(ctx, sid);
  if (!initial.on) return { code: 0, why: 'off' };
  if (!ctx.headers || !ctx.url) return { code: 0, why: 'not-configured' };
  // A join waiting for approval is the one refusal the listener outlasts: it looks now and then (below), so the session
  // starts listening once a person approves, without anyone typing in it.
  if (LISTENER_REFUSALS.includes(initial.refusal) && initial.refusal !== 'pending') return { code: 0, why: `refused:${initial.refusal}` };
  const mine = claimListener(ctx.dir, sid, pid, event).generation;
  const deadline = now() + window * 1000;
  const credentialGone = credentialWatch(ctx, sid, Date.now());
  const stillMine = () => {
    const s = sessionState(ctx, sid);
    if (!s.on || s.ended) return 'off';
    if (readListener(ctx.dir, sid).generation !== mine) return 'superseded';
    const gone = credentialGone();
    if (gone) return gone;
    if (!parentAlive()) return 'parent-gone';
    return null;
  };
  const pause = async (ms) => {
    const until = now() + Math.min(ms, Math.max(0, deadline - now()));
    while (now() < until) {
      if (stillMine()) return;
      await sleep(Math.min(deps.pollMs ?? 2000, until - now()));
    }
  };
  let attempt = 0;
  let quick = 0;
  let first = true;
  let refusedOnce = false;
  while (now() < deadline) {
    await freshSignIn(ctx.dir, { fetchImpl: ctx.fetchImpl }); // An access token near its end, before each call (never a browser)
    const gone = stillMine();
    if (gone) return { code: 0, why: gone };
    if (sessionState(ctx, sid).refusal === 'pending') {
      const p = await inbox({ url: ctx.url, headers: ctx.headers, mode: 'peek', fetchImpl: ctx.fetchImpl, retry: false, httpTimeoutMs: deps.httpTimeoutMs ?? 8000 });
      if (p.ok) {
        // Approved: listen from now on. Nothing is said for the approval itself; anything waiting wakes the session as usual.
        clearRefusal(ctx, sid);
      } else if (p.reason !== 'pending' && LISTENER_REFUSALS.includes(p.reason)) {
        store.updateSession(ctx.dir, sid, (s) => { s.refusal = p.reason; return s; });
        return { code: 0, why: `refused:${p.reason}` };
      } else {
        await pause(deps.pendingCheckMs ?? PENDING_CHECK_MS);
        continue;
      }
    }
    const ac = new AbortController();
    const watch = setInterval(() => { if (stillMine()) ac.abort(); }, deps.pollMs ?? 2000);
    const left = Math.max(1, Math.floor((deadline - now()) / 1000));
    const started = now();
    let r;
    try {
      r = await inbox({ url: ctx.url, headers: ctx.headers, mode: 'wait', timeoutSeconds: Math.min(deps.waitSeconds ?? WAIT_SECONDS, left), fetchImpl: ctx.fetchImpl, signal: ac.signal, retry: false });
    } finally { clearInterval(watch); }
    if (r.ok) {
      attempt = 0;
      refusedOnce = false;
      if (r.outcome === 'wake' && r.wake > 0) {
        // Items that were already waiting when the session stopped are the Stop check's (it blocked the stop with the
        // same line): a wait that answers at once on the first look leaves them to it.
        if (first && now() - started < (deps.immediateMs ?? 3000)) {
          await sleep(deps.settleMs ?? 1500);
          const s = store.readSession(ctx.dir, sid);
          if (event === 'Stop' && s?.blockedAt && now() - Date.parse(s.blockedAt) < 30000) return { code: 0, why: 'stop-blocked' };
        }
        first = false;
        const gone2 = stillMine();
        if (gone2) return { code: 0, why: gone2 };
        // A wake the model did not pull is repeated only after the backoff (5, 15, 30, then 60 minutes,
        // from the last wake); a new arrival wakes at once. Meanwhile the listener keeps listening.
        const waiting = r.waiting || r.wake;
        const due = wakeDue(store.readSession(ctx.dir, sid), waiting, now());
        if (!due.due) {
          await pause(Math.min(due.inMs, deps.repeatPollMs ?? 60000));
          continue;
        }
        store.updateSession(ctx.dir, sid, (s) => {
          const repeat = Number.isFinite(Date.parse(s.wokenAt)) && waiting <= (Number(s.wakeWaiting) || 0);
          s.wakeRepeats = repeat ? (Number(s.wakeRepeats) || 0) + 1 : 0;
          s.wokenAt = new Date(now()).toISOString();
          s.wakeWaiting = waiting;
          return s;
        });
        return { code: 2, stderr: waitingLine(waiting, r.kinds) + '\n', why: 'wake' };
      }
      first = false;
      // A long poll that answers at once with nothing to wake for (a Central that does not hold the
      // wait, a proxy) would otherwise spin: pause, longer each time in a row.
      if (now() - started < (deps.quickReturnMs ?? QUICK_RETURN_MS)) {
        quick += 1;
        await pause(quickReturnPauseMs(quick));
      } else {
        quick = 0;
      }
      continue;
    }
    if (r.reason === 'aborted') return { code: 0, why: stillMine() ?? 'aborted' };
    // A 401 with a sign-in that can refresh is refreshed once and tried again before it counts as a refusal.
    if (r.reason === 'credential-refused' && !refusedOnce && isPair(store.readSecrets(ctx.dir).signIn)) {
      refusedOnce = true;
      await freshSignIn(ctx.dir, { fetchImpl: ctx.fetchImpl, force: true });
      continue;
    }
    if (LISTENER_REFUSALS.includes(r.reason)) {
      store.updateSession(ctx.dir, sid, (s) => { s.refusal = r.reason; return s; });
      if (r.reason === 'pending') { await pause(deps.pendingCheckMs ?? PENDING_CHECK_MS); continue; }
      return { code: 0, why: `refused:${r.reason}` };
    }
    first = false;
    attempt += 1;
    await pause(backoffMs(attempt));
  }
  // An interactive listener does not go deaf at the end of its window: it wakes the session with one line
  // that asks for nothing, and that turn's Stop arms a fresh listener. Not when it was told to stop meanwhile, not under
  // `claude -p` (it never re-arms there), and not with BLACKTOPS_REARM=off.
  const gone = stillMine();
  if (gone) return { code: 0, why: gone };
  if (!rearmWanted(ctx.env)) return { code: 0, why: 'window-over' };
  return { code: 2, stderr: rearmLine(window / 60) + '\n', why: 'rearm' };
}

// ---------------------------------------------------------------------------------------------------------------
// The heartbeat during turns. A peek stamps the agent as seen on Central (it wakes nobody and changes
// nothing), so an advisory claim held while the session works does not lapse after 15 quiet minutes. Neither of these
// ever prints or exits 2: they cannot wake anyone.

/** Whether a heartbeat is due for this session; when it is, takes the slot (written before any network call). */
function takeHeartbeat(dir, sid, nowMs) {
  let due = false;
  store.updateSession(dir, sid, (s) => {
    const last = Date.parse(s.heartbeatAt);
    if (Number.isFinite(last) && nowMs - last < HEARTBEAT_MS && nowMs >= last) return s;
    due = true;
    s.heartbeatAt = new Date(nowMs).toISOString();
    return s;
  });
  return due;
}

/**
 * PostToolUse (any tool): at most one peek per 4 minutes per session, a few seconds at most, no retry, no refresh (the
 * turn timer and the MCP connection refresh). The throttle is read from the session's state before anything else.
 * Returns { peeked, why }; the script prints nothing and exits 0 whatever happens.
 */
export async function turnHeartbeat(input, deps = {}) {
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  const env = deps.env ?? process.env;
  const dir = store.dataDir(null, env);
  if (!dir || !sid) return { peeked: false, why: 'no-session' };
  const nowMs = (deps.now ?? Date.now)();
  const s = store.readSession(dir, sid);
  if (!s?.on || s.ended) return { peeked: false, why: 'off' };
  const last = Date.parse(s.heartbeatAt);
  if (Number.isFinite(last) && nowMs - last < HEARTBEAT_MS && nowMs >= last) return { peeked: false, why: 'throttled' };
  if (LISTENER_REFUSALS.includes(s.refusal)) return { peeked: false, why: `refused:${s.refusal}` };
  const ctx = context(deps, sid);
  if (!ctx.headers || !ctx.url) return { peeked: false, why: 'not-configured' };
  if (!takeHeartbeat(dir, sid, nowMs)) return { peeked: false, why: 'throttled' };
  const r = await inbox({ url: ctx.url, headers: ctx.headers, mode: 'peek', fetchImpl: ctx.fetchImpl, retry: false, httpTimeoutMs: deps.httpTimeoutMs ?? 4000 });
  return { peeked: true, ok: r.ok, why: r.ok ? 'seen' : r.reason };
}

/**
 * UserPromptSubmit, async (not asyncRewake): while the turn runs, a peek every 4 minutes (sharing the throttle with the
 * PostToolUse heartbeat). Ends at the turn's Stop, SessionEnd, sign-out, coordination off, a changed credential, the
 * parent gone, or after 8 hours. Returns { code: 0, why } always; it never prints.
 */
export async function turnTimer(input, deps = {}) {
  const sid = store.validSessionId(input?.session_id) ? input.session_id : null;
  const now = deps.now ?? (() => Date.now());
  const parentAlive = deps.parentAlive ?? defaultParentAlive;
  const env = deps.env ?? process.env;
  const dir = store.dataDir(null, env);
  if (!dir || !sid) return { code: 0, why: 'no-session' };
  const initial = store.readSession(dir, sid);
  if (!initial?.on || initial.ended) return { code: 0, why: 'off' };
  const ctx = context(deps, sid);
  if (!ctx.headers || !ctx.url) return { code: 0, why: 'not-configured' };
  const mine = claimTurn(dir, sid, deps.pid ?? process.pid, 'UserPromptSubmit').generation;
  const until = now() + (deps.maxMs ?? TURN_TIMER_MAX_MS);
  const credentialGone = credentialWatch(ctx, sid, Date.now());
  const stillMine = () => {
    const s = store.readSession(dir, sid);
    if (!s?.on || s.ended) return 'off';
    if (readTurn(dir, sid).generation !== mine) return 'turn-ended';
    const gone = credentialGone();
    if (gone) return gone;
    if (!parentAlive()) return 'parent-gone';
    return null;
  };
  let beats = 0;
  while (now() < until) {
    const gone = stillMine();
    if (gone) return { code: 0, why: gone, beats };
    const s = store.readSession(dir, sid);
    const last = Date.parse(s?.heartbeatAt);
    const dueIn = Number.isFinite(last) && now() >= last ? Math.max(0, last + HEARTBEAT_MS - now()) : 0;
    if (dueIn === 0 && !LISTENER_REFUSALS.includes(s?.refusal)) {
      try { await freshSignIn(dir, { fetchImpl: ctx.fetchImpl }); } catch { /* next time */ }
      const again = stillMine();
      if (again) return { code: 0, why: again, beats };
      if (takeHeartbeat(dir, sid, now())) {
        await inbox({ url: ctx.url, headers: ctx.headers, mode: 'peek', fetchImpl: ctx.fetchImpl, retry: false, httpTimeoutMs: deps.httpTimeoutMs ?? 4000 });
        beats += 1;
        try { await store.touchSessionRegistration(dir, sid, now()); } catch { /* best effort */ }
      }
      continue;
    }
    await sleep(Math.min(deps.pollMs ?? 2000, Math.max(1, dueIn || HEARTBEAT_MS), Math.max(1, until - now())));
  }
  return { code: 0, why: 'max-time', beats };
}

// ---------------------------------------------------------------------------------------------------------------
// /bt back. Re-arms this session locally and looks once.

/**
 * Coordination on for the session, refusal and notices and the wake backoff cleared, a stale listener and turn timer
 * cancelled (the next Stop arms a fresh listener); then one peek. Returns { ok, r } with counts or a refusal reason only.
 */
export async function backToWork(sessionId, deps = {}) {
  const ctx0 = context(deps, sessionId);
  if (!ctx0.dir || !store.validSessionId(sessionId)) return { ok: false, reason: 'no-session' };
  store.updateSession(ctx0.dir, sessionId, (s) => { resetWakeCounters(s); return { ...s, on: true, ended: false, refusal: null, notices: {} }; });
  claimListener(ctx0.dir, sessionId, null, 'back');
  const ctx = await freshContext(deps, false, sessionId);
  if (!ctx.headers || !ctx.url) return { ok: false, reason: 'not-configured', problems: ctx.cfg.problems };
  try { await store.touchSessionRegistration(ctx.dir, sessionId, Date.now(), 0); } catch { /* best effort */ }
  const { r, ctx: after } = await peek(ctx, deps);
  if (r.ok) store.updateSession(after.dir, sessionId, (s) => ({ ...s, heartbeatAt: new Date().toISOString() }));
  else if (LISTENER_REFUSALS.includes(r.reason)) store.updateSession(after.dir, sessionId, (s) => ({ ...s, refusal: r.reason, notices: { ...(s.notices || {}), [r.reason]: new Date().toISOString() } }));
  return { ok: r.ok, r, scope: speakingRegistration(after.secrets, credentialIdentity(after.env, after.secrets, after.cfg.url), sessionId, { env: after.env, helperParticipantId: helperParticipantOf(after.dir, sessionId) })?.scope ?? null };
}

function defaultParentAlive() {
  try { process.kill(process.ppid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
