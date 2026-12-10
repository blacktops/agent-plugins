// A device sign-in's access token lasts 15 minutes; the plugin refreshes it by itself with the refresh
// token (both kept only in credentials.json, never printed or logged). Every caller that is about to send the sign-in
// (the MCP headers helper, each hook, each command) calls `freshSignIn` first:
//
// - a legacy sign-in (one bto_signin_ credential, no refresh token) is returned as it is;
// - an access token with more than a minute left is returned as it is;
// - otherwise one process at a time (a lock file in the data folder) asks Central for a new pair, at the API address the
//   sign-in was issued by and nowhere else, and stores it. A process that finds a newer pair once it holds the lock uses
//   that one: two processes never present the same refresh token (a second presentation ends the sign-in on Central);
// - Central refuses the refresh token (the sign-in was revoked, ended, or is no longer allowed): the sign-in is removed
//   from this machine, with a registration bound to it, and the person is told once to sign in again;
// - Central did not answer: nothing changes; the next call tries again.
// - Central was briefly unavailable (503 temporarily_unavailable, nothing consumed): the sign-in and its tokens are
//   kept and the refresh token is presented again only after retry_after (at most 30 s, `retryRefreshAt`). Never an end.
// - Central says the token was REPLACED a moment ago and no newer pair is stored here: someone else holds the
//   newer pair (a copy of this file, or this machine's refresh whose answer was lost). The plugin keeps its token, waits out
//   the grace (`presentAgainAt`, from retry_after; no process blocks on it) and presents it once more: Central then ends the
//   sign-in as reuse, which also ends the copy. The person is told it was ended because its refresh token was used elsewhere
//   only when Central says so for that request (error_reason "reused"); any other end gets the plain notice.
// - A plain invalid_grant is also what Central answers for a refresh token a RENEWAL replaced. Every decision is
//   taken holding the credentials lock, and the renewal poller stores its answer in the same lock as its poll
//   (blacktops.mjs signInWait), so the stored tokens are re-read first: a newer pair there means the sign-in goes on with
//   it, and the sign-in ends here only when the store holds nothing newer.
// - Central says the person must confirm the sign-in again (error_reason "reauthorize_required"). The sign-in and
//   its refresh token are KEPT (the token proves possession for the renewal). A refresh runs in processes with nobody at
//   the keyboard (the MCP headers helper, the idle listener, the Stop check), so it never starts a renewal and never opens a
//   browser: it records that one is due and leaves a notice for the next prompt. The browser opens only on a person's own
//   action: /bt sign-in (renewNow), or the prompt hook when the person submits a prompt (renewIfDue), at most once
//   per renewal code and at most one automatic renewal per AUTO_RENEWAL_GAP_MS. The refresh token is presented again at
//   most every REAUTHORIZE_RECHECK_MS meanwhile. Every successful refresh keeps `reauthorize_by` as `reauthorizeBy`, so
//   the hooks can ask the person a day ahead.
import { addressProblem, sameOrigin, apiBase as apiBaseOf, ACCESS_PREFIX, REFRESH_PREFIX } from './config.mjs';
import { deviceRefresh } from './central.mjs';
import { beginRenewal, livePending } from './renew.mjs';
import { renewalNotice, REAUTHORIZE_REQUIRED_NOTICE, ACCESS_CHANGED_NOTICE } from './notices.mjs';
import * as store from './store.mjs';

/** Refresh when the access token has less than this left. */
export const REFRESH_SKEW_MS = 60000;
/** A lock older than this is left over from a process that died. */
export const LOCK_STALE_MS = store.SECRETS_LOCK_STALE_MS;
/** Told "reauthorize_required", the refresh token is presented again at most this often until the renewal ends. */
export const REAUTHORIZE_RECHECK_MS = 5 * 60000;
/** The prompt hook starts a renewal by itself at most this often (each one opens a browser page). */
export const AUTO_RENEWAL_GAP_MS = 30 * 60000;
/** The person is asked ahead from this long before `reauthorizeBy` (Central's ReauthorizeWarnHours, 24). */
export const REAUTHORIZE_WARN_MS = 24 * 3600 * 1000;

const RENEWAL_FIELDS = ['presentAgainAt', 'replacedAt', 'reauthorizeRequiredAt', 'autoRenewalAt', 'retryRefreshAt', 'renewRetryAt'];
/** The stored sign-in without the bookkeeping of a refresh that was replaced or a renewal that was due. */
export function withoutRenewalState(signIn) {
  const out = { ...signIn };
  for (const k of RENEWAL_FIELDS) delete out[k];
  return out;
}

