// The plugin's calls to Central: the HTTP face of channel_inbox, device-code sign-in and one MCP
// tool call (channel_join). Plain fetch, no dependencies. Never logs a header or a body.
//
// What comes back is reduced to what the plugin acts on, checked and bounded, so a hostile or broken server reply can
// change at most a count, a small set of known kinds or a known state, never the text a hook shows to the model.

import { addressProblem } from './config.mjs';

export const KNOWN_KINDS = ['direct', 'question', 'team-request', 'reply', 'card-assigned', 'claim', 'run-result', 'notice'];

/** A non-negative integer no larger than `max`, or 0. */
export function count(v, max = 1000) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : 0;
}

/** { kind: n } for the known kinds only. */
export function cleanKinds(kinds) {
  const out = {};
  if (kinds && typeof kinds === 'object') for (const k of KNOWN_KINDS) if (count(kinds[k]) > 0) out[k] = count(kinds[k]);
  return out;
}

/**
 * Why Central refused, as one of a fixed set, read from the refusal's code and message. The message itself is never
 * passed on: the plugin says it in its own fixed words (lib/notices.mjs).
 */
export function refusalReason(status, body) {
  if (isRedirect(status)) return 'redirected';
  // The sign-in matched, but its person's access to the workspace changed since it was made: sign in again (a refresh
  // would not help, and is not tried).
  if (status === 401 && body?.error?.code === 'access_changed') return 'access-changed';
  if (status === 401) return 'credential-refused';
  if (status === 402) return 'plan';
  if (status === 429) return 'rate-limited';
  if (status === 403) {
    const m = String(body?.message ?? '').toLowerCase();
    if (m.includes('be-woken')) return 'no-be-woken';
    if (m.includes('waiting for approval')) return 'pending';
    if (m.includes('suspended')) return 'suspended';
    if (m.includes('has ended')) return 'revoked';
    if (m.includes('expired')) return 'expired';
    return 'not-approved';
  }
  if (status >= 500) return 'unavailable';
  return 'error';
}

/** A 3xx answer. The plugin never follows one: every call it makes carries a credential, a device code or a body. */
export function isRedirect(status) { return status >= 300 && status < 400; }

async function postJson(fetchImpl, url, body, headers, timeoutMs, outerSignal) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onOuter = () => ac.abort();
  outerSignal?.addEventListener?.('abort', onOuter);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(headers || {}) },
      body: JSON.stringify(body ?? {}),
      signal: ac.signal,
      redirect: 'manual',
    });
    if (isRedirect(res.status)) { try { await res.body?.cancel?.(); } catch { /* ignore */ } return { status: res.status, json: null }; }
    let json = null;
    const text = await res.text();
    if (text && text.length <= 256 * 1024) { try { json = JSON.parse(text); } catch { /* not JSON */ } }
    return { status: res.status, json };
  } catch (e) {
    return { status: 0, json: null, aborted: ac.signal.aborted, outerAborted: Boolean(outerSignal?.aborted) };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener?.('abort', onOuter);
  }
}

/** The outcomes `POST {mcp}/signout` answers with a 200. */
export const SIGN_OUT_OUTCOMES = ['signed-out', 'registration-ended', 'nothing-to-end'];

/**
 * `POST {mcp}/signout` with the credential being ended: a sign-in is revoked on the server, an MCP key
 * ends only the registration whose secret it sends (never the key). `headers` come from `credentialHeaders`, which is
 * null for an address of another origin: then nothing is sent. Redirects are never followed. Returns
 * { outcome, status, approvalsEnded } where outcome is one of SIGN_OUT_OUTCOMES, 'refused' (401: the server already
 * refuses this credential), 'not-sent', or 'failed'. Never the server's text.
 */
export async function signOutRemote({ url, headers, fetchImpl = globalThis.fetch, timeoutMs = 5000, retryWaitMs = 3000 }) {
  if (!url || !headers) return { outcome: 'not-sent', status: 0, approvalsEnded: 0 };
  let r = await postJson(fetchImpl, url, {}, headers, timeoutMs);
  // The key's per-minute limit (429): the secret is already deleted locally, so this is the only chance. Once, after a
  // short wait (never longer than retryWaitMs).
  if (r.status === 429) {
    await new Promise((res) => setTimeout(res, Math.max(0, retryWaitMs)));
    r = await postJson(fetchImpl, url, {}, headers, timeoutMs);
  }
  if (r.status === 200 && r.json && SIGN_OUT_OUTCOMES.includes(r.json.outcome))
    return { outcome: r.json.outcome, status: 200, approvalsEnded: count(r.json.approvalsEnded) };
  if (r.status === 401) return { outcome: 'refused', status: 401, approvalsEnded: 0 };
  return { outcome: 'failed', status: r.status, approvalsEnded: 0 };
}

