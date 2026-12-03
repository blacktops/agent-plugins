// Where the plugin keeps what it knows on this machine. Everything lives in the plugin's data folder
// (CLAUDE_PLUGIN_DATA, ~/.claude/plugins/data/<plugin id>/), never in a repository and never in settings.json.
//
//   credentials.json      SECRET. The sign-in credential, the machine's registration secret (`registration`, kept as it
//                         always was) and, since 0.5.0 (`version: 2`), one registration per Claude Code session
//                         (`sessionRegistrations[<session id>]`). Owner-only (0600 where the OS has
//                         modes). Only lib/store.mjs reads or writes it; no caller ever prints what it returns.
//   signin-pending.json   SECRET while it exists (the device code, ten minutes). Deleted when the sign-in ends.
//   signin-status.json    What the last sign-in did, for the status command and a one-time notice. No secret.
//   signed-out.json       When the person last signed out here; listeners and the poller stop at it. No secret.
//   sessions/<id>.json    Per session: coordination on or off, the last item ids handed over, the Stop counter, the
//                         wake backoff, the heartbeat time. No secret.
//   sessions/<id>.listener.json, sessions/<id>.turn.json   The idle listener's and the turn timer's generation. No secret.
//
// Writes are atomic (a temporary file, then rename), so a hook and a command writing at once never leave half a file.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const SECRETS_VERSION = 2;
// A session registration not used for 30 days is dropped from this machine (nothing on the server).
export const SESSION_REGISTRATION_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** A session id that may name a file and a key of `sessionRegistrations` (never an Object prototype name). */
export function validSessionId(id) {
  return typeof id === 'string' && SESSION_ID.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id);
}

/**
 * The data folder: an explicit argument (skills pass ${CLAUDE_PLUGIN_DATA}), else CLAUDE_PLUGIN_DATA (hooks), else
 * BLACKTOPS_PLUGIN_DATA (tests, the stdio shim's users). Null when none is known: callers then do nothing.
 */
export function dataDir(explicit, env = process.env) {
  for (const v of [explicit, env.CLAUDE_PLUGIN_DATA, env.BLACKTOPS_PLUGIN_DATA]) {
    if (typeof v === 'string' && v.trim() && !v.includes('${')) return path.resolve(v.trim());
  }
  return null;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try { fs.chmodSync(dir, DIR_MODE); } catch { /* Windows: ACLs of the user profile apply */ }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: FILE_MODE });
  try { fs.chmodSync(tmp, FILE_MODE); } catch { /* best effort */ }
  fs.renameSync(tmp, file);
}