export const ENDED_NOTICE = 'Blacktops: the sign-in on this machine has ended (it was signed out or revoked, or its person no longer has the access it was given), so nothing more is sent with it. Run /bt sign-in <workspace id> to sign in again.';
/** Said instead when the sign-in ended after this machine was told its refresh token had been replaced. */
export const REUSED_NOTICE = 'Blacktops: the sign-in on this machine was ended because its refresh token was also used somewhere else (a copy of this machine\'s Blacktops credentials, or a refresh whose answer was lost). Nothing more is sent with it. If you did not expect this, check who can read this machine\'s plugin data. Run /bt sign-in <workspace id> to sign in again.';

/** Whether a stored sign-in is an access and refresh pair rather than a legacy credential. */
export function isPair(signIn) {
  return typeof signIn?.credential === 'string' && signIn.credential.startsWith(ACCESS_PREFIX)
    && typeof signIn?.refreshToken === 'string' && signIn.refreshToken.startsWith(REFRESH_PREFIX);
}

/** Whether a pair's access token is within `skewMs` of its end (or its end is unknown). */
export function needsRefresh(signIn, now = Date.now(), skewMs = REFRESH_SKEW_MS) {
  if (!isPair(signIn)) return false;
  // Central was briefly unavailable; asked again only after its retry_after.
  if (signIn.retryRefreshAt && now < Date.parse(signIn.retryRefreshAt)) return false;
  // Told "replaced": the token is presented again once the grace is over, whatever the access token's end.
  if (signIn.presentAgainAt) return now >= Date.parse(signIn.presentAgainAt);
  // Told the person must confirm again: presented again only after the recheck interval, whatever the access token.
  if (signIn.reauthorizeRequiredAt) return now >= Date.parse(signIn.reauthorizeRequiredAt) + REAUTHORIZE_RECHECK_MS;
  const end = Date.parse(signIn.accessExpiresAt);
  return !Number.isFinite(end) || now >= end - skewMs;
}

/** The API address a sign-in refreshes at: the one it was issued by, else derived from its MCP address; only on its own origin. */
export function refreshBase(signIn) {
  const base = signIn?.apiBase || apiBaseOf(signIn?.mcpUrl, {});
  if (!base || addressProblem(base) || !signIn?.origin || !sameOrigin(base, signIn.origin)) return null;
  return base;
}


/**
 * The stored sign-in, refreshed first when its access token is (nearly) over or `force` is set. Returns the sign-in
 * record to use, or null when there is none (or it just ended). Never throws, never prints.
 * `force`: the caller's call was refused with this access token (401); refresh unless another process already did.
 * Never starts a renewal or a browser (any process calls this, with or without a person there); see renewIfDue.
 */