/**
 * Ends a sign-in with its REFRESH token, `POST {apiBase}/api/auth/device/revoke`
 * with `{ refresh_token }`, for when no access token works (it expired and Central could not refresh it now: briefly
 * unavailable, a renewal due, a "replaced" grace, no answer). `apiBase` is the API address that issued the sign-in
 * (refresh.mjs refreshBase), never another: the token goes in the body, no access token alongside, no redirect followed.
 * Returns, never with a token or the server's text:
 * - { outcome: 'signed-out', approvalsEnded }: revoked now, its approvals ended;
 * - { outcome: 'ended', reused }: `invalid_grant` (not `replaced`): the sign-in had already ended, or this request ended it
 *   as reuse (`reused`);
 * - { outcome: 'kept', status, reason }: anything else (`replaced` a moment ago, 503 `temporarily_unavailable`, a 404 from an
 *   older server, 5xx, 429, a redirect, no answer): the sign-in may still be live.
 */
export async function revokeWithRefreshToken({ apiBase, refreshToken, fetchImpl = globalThis.fetch, timeoutMs = REFRESH_TIMEOUT_MS }) {
  if (!apiBase || typeof refreshToken !== 'string') return { outcome: 'kept', status: 0, reason: 'not-sent' };
  const r = await postJson(fetchImpl, `${apiBase}/api/auth/device/revoke`, { refresh_token: refreshToken }, {}, timeoutMs);
  const j = r.json || {};
  if (r.status === 200 && j.outcome === 'signed-out') return { outcome: 'signed-out', status: 200, approvalsEnded: count(j.approvals_ended) };
  if (r.status === 400 && j.error === 'invalid_grant' && j.error_reason !== 'replaced') return { outcome: 'ended', status: 400, reused: j.error_reason === 'reused' };
  const reason = r.status === 400 && j.error_reason === 'replaced' ? 'replaced'
    : unavailableWait(r) !== null ? 'temporarily_unavailable'
    : null;
  return { outcome: 'kept', status: r.status, reason };
}

/**
 * One call to `POST {mcp}/inbox` in `peek` or `wait` mode (the plugin never pulls or acknowledges: the model does,
 * through the tool, so the content arrives with Central's wrapping). Returns
 * { ok, waiting, wake, kinds, outcome, reason, status }.
 */
export async function inbox({ url, headers, mode = 'peek', timeoutSeconds, httpTimeoutMs, fetchImpl = globalThis.fetch, signal, retry = true }) {
  const body = mode === 'wait' ? { mode, timeoutSeconds: Math.max(1, Math.min(count(timeoutSeconds) || 50, 210)) } : { mode: 'peek' };
  const timeout = httpTimeoutMs ?? (mode === 'wait' ? (body.timeoutSeconds + 10) * 1000 : 4000);
  let r = await postJson(fetchImpl, url, body, headers, timeout, signal);
  // One retry at most, only for a network failure of a quick call (never for a refusal or a long wait).
  if (r.status === 0 && retry && mode === 'peek' && !r.outerAborted) {
    await new Promise((res) => setTimeout(res, 300));
    r = await postJson(fetchImpl, url, body, headers, timeout, signal);
  }
  if (r.status === 200 && r.json && typeof r.json === 'object') {
    const outcome = r.json.outcome === 'wake' ? 'wake' : (r.json.outcome === 'timeout' ? 'timeout' : null);
    return { ok: true, status: 200, waiting: count(r.json.waiting), wake: count(r.json.wake), kinds: cleanKinds(r.json.kinds), outcome, reason: null };
  }
  return { ok: false, status: r.status, waiting: 0, wake: 0, kinds: {}, outcome: null, reason: r.status === 0 ? (r.outerAborted ? 'aborted' : 'unreachable') : refusalReason(r.status, r.json) };
}

// ---------------------------------------------------------------------------------------------------------------
// Device-code sign-in.

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const USER_CODE = /^[A-Z]{4}-[A-Z]{4}$/;

/** The most the plugin waits before asking again after Central was briefly unavailable. */
export const UNAVAILABLE_MAX_WAIT_S = 30;