function remove(file) {
  try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets. Callers get the values to put in a header, never to print. `describeSecrets` is the printable view.

export function readSecrets(dir) {
  if (!dir) return {};
  const s = readJson(path.join(dir, 'credentials.json'));
  return s && typeof s === 'object' ? s : {};
}

export function writeSecrets(dir, secrets) {
  writeJson(path.join(dir, 'credentials.json'), secrets);
}

// Every writer of credentials.json holds one lock (refresh.lock), the one the refresh holds while it trades the
// refresh token. A writer that read the file before a refresh and wrote after it would otherwise put the replaced refresh
// token back, and the next refresh would end the sign-in as reuse. The lock is a file made with O_EXCL; one older than
// SECRETS_LOCK_STALE_MS is left over from a process that died and is taken over. Not re-entrant: no caller nests it.
export const SECRETS_LOCK_STALE_MS = 30000;
// A waiter outlasts a whole refresh (central.mjs REFRESH_TIMEOUT_MS, 20 s) and gives up before the lock counts as stale.
const SECRETS_LOCK_WAIT_MS = 22000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs `work` holding the credentials lock. Returns { locked, value }; locked is false when the lock could not be had in 22 s. */
export async function withSecretsLock(dir, work, { now = () => Date.now() } = {}) {
  const lock = path.join(dir, 'refresh.lock');
  const until = now() + SECRETS_LOCK_WAIT_MS;
  for (;;) {
    try {
      ensureDir(dir);
      const fd = fs.openSync(lock, 'wx', FILE_MODE);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e?.code !== 'EEXIST') return { locked: false };
      try { if (now() - fs.statSync(lock).mtimeMs > SECRETS_LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
      if (now() >= until) return { locked: false };
      await sleepMs(100);
    }
  }
  try { return { locked: true, value: await work() }; } finally { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } }
}

/**
 * Reads credentials.json, applies `change` (latest => the new content, or undefined to leave it) and writes it, holding the
 * credentials lock. Returns what was written (or undefined). Without the lock in 22 s it still reads and writes at once.
 */
export async function updateSecrets(dir, change) {
  const apply = () => { const next = change(readSecrets(dir)); if (next !== undefined) writeSecrets(dir, next); return next; };
  const r = await withSecretsLock(dir, async () => apply());
  return r.locked ? r.value : apply();
}

/** deleteSecrets under the credentials lock. */
export async function deleteSecretsLocked(dir) {
  const r = await withSecretsLock(dir, async () => deleteSecrets(dir));
  return r.locked ? r.value : deleteSecrets(dir);
}

export function deleteSecrets(dir) {
  const a = remove(path.join(dir, 'credentials.json'));
  remove(path.join(dir, 'signin-pending.json'));
  return a;
}

/**
 * The sign-out marker: `signed-out.json` holds when the person last signed out on this machine.
 * Every listener and the sign-in poller check it before each call: a process that started before it ends, and a poll
 * that started before it stores nothing. No secret.
 */
export function writeSignOutMarker(dir) {
  writeJson(path.join(dir, 'signed-out.json'), { ms: Date.now(), at: new Date().toISOString() });
}
export function signedOutSince(dir, sinceMs) {
  const m = dir ? readJson(path.join(dir, 'signed-out.json')) : null;
  return Number.isFinite(m?.ms) && Number.isFinite(sinceMs) && m.ms >= sinceMs;
}

/** What may be shown about the stored secrets: kinds, ids, times. Never a value. */
export function describeSecrets(secrets) {
  const s = secrets || {};
  return {
    signedIn: Boolean(s.signIn?.credential),
    signIn: s.signIn?.credential ? {
      signInId: s.signIn.signInId ?? null, workspaceId: s.signIn.workspaceId ?? null, role: s.signIn.role ?? null,
      expiresAt: s.signIn.expiresAt ?? null, mcpUrl: s.signIn.mcpUrl ?? null, origin: s.signIn.origin ?? null,
    } : null,
    registration: s.registration?.secret ? {
      participantId: s.registration.participantId ?? null, credential: s.registration.credential ?? null,
      state: s.registration.state ?? null, joinedAt: s.registration.joinedAt ?? null,
    } : null,
    // Session ids, participant ids and states only.
    sessionRegistrations: Object.entries(sessionRegistrations(s)).map(([sessionId, r]) => ({
      sessionId, participantId: r.participantId ?? null, credential: r.credential ?? null, state: r.state ?? null,
      joinedAt: r.joinedAt ?? null, lastUsedAt: r.lastUsedAt ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// One registration per Claude Code session, beside the machine's legacy one.

/** The session registrations held (own entries with a secret only), as a plain object. Never printed. */
export function sessionRegistrations(secrets) {
  const all = secrets?.sessionRegistrations;
  const out = {};
  if (!all || typeof all !== 'object' || Array.isArray(all)) return out;
  for (const id of Object.keys(all)) {
    const r = all[id];
    if (validSessionId(id) && r && typeof r === 'object' && typeof r.secret === 'string') out[id] = r;
  }
  return out;
}

/** The session's own registration (with its secret), or null. */
export function sessionRegistration(secrets, sessionId) {
  if (!validSessionId(sessionId)) return null;
  const all = secrets?.sessionRegistrations;
  if (!all || typeof all !== 'object' || !Object.hasOwn(all, sessionId)) return null;
  const r = all[sessionId];
  return r && typeof r === 'object' && typeof r.secret === 'string' ? r : null;
}

/**
 * The credentials as version 2: `version: 2` and `sessionRegistrations` added when missing. Everything else, the legacy
 * `registration` and its secret above all, is kept exactly as it was. Returns the same object when nothing changes.
 */
export function migrated(secrets) {
  const s = secrets && typeof secrets === 'object' ? secrets : {};
  if (s.version === SECRETS_VERSION && s.sessionRegistrations && typeof s.sessionRegistrations === 'object' && !Array.isArray(s.sessionRegistrations)) return s;
  return { ...s, version: SECRETS_VERSION, sessionRegistrations: sessionRegistrations(s) };
}

/** Writes credentials.json as version 2 when it is an older one (holding the credentials lock). No file, no write. */
export async function migrateSecrets(dir) {
  if (!dir || !fs.existsSync(path.join(dir, 'credentials.json'))) return false;
  let changed = false;
  await updateSecrets(dir, (latest) => {
    if (!Object.keys(latest).length) return undefined;
    const next = migrated(latest);
    if (next === latest) return undefined;
    changed = true;
    return next;
  });
  return changed;
}

/** Sets (value) or removes (null) the session's registration, in a copy of `secrets` (version 2). */
export function withSessionRegistration(secrets, sessionId, value) {
  const base = migrated(secrets);
  if (!validSessionId(sessionId)) return base;
  const regs = { ...sessionRegistrations(base) };
  if (value) regs[sessionId] = value; else delete regs[sessionId];
  return { ...base, sessionRegistrations: regs };
}

/**
 * Drops session registrations not used for 30 days (by lastUsedAt, else joinedAt) from this machine. Nothing is sent to
 * the server: the registration simply has nobody holding its secret any more. Returns how many were dropped.
 */
export async function pruneSessionRegistrations(dir, now = Date.now()) {
  if (!dir) return 0;
  const old = (r) => { const t = Date.parse(r.lastUsedAt ?? r.joinedAt); return !Number.isFinite(t) || now - t > SESSION_REGISTRATION_MAX_AGE_MS; };
  if (!Object.values(sessionRegistrations(readSecrets(dir))).some(old)) return 0;
  let dropped = 0;
  await updateSecrets(dir, (latest) => {
    const keep = {};
    dropped = 0;
    for (const [id, r] of Object.entries(sessionRegistrations(latest))) { if (old(r)) dropped += 1; else keep[id] = r; }
    return dropped ? { ...migrated(latest), sessionRegistrations: keep } : undefined;
  });
  return dropped;
}

/** Notes that the session's registration was used now; at most once per `minGapMs` (a day: enough for the 30-day pruning). */
export async function touchSessionRegistration(dir, sessionId, now = Date.now(), minGapMs = 24 * 3600 * 1000) {
  const r = sessionRegistration(readSecrets(dir), sessionId);
  if (!r || now - (Date.parse(r.lastUsedAt) || 0) < minGapMs) return false;
  await updateSecrets(dir, (latest) => {
    const cur = sessionRegistration(latest, sessionId);
    return cur && cur.secret === r.secret ? withSessionRegistration(latest, sessionId, { ...cur, lastUsedAt: new Date(now).toISOString() }) : undefined;
  });
  return true;
}

/**
 * The MCP address the hooks last saw (from BLACKTOPS_MCP_URL or the plugin option, which only hooks receive). The
 * commands run through the Bash tool, which gets neither option, so they read it here. Not a secret.
 */
export function readAddress(dir) { const a = dir ? readJson(path.join(dir, 'address.json')) : null; return typeof a?.url === 'string' ? a.url : null; }
export function writeAddress(dir, url) {
  if (!dir || !url || readAddress(dir) === url) return;
  try { writeJson(path.join(dir, 'address.json'), { url }); } catch { /* best effort */ }
}

export function readPending(dir) { return dir ? readJson(path.join(dir, 'signin-pending.json')) : null; }
export function writePending(dir, pending) { writeJson(path.join(dir, 'signin-pending.json'), pending); }
export function deletePending(dir) { return remove(path.join(dir, 'signin-pending.json')); }

export function readSignInStatus(dir) { return (dir && readJson(path.join(dir, 'signin-status.json'))) || null; }
export function writeSignInStatus(dir, status) { writeJson(path.join(dir, 'signin-status.json'), { ...status, at: new Date().toISOString() }); }

// ---------------------------------------------------------------------------------------------------------------
// Per-session state. No secret ever goes here.

export const MAX_LAST_ITEMS = 10;

export function defaultSession() {
  return { on: false, workspaceId: null, lastItems: [], blocks: 0, listener: null, generation: 0, notices: {}, ended: false,
    wokenAt: null, wakeWaiting: 0, wakeRepeats: 0, heartbeatAt: null };
}

export function sessionFile(dir, sessionId) {
  if (!dir || !validSessionId(sessionId)) return null;
  return path.join(dir, 'sessions', `${sessionId}.json`);
}

export function readSession(dir, sessionId) {
  const f = sessionFile(dir, sessionId);
  if (!f) return null;
  const s = readJson(f);
  return s && typeof s === 'object' ? { ...defaultSession(), ...s } : null;
}

/** Applies `change(state)` to the session state (created when missing) and writes it. Returns the new state. */
export function updateSession(dir, sessionId, change) {
  const f = sessionFile(dir, sessionId);
  if (!f) return null;
  const current = readSession(dir, sessionId) ?? defaultSession();
  const next = change({ ...current }) ?? current;
  next.updatedAt = new Date().toISOString();
  writeJson(f, next);
  return next;
}

/** Item ids handed to the model, newest last, at most MAX_LAST_ITEMS, only `aib_` ids. */
export function rememberItems(state, ids) {
  const clean = (ids || []).filter((id) => /^aib_[A-Za-z0-9_-]{1,80}$/.test(id));
  const merged = [...(state.lastItems || []).filter((id) => !clean.includes(id)), ...clean];
  return merged.slice(-MAX_LAST_ITEMS);
}

/** Removes session files not touched for a week. Best effort; never throws. */
export function pruneSessions(dir, now = Date.now()) {
  try {
    const d = path.join(dir, 'sessions');
    for (const name of fs.readdirSync(d)) {
      const f = path.join(d, name);
      try { if (now - fs.statSync(f).mtimeMs > SESSION_MAX_AGE_MS) fs.rmSync(f, { force: true }); } catch { /* next */ }
    }
  } catch { /* no folder yet */ }
}

/** Whether coordination is on for a session that has no state yet: BLACKTOPS_COORDINATION=on, otherwise off. */
export function defaultOn(env = process.env) {
  return /^(on|1|true|yes)$/i.test(String(env.BLACKTOPS_COORDINATION || '').trim());
}

export function machineLabel() {
  return String(os.hostname() || 'unknown').replace(/[^A-Za-z0-9 ._\-()@#]/g, '').slice(0, 100) || 'unknown';
}