export async function freshSignIn(dir, { fetchImpl = globalThis.fetch, force = false, now = () => Date.now() } = {}) {
  try {
    if (!dir) return null;
    const seen = store.readSecrets(dir).signIn ?? null;
    if (!isPair(seen)) return seen;
    if (!force && !needsRefresh(seen, now())) return seen;
    const r = await store.withSecretsLock(dir, async () => {
      const secrets = store.readSecrets(dir);
      const s = secrets.signIn ?? null;
      if (!isPair(s)) return s;
      // Another process refreshed while this one waited: use its pair.
      if (s.refreshToken !== seen.refreshToken && !needsRefresh(s, now())) return s;
      // Central was briefly unavailable; not before its retry_after, even after a 401.
      if (s.retryRefreshAt && now() < Date.parse(s.retryRefreshAt)) return s;
      // Told "replaced" and the grace is not over: wait (the access token may still work until then).
      if (s.presentAgainAt && now() < Date.parse(s.presentAgainAt)) return s;
      // A renewal is due; the refresh token is presented again only after the recheck interval, even after a 401.
      if (s.reauthorizeRequiredAt && now() < Date.parse(s.reauthorizeRequiredAt) + REAUTHORIZE_RECHECK_MS) return s;
      const base = refreshBase(s);
      if (!base) return s;
      const res = await deviceRefresh({ apiBase: base, refreshToken: s.refreshToken, fetchImpl, now });
      if (res.state === 'done') {
        const t = res.token;
        const latest = store.readSecrets(dir);
        if (latest.signIn?.signInId !== s.signInId) return latest.signIn ?? null; // signed out or replaced meanwhile
        const next = {
          ...withoutRenewalState(s),
          credential: t.credential, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt,
          expiresAt: t.expiresAt ?? s.expiresAt, role: t.role ?? s.role, refreshedAt: new Date(now()).toISOString(),
          reauthorizeBy: t.reauthorizeBy ?? null,
        };
        store.writeSecrets(dir, { ...latest, signIn: next });
        return next;
      }
      if (res.state === 'reauthorize') {
        // Keep the sign-in and its refresh token, record that a renewal is due, and leave a notice for the next
        // prompt (unless a renewal of this sign-in already waits, or the notice is already there). No renewal, no browser.
        const latest = store.readSecrets(dir);
        if (latest.signIn?.refreshToken !== s.refreshToken) return latest.signIn ?? null;
        const next = { ...s, reauthorizeRequiredAt: new Date(now()).toISOString(), reauthorizeBy: res.reauthorizeBy ?? s.reauthorizeBy ?? null };
        store.writeSecrets(dir, { ...latest, signIn: next });
        if (!renewalWaits(dir, s, now()) && store.readSignInStatus(dir)?.state !== 'reauthorize-required') {
          store.writeSignInStatus(dir, { state: 'reauthorize-required', workspaceId: s.workspaceId ?? null, notice: REAUTHORIZE_REQUIRED_NOTICE });
        }
        return next;
      }
      if (res.state === 'unavailable') {
        // Nothing was consumed; keep everything and ask again after retry_after.
        const latest = store.readSecrets(dir);
        if (latest.signIn?.refreshToken !== s.refreshToken) return latest.signIn ?? null;
        const next = { ...s, retryRefreshAt: new Date(now() + res.retryAfter * 1000).toISOString() };
        store.writeSecrets(dir, { ...latest, signIn: next });
        return next;
      }
      // A plain refusal. Also what Central answers for a token a renewal replaced; endHere re-reads the store
      // and goes on with a newer pair when one is there.
      if (res.state === 'invalid') return endHere(dir, s, res.reused, res.accessLost);
      if (res.state === 'replaced') {
        // A newer pair stored here (another process of this machine) is used. Otherwise someone else has the newer
        // pair: keep this token and present it again once Central's grace is over, so Central ends the sign-in as reuse.
        const latest = store.readSecrets(dir);
        if (latest.signIn?.refreshToken !== s.refreshToken) return latest.signIn ?? null;
        const next = { ...s, replacedAt: new Date(now()).toISOString(), presentAgainAt: new Date(now() + (res.retryAfter + 1) * 1000).toISOString() };
        store.writeSecrets(dir, { ...latest, signIn: next });
        return next;
      }
      // Central did not answer: keep it, try again on the next call. If Central had rotated and the answer was lost, that call
      // is told "replaced" and recovers as above; nothing is remembered here (an attempt that never reached Central is not a
      // lost answer).
      return s;
    }, { now });
    return r.locked ? r.value : (store.readSecrets(dir).signIn ?? null);
  } catch {
    try { return store.readSecrets(dir).signIn ?? null; } catch { return null; }
  }
}

/** Whether a renewal of `s` waits for its person's confirmation (its code has not expired). */
function renewalWaits(dir, s, now) {
  const p = livePending(dir, now);
  return Boolean(p?.renew && p.renewsSignInId && p.renewsSignInId === s.signInId);
}

/**
 * Central refused the refresh token: the sign-in has ended. It is removed from this machine with a registration bound to it,
 * and the person is told once. Called holding the credentials lock. Returns what is stored now (null when it was this one).
 */
function endHere(dir, s, reused, accessLost = false) {
  const latest = store.readSecrets(dir);
  // Another process renewed (or refreshed) first and stored a newer pair: the sign-in goes on with that one.
  if (latest.signIn?.refreshToken !== s.refreshToken) return latest.signIn ?? null;
  const reg = latest.registration;
  const boundHere = (r) => r?.credential?.kind === 'sign-in' && r.credential?.id === s.signInId;
  const keepReg = reg && !boundHere(reg);
  // The sessions' registrations made with this sign-in end with it too; others are kept.
  const sessions = Object.fromEntries(Object.entries(store.sessionRegistrations(latest)).filter(([, r]) => !boundHere(r)));
  const next = keepReg ? { registration: reg } : {};
  if (Object.keys(sessions).length) Object.assign(next, { version: store.SECRETS_VERSION, sessionRegistrations: sessions });
  store.writeSecrets(dir, next);
  // A renewal of this sign-in that was waiting can no longer finish.
  const p = store.readPending(dir);
  if (p?.renew && p.renewsSignInId && p.renewsSignInId === s.signInId) store.deletePending(dir);
  // The copy warning only when Central says this request ended it as reuse (a revoke or an expiry is not).
  // Ended because the person's access changed (a client idle past its 15 minutes meets that here, not at /mcp): the same
  // plain notice as the access_changed refusal.
  if (accessLost) {
    store.writeSignInStatus(dir, { state: 'ended', reason: 'access-changed', workspaceId: s.workspaceId ?? null, notice: ACCESS_CHANGED_NOTICE });
    return null;
  }
  store.writeSignInStatus(dir, { state: 'ended', workspaceId: s.workspaceId ?? null, notice: reused ? REUSED_NOTICE : ENDED_NOTICE });
  return null;
}