/**
 * Central answers 503 `{ error: "temporarily_unavailable", retry_after }` to a refresh, a renewal start or a
 * renewal poll when it briefly cannot read the org's settings; nothing was consumed. Returns the seconds to wait (its
 * retry_after, 1 to UNAVAILABLE_MAX_WAIT_S, 30 when absent), or null for any other answer.
 */
export function unavailableWait(r) {
  if (r?.status !== 503 || r.json?.error !== 'temporarily_unavailable') return null;
  return Math.min(Math.max(Number.parseInt(r.json?.retry_after, 10) || UNAVAILABLE_MAX_WAIT_S, 1), UNAVAILABLE_MAX_WAIT_S);
}

/**
 * Starts a sign-in. Returns { ok, deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval, renew }
 * or { ok:false, error }.
 * With `refreshToken` it starts a RENEWAL of that sign-in instead (`renew: true`, the refresh token proving
 * possession; sent in the body to the issuing API only, never printed). The poll of a renewal answers the same sign-in id
 * with new tokens. A refused refresh token answers `invalid_grant`: the sign-in has ended.
 */
export async function deviceStart({ apiBase, workspaceId, machineLabel, refreshToken = null, fetchImpl = globalThis.fetch }) {
  // No workspace id: the person chooses the workspace when confirming in the browser.
  const body = workspaceId ? { workspace_id: workspaceId, client_kind: 'claude-code', machine_label: machineLabel } : { client_kind: 'claude-code', machine_label: machineLabel };
  if (refreshToken) { body.renew = true; body.refresh_token = refreshToken; }
  const r = await postJson(fetchImpl, `${apiBase}/api/auth/device/code`, body, {}, 10000);
  const j = r.json || {};
  if (r.status === 200 && typeof j.device_code === 'string' && USER_CODE.test(String(j.user_code))) {
    return {
      ok: true,
      deviceCode: j.device_code,
      userCode: j.user_code,
      verificationUri: safePageUrl(j.verification_uri),
      verificationUriComplete: safePageUrl(j.verification_uri_complete),
      expiresIn: Math.min(count(j.expires_in) || 600, 1800),
      interval: Math.min(Math.max(count(j.interval) || 5, 1), 60),
      // A server that does not know renewals answers a first sign-in: the poller then treats it as one.
      renew: Boolean(refreshToken) && j.renew === true,
    };
  }
  const wait = unavailableWait(r);
  if (wait !== null) return { ok: false, error: 'temporarily_unavailable', retryAfter: wait };
  // A renewal start answers a refresh token replaced a moment ago as a refresh does: nothing
  // ended. Never 'invalid_grant' here, which every caller reads as "the sign-in has ended" and deletes it.
  if (r.status === 400 && j.error === 'invalid_grant' && j.error_reason === 'replaced') return { ok: false, error: 'replaced', retryAfter: Math.min(Math.max(Number.parseInt(j.retry_after, 10) || 30, 1), 60) };
  const error = r.status === 0 ? 'unreachable' : isRedirect(r.status) ? 'redirected' : (r.status === 429 ? 'rate_limited' : (typeof j.error === 'string' && /^[a-z_]{1,40}$/.test(j.error) ? j.error : `http_${r.status}`));
  return { ok: false, error };
}

/**
 * One poll. Returns { state: 'pending'|'slow_down'|'denied'|'expired'|'invalid'|'unavailable'|'error'|'done', interval?,
 * token?, retryAfter? } ('unavailable': Central was briefly unavailable; poll again after retryAfter seconds).
 * `token` (state done) holds the credential: store it, never print it.
 */