/**
 * The prompt hook's half of a renewal. The person just submitted a prompt, so they are at the keyboard: when a
 * refresh (in any process) was refused with reauthorize_required and no renewal of this sign-in waits, start one now. It
 * opens the browser at the new code's link (beginRenewal), the only time that code is ever opened. At most one every
 * AUTO_RENEWAL_GAP_MS, so a person who leaves the page unconfirmed is not sent a new one at every prompt.
 * Returns { started: true, opened } or { started: false, why } (why: 'not-due', 'waiting', 'recent', 'not-renewable',
 * 'ended', 'busy' or a start error). Never throws, never prints. deps: fetchImpl, env, spawnImpl, noSpawn, now, platform.
 */
export async function renewIfDue(dir, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  try {
    if (!dir || !store.readSecrets(dir).signIn?.reauthorizeRequiredAt) return { started: false, why: 'not-due' };
    const r = await store.withSecretsLock(dir, async () => {
      const latest = store.readSecrets(dir);
      const s = latest.signIn ?? null;
      if (!isPair(s) || !s.reauthorizeRequiredAt) return { started: false, why: 'not-due' };
      if (livePending(dir, now())) return { started: false, why: 'waiting' };
      if (s.autoRenewalAt && now() - Date.parse(s.autoRenewalAt) < AUTO_RENEWAL_GAP_MS) return { started: false, why: 'recent' };
      if (s.renewRetryAt && now() < Date.parse(s.renewRetryAt)) return { started: false, why: 'retry-later' };
      const base = refreshBase(s);
      if (!base) return { started: false, why: 'not-renewable' };
      const next = { ...s, autoRenewalAt: new Date(now()).toISOString() };
      store.writeSecrets(dir, { ...latest, signIn: next });
      const b = await beginRenewal(dir, next, base, { fetchImpl: deps.fetchImpl, env: deps.env, spawnImpl: deps.spawnImpl, noSpawn: deps.noSpawn, now, platform: deps.platform });
      if (b.ok) {
        store.writeSignInStatus(dir, { state: 'renewing', workspaceId: s.workspaceId ?? null, notice: renewalNotice({ link: b.link, userCode: b.start.userCode, machine: store.machineLabel(), opened: b.opened }) });
        return { started: true, opened: b.opened };
      }
      if (b.error === 'invalid_grant') { endHere(dir, next, false); return { started: false, why: 'ended' }; }
      if (b.error === 'temporarily_unavailable') {
        // Central was briefly unavailable; nothing was consumed. The next prompt after retry_after tries again
        // (this attempt does not count against the gap), and the notice already waiting stays.
        const { autoRenewalAt: _tried, ...rest } = next;
        const kept = { ...rest, ...(s.autoRenewalAt ? { autoRenewalAt: s.autoRenewalAt } : {}), renewRetryAt: new Date(now() + b.retryAfter * 1000).toISOString() };
        store.writeSecrets(dir, { ...store.readSecrets(dir), signIn: kept });
        return { started: false, why: b.error };
      }
      store.writeSignInStatus(dir, { state: 'reauthorize-required', workspaceId: s.workspaceId ?? null, notice: REAUTHORIZE_REQUIRED_NOTICE });
      return { started: false, why: b.error };
    }, { now });
    return r.locked ? r.value : { started: false, why: 'busy' };
  } catch {
    return { started: false, why: 'error' };
  }
}

/**
 * Starts the renewal of the stored sign-in now (the person ran /bt sign-in on a live sign-in), holding
 * the credentials lock. Returns { ok: true, start, opened, link, signIn } or { ok: false, error } where error is
 * 'not-renewable' (no access and refresh pair, or no API address it may be sent to), 'busy' (the lock), 'invalid_grant'
 * (Central refused the refresh token: the sign-in has ended and was removed here) or a start error.
 */
export async function renewNow(dir, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const r = await store.withSecretsLock(dir, async () => {
    const s = store.readSecrets(dir).signIn ?? null;
    const base = isPair(s) ? refreshBase(s) : null;
    if (!base) return { ok: false, error: 'not-renewable' };
    const b = await beginRenewal(dir, s, base, { ...deps, now });
    if (b.ok) return { ...b, signIn: s };
    if (b.error === 'invalid_grant') endHere(dir, s, false);
    return b;
  }, { now });
  return r.locked ? r.value : { ok: false, error: 'busy' };
}