export async function devicePoll({ apiBase, deviceCode, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const r = await postJson(fetchImpl, `${apiBase}/api/auth/device/token`, { grant_type: DEVICE_GRANT, device_code: deviceCode }, {}, 10000);
  const j = r.json || {};
  const token = r.status === 200 ? tokenOf(j, now) : null;
  if (token) return { state: 'done', token };
  if (r.status === 400) {
    switch (j.error) {
      case 'authorization_pending': return { state: 'pending', interval: count(j.interval) || null };
      case 'slow_down': return { state: 'slow_down', interval: count(j.interval) || null };
      case 'access_denied': return { state: 'denied' };
      case 'expired_token': return { state: 'expired' };
      case 'invalid_grant': return { state: 'invalid' };
      default: return { state: 'error' };
    }
  }
  const wait = unavailableWait(r);
  if (wait !== null) return { state: 'unavailable', retryAfter: wait };
  return { state: 'error', status: r.status };
}

const TOKEN_SHAPE = /^bto_(signin|at|rt)_[0-9a-f]{24}_[0-9a-f]{64}$/;

/**
 * The sign-in a 200 of the token route holds, or null when it is not one. An access token (bto_at_) and
 * a refresh token (bto_rt_), with `accessExpiresAt` counted on this machine's clock from `expires_in` (so a clock that is
 * off does not matter) and `expiresAt` the sign-in's own end. Before: one credential (bto_signin_) and no refresh token.
 */
function tokenOf(j, now) {
  const access = typeof j.access_token === 'string' && TOKEN_SHAPE.test(j.access_token) ? j.access_token : null;
  if (!access || access.startsWith('bto_rt_')) return null;
  const pair = access.startsWith('bto_at_');
  const refresh = pair && typeof j.refresh_token === 'string' && TOKEN_SHAPE.test(j.refresh_token) && j.refresh_token.startsWith('bto_rt_') ? j.refresh_token : null;
  if (pair && !refresh) return null;
  const seconds = count(j.expires_in, 90 * 86400);
  return {
    credential: access,
    ...(refresh ? { refreshToken: refresh, accessExpiresAt: new Date(now() + seconds * 1000).toISOString() } : {}),
    signInId: idOrNull(j.sign_in_id), workspaceId: idOrNull(j.workspace_id),
    role: /^mcp\.[a-z]+$/.test(String(j.role)) ? j.role : null,
    expiresAt: isoOrNull(refresh ? j.sign_in_expires_at : j.expires_at), mcpUrl: safeHttpUrl(j.mcp_url),
    // By when the person must confirm this sign-in again in the browser (null when Central does not say).
    reauthorizeBy: isoOrNull(j.reauthorize_by),
  };
}

/**
 * How long a refresh may take before the plugin gives up on its answer. A refresh whose answer is lost ends the
 * sign-in as reuse on the next attempt, so this is generous (Central bounds its own work to a few seconds). It stays under
 * the 30 s point at which another process takes the refresh lock over (store.SECRETS_LOCK_STALE_MS).
 */
export const REFRESH_TIMEOUT_MS = 20000;

/**
 * Exchanges a refresh token for a new pair: { state: 'done', token } (store it, never print it), 'replaced'
 * (with retryAfter), 'reauthorize' (the person must confirm the sign-in again in the browser; the
 * refresh token is NOT consumed by that refusal and proves possession for the renewal; with reauthorizeBy), 'invalid'
 * (Central refused it: the sign-in has ended; `reused` when this very request ended it because the token was used twice,
 * `accessLost` when it ended it because its person's access changed),
 * 'unavailable' (Central briefly could not decide; nothing consumed, ask again after retryAfter
 * seconds) or 'error' (no answer, a redirect, a 5xx or 429: try again later).
 */
export async function deviceRefresh({ apiBase, refreshToken, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const r = await postJson(fetchImpl, `${apiBase}/api/auth/device/token`, { grant_type: 'refresh_token', refresh_token: refreshToken }, {}, REFRESH_TIMEOUT_MS);
  const j = r.json || {};
  const token = r.status === 200 ? tokenOf(j, now) : null;
  if (token?.refreshToken) return { state: 'done', token };
  // The token was replaced a moment ago (by this machine's lost answer, or by a copy). retry_after: when the
  // grace ends; presenting it again then ends the sign-in on Central.
  if (r.status === 400 && j.error === 'invalid_grant' && j.error_reason === 'replaced') {
    return { state: 'replaced', retryAfter: Math.min(Math.max(Number.parseInt(j.retry_after, 10) || 30, 1), 60) };
  }
  if (r.status === 400 && j.error === 'invalid_grant' && j.error_reason === 'reauthorize_required') return { state: 'reauthorize', reauthorizeBy: isoOrNull(j.reauthorize_by) };
  // `access_lost` when this very request ended the sign-in because its person's access changed.
  if (r.status === 400 && (j.error === 'invalid_grant' || j.error === 'unsupported_grant_type')) return { state: 'invalid', reused: j.error_reason === 'reused', accessLost: j.error_reason === 'access_lost' };
  const wait = unavailableWait(r);
  if (wait !== null) return { state: 'unavailable', retryAfter: wait };
  return { state: 'error', status: r.status };
}

/** The wait before the next poll, in seconds: the server's interval, grown by 5 on slow_down (RFC 8628), at most 60. */
export function nextInterval(current, poll) {
  let next = current;
  if (poll.state === 'slow_down') next = Math.max(poll.interval || 0, current + 5);
  else if (poll.interval) next = poll.interval;
  return Math.min(Math.max(next, 1), 60);
}

function safeHttpUrl(v) {
  try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null; } catch { return null; }
}
/** An address the person is asked to open: https, or http to this machine, with no user name; otherwise null. */
export function safePageUrl(v) {
  const u = safeHttpUrl(v);
  return u && !addressProblem(u) ? u : null;
}
function idOrNull(v) { return /^[A-Za-z0-9_-]{1,80}$/.test(String(v ?? '')) ? String(v) : null; }
export function isoOrNull(v) { return Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null; }

// ---------------------------------------------------------------------------------------------------------------
// One MCP tool call over Streamable HTTP (initialize, initialized, tools/call, DELETE). Only the plugin's own commands
// use it (channel_join and whoami for the status), so the registration secret never passes through the model.

export async function mcpCallTool({ url, headers, tool, args = {}, fetchImpl = globalThis.fetch, timeoutMs = 15000, totalMs = null }) {
  let sessionId = null;
  let version = '2025-06-18';
  let nextId = 1;
  // `totalMs` bounds the whole exchange (a hook calls this inside its own timeout); each request gets
  // what is left, at most `timeoutMs`.
  const deadline = Number.isFinite(totalMs) && totalMs > 0 ? Date.now() + totalMs : null;
  const budget = () => (deadline === null ? timeoutMs : Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
  const send = async (message, expectReply) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budget());
    try {
      const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers };
      if (sessionId) h['Mcp-Session-Id'] = sessionId;
      if (sessionId) h['MCP-Protocol-Version'] = version;
      const res = await fetchImpl(url, { method: 'POST', headers: h, body: JSON.stringify(message), signal: ac.signal, redirect: 'manual' });
      if (isRedirect(res.status)) { try { await res.body?.cancel?.(); } catch { /* ignore */ } return { status: res.status, reply: null }; }
      const sid = res.headers.get('mcp-session-id');
      if (sid) sessionId = sid;
      const text = await res.text();
      if (!res.ok && res.status !== 202) {
        // A refusal's JSON body is read only for its code (refusalReason); its text is never passed on.
        let body = null;
        if (text && text.length <= 64 * 1024) { try { body = JSON.parse(text); } catch { /* not JSON */ } }
        return { status: res.status, reply: null, body };
      }
      if (!expectReply) return { status: res.status, reply: null };
      return { status: res.status, reply: parseReply(text, res.headers.get('content-type'), message.id) };
    } catch {
      return { status: 0, reply: null };
    } finally { clearTimeout(timer); }
  };
  const init = await send({ jsonrpc: '2.0', id: nextId++, method: 'initialize',
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'blacktops-claude-code-plugin', version: '0.7.0' } } }, true);
  if (!init.reply?.result) return { ok: false, status: init.status, reason: init.status ? refusalReason(init.status, init.body) : 'unreachable' };
  version = init.reply.result.protocolVersion || version;
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
  const call = await send({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: tool, arguments: args } }, true);
  if (sessionId) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(budget(), 3000));
    try { const d = await fetchImpl(url, { method: 'DELETE', headers: { ...headers, 'Mcp-Session-Id': sessionId }, redirect: 'manual', signal: ac.signal }); await d.body?.cancel?.(); } catch { /* best effort */ } finally { clearTimeout(timer); }
  }
  const result = call.reply?.result;
  if (!result) return { ok: false, status: call.status, reason: call.status ? refusalReason(call.status, call.body) : 'unreachable' };
  const text = (result.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  let json = result.structuredContent ?? null;
  if (!json) { try { json = JSON.parse(text); } catch { json = null; } }
  const err = json && (json.error && typeof json.error === 'object' ? json.error : (typeof json.code === 'string' && typeof json.message === 'string' ? json : null));
  if (result.isError || err) return { ok: false, status: 200, code: typeof err?.code === 'string' ? err.code : null, reason: refusalReason(403, err) , json: null };
  return { ok: true, status: 200, json };
}

function parseReply(text, contentType, id) {
  if (!text) return null;
  if (String(contentType || '').toLowerCase().includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { const m = JSON.parse(data); if (m && m.id === id) return m; } catch { /* next */ }
    }
    return null;
  }
  try { const b = JSON.parse(text); return (Array.isArray(b) ? b : [b]).find((m) => m && m.id === id) ?? null; } catch { return null; }
}
