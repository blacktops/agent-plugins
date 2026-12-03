// Blacktops plugin configuration, read from the hook's environment and the plugin's data folder. Pure functions, so
// plain Node tests cover them.
//
// The address (the plugin's MCP entry uses the same order):
//   1. BLACKTOPS_MCP_URL, an environment variable the person sets;
//   2. the plugin option `url` (Claude Code exports it to hooks as CLAUDE_PLUGIN_OPTION_URL).
// The credential, first match wins (the MCP entry's headersHelper applies the same order, see mcp-headers.mjs):
//   1. a device-code sign-in stored by `/blacktops:sign-in` in the plugin's data folder;
//   2. BLACKTOPS_MCP_KEY, an environment variable;
//   3. the plugin option `api_key` (sensitive; exported to hooks as CLAUDE_PLUGIN_OPTION_API_KEY).
// A credential value is never returned to a caller that prints: `readConfig` gives only whether one is set and where
// from; `credentialHeaders` gives the value for a request header and nothing else.
//
// Binding: a stored sign-in and a stored registration secret carry the origin (scheme, host, port) they
// were issued for, and go only to that origin. For any other address they are not sent, and the person is told to sign
// in again for the new address. A record with no origin (plugin 0.2.0) is never sent.
// Transport: nothing is sent over plain http except to this machine, decided on the parsed address
// (`localhost`, an IPv4 literal in 127.0.0.0/8, or `::1`), and never to an address with a user name or password.
import crypto from 'node:crypto';
import net from 'node:net';

export const MIN_NODE_MAJOR = 20;
export const KEY_PREFIX = 'bto_mcp_';
export const SIGNIN_PREFIX = 'bto_signin_';
// A sign-in issued since then is a 15-minute access token and a refresh token (lib/refresh.mjs).
export const ACCESS_PREFIX = 'bto_at_';
export const REFRESH_PREFIX = 'bto_rt_';

/** Whether a value is a sign-in bearer: a legacy credential (bto_signin_) or an access token (bto_at_). */
export function isSignInToken(v) {
  return typeof v === 'string' && (v.startsWith(SIGNIN_PREFIX) || v.startsWith(ACCESS_PREFIX));
}
export const REGISTRATION_HEADER = 'X-BlackTops-Registration';

/** The first non-blank value among the named variables, with the name it came from. */
function pick(env, names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim() !== '') return { value: value.trim(), from: name };
  }
  return { value: null, from: null };
}

/** The key from the environment or the plugin option (not the sign-in). */
export function keyFrom(env) {
  return pick(env, ['BLACKTOPS_MCP_KEY', 'CLAUDE_PLUGIN_OPTION_API_KEY']);
}

/** A short, one-way fingerprint of a key, so a stored registration can say which key it belongs to. Not reversible. */
export function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * Reads the configuration without exposing a credential. `secrets` is what lib/store.mjs `readSecrets` returned.
 * Returns { url, urlFrom, keySet, keyFrom, signedIn, credentialKind, problems: string[], warnings: string[] }.
 */
export function readConfig(env, secrets = {}) {
  const url = pick(env, ['BLACKTOPS_MCP_URL', 'CLAUDE_PLUGIN_OPTION_URL']);
  const key = keyFrom(env);
  const stored = isSignInToken(secrets?.signIn?.credential);
  const problems = [];
  const warnings = [];

  if (!url.value) {
    problems.push('no MCP address is set');
  } else {
    const why = addressProblem(url.value);
    if (why) problems.push(`the MCP address from ${url.from} ${why}`);
  }
  const addressOk = Boolean(url.value) && problems.length === 0;
  const signedIn = stored && addressOk && signInFor(secrets, url.value) !== null;
  const signedInElsewhere = stored && addressOk && !signedIn;

  if (!signedIn) {
    if (!key.value) {
      problems.push(signedInElsewhere
        ? `this machine is signed in to ${describeOrigin(secrets.signIn.origin)}, not to ${describeHost(url.value)}, so nothing is sent there: run /blacktops:sign-in <workspace id> again for this address`
        : 'no MCP key is set and this machine is not signed in');
    } else if (!key.value.startsWith(KEY_PREFIX)) {
      problems.push(`the MCP key from ${key.from} does not look like a Blacktops MCP key (it should start with ${KEY_PREFIX})`);
    } else if (signedInElsewhere) {
      warnings.push(`the sign-in on this machine is for ${describeOrigin(secrets.signIn.origin)}, so for ${describeHost(url.value)} the MCP key is used`);
    }
  }

  return {
    url: addressOk ? url.value : null,
    urlFrom: url.from,
    keySet: Boolean(key.value),
    keyFrom: key.from,
    signedIn,
    signedInElsewhere,
    credentialKind: signedIn ? 'sign-in' : (key.value ? 'key' : null),
    problems,
    warnings,
  };
}

/**
 * Why an address may not receive a credential, or null when it may: it must parse as http(s), carry no user name or
 * password, and use https unless the host is this machine. Every check runs for every address.
 */
export function addressProblem(value) {
  let parsed = null;
  try { parsed = new URL(String(value)); } catch { /* reported below */ }
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return 'is not an http(s) address';
  if (parsed.username || parsed.password) return 'must not carry a user name or password';
  if (parsed.protocol === 'http:' && !isLoopback(parsed.hostname)) return 'uses http:// to a host that is not this machine; use https:// (nothing is sent over plain http to another host)';
  return null;
}

/** The normalised origin of an address (`scheme://host:port`, lower case, explicit port), or null when it has none. */
export function originOf(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}`;
  } catch { return null; }
}

/** Whether two addresses share an origin (both must have one). */
export function sameOrigin(a, b) {
  const x = originOf(a);
  return x !== null && x === originOf(b);
}

/** The stored sign-in when it was issued for the origin of `url` and that address may receive it; otherwise null. */
export function signInFor(secrets, url) {
  const s = secrets?.signIn;
  if (!isSignInToken(s?.credential)) return null;
  if (!url || addressProblem(url) || !s.origin || !sameOrigin(s.origin, url)) return null;
  return s;
}

/**
 * The headers for a request to `url`: the credential and, when this machine holds a registration for that same
 * credential and that same origin, the registration secret. Null when nothing may be sent to `url`. For request headers
 * only: never print it.
 */
export function credentialHeaders(env, secrets = {}, url, sessionId = null, { machine = true, helperParticipantId = null } = {}) {
  if (!url || addressProblem(url)) return null;
  const identity = credentialIdentity(env, secrets, url);
  if (!identity) return null;
  const value = identity.kind === 'sign-in' ? secrets.signIn.credential : keyFrom(env).value;
  const h = { Authorization: `Bearer ${value}` };
  // A call that speaks (every hook): the same registration the MCP tools speak as (speakingRegistration).
  // A per-session join (machine: false): the session's own secret or none, whatever its state, never the machine's.
  const reg = (machine ? speakingRegistration(secrets, identity, sessionId, { env, helperParticipantId }) : registrationFor(secrets, identity, sessionId, { machine: false }))?.reg;
  if (reg) h[REGISTRATION_HEADER] = reg.secret;
  return h;
}

/**
 * Per-session registration is OPT-IN (BLACKTOPS_PER_SESSION=1, for example in the
 * `env` of Claude Code's settings) until a person has verified that Claude Code gives the MCP headersHelper the
 * session id (CLAUDE_CODE_SESSION_ID). Off: no session joins as its own participant, and every hook and tool speaks as the
 * machine's registration (or the sign-in alone), exactly as plugin 0.4.0 did.
 */
export function perSessionMode(env = process.env) {
  return /^(1|on|true|yes)$/i.test(String(env?.BLACKTOPS_PER_SESSION ?? '').trim());
}

/**
 * What a hook speaks as, so hooks and tools are the same participant. The session's own
 * registration only in per-session mode AND when the headers helper recorded that the MCP tools speak as that very
 * registration (`helperParticipantId`, written by mcp-headers.mjs into the session's state when it sends it);
 * otherwise the machine's, as the tools then are.
 */
export function speakingRegistration(secrets, identity, sessionId, { env = process.env, helperParticipantId = null } = {}) {
  if (!identity) return null;
  if (perSessionMode(env) && sessionId && helperParticipantId) {
    const own = sessionRegistrationOf(secrets, sessionId);
    if (own && registrationBelongs(own, identity) && own.participantId === helperParticipantId) return { reg: own, scope: 'session' };
  }
  return registrationBelongs(secrets?.registration, identity) ? { reg: secrets.registration, scope: 'machine' } : null;
}

const SESSION_KEY = /^[A-Za-z0-9._-]{1,128}$/;

/** The session's own stored registration (with its secret), or null. Own keys only, never a prototype name. */
export function sessionRegistrationOf(secrets, sessionId) {
  const all = secrets?.sessionRegistrations;
  if (typeof sessionId !== 'string' || !SESSION_KEY.test(sessionId) || ['__proto__', 'constructor', 'prototype'].includes(sessionId)) return null;
  if (!all || typeof all !== 'object' || !Object.hasOwn(all, sessionId)) return null;
  const r = all[sessionId];
  return r && typeof r === 'object' && typeof r.secret === 'string' ? r : null;
}

/**
 * Which registration a call speaks as. The session's own one when it holds one for this credential at
 * this origin (`scope: 'session'`); otherwise the machine's legacy one under the same rule (`scope: 'machine'`, today's
 * behaviour), unless `machine: false` (a per-session join, which must go without a header). Null when none belongs.
 */
export function registrationFor(secrets, identity, sessionId, { machine = true } = {}) {
  if (!identity) return null;
  const own = sessionRegistrationOf(secrets, sessionId);
  if (own && registrationBelongs(own, identity)) return { reg: own, scope: 'session' };
  if (machine && registrationBelongs(secrets?.registration, identity)) return { reg: secrets.registration, scope: 'machine' };
  return null;
}

/**
 * Which credential is used for `url`, and so which one a registration made now would belong to (stored beside the
 * secret; no value): the sign-in issued for that origin, otherwise the key from the environment.
 */
export function credentialIdentity(env, secrets = {}, url) {
  const origin = url && !addressProblem(url) ? originOf(url) : null;
  if (!origin) return null;
  const s = signInFor(secrets, url);
  if (s) return { kind: 'sign-in', id: s.signInId ?? null, origin };
  const key = keyFrom(env).value;
  return key ? { kind: 'key', fp: fingerprint(key), origin } : null;
}

/** Whether a stored registration belongs to this credential at this origin. */
export function registrationBelongs(reg, identity) {
  const c = reg?.credential;
  if (typeof reg?.secret !== 'string' || !reg.secret || !c || !identity || !c.origin || c.origin !== identity.origin || c.kind !== identity.kind) return false;
  return identity.kind === 'sign-in' ? (Boolean(c.id) && c.id === identity.id) : c.fp === identity.fp;
}

function describeOrigin(origin) {
  if (!origin) return 'an address this plugin version did not record';
  return describeHost(origin);
}

/** The Central API's base address: BLACKTOPS_API_URL when set, otherwise the MCP address without its final /mcp. */
export function apiBase(mcpUrl, env = {}) {
  const explicit = pick(env, ['BLACKTOPS_API_URL']).value;
  const raw = explicit || mcpUrl;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!explicit) u.pathname = u.pathname.replace(/\/mcp\/?$/i, '/');
    u.search = ''; u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch { return null; }
}

/** The HTTP face of channel_inbox: `{mcp address}/inbox`. */
export function inboxUrl(mcpUrl) { return mcpSubUrl(mcpUrl, 'inbox'); }

/** The route a client ends its own credential with: `{mcp address}/signout`. */
export function signOutUrl(mcpUrl) { return mcpSubUrl(mcpUrl, 'signout'); }

function mcpSubUrl(mcpUrl, segment) {
  try {
    const u = new URL(mcpUrl);
    u.pathname = u.pathname.replace(/\/+$/, '') + '/' + segment;
    u.search = ''; u.hash = '';
    return u.toString();
  } catch { return null; }
}

/**
 * Whether a parsed host name is this machine: `localhost`, an IPv4 literal in 127.0.0.0/8, or the IPv6 literal `::1`.
 * Decided on the literal, never a prefix: `127.attacker.example` is a DNS name and is not this machine.
 */
export function isLoopback(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost') return true;
  if (net.isIPv4(h)) return h.split('.')[0] === '127';
  if (net.isIPv6(h)) {
    try { return new URL(`http://[${h}]/`).hostname === '[::1]'; } catch { return false; }
  }
  return false;
}

/** { ok, major } for a Node version string such as "v20.11.1". */
export function checkNode(version) {
  const major = Number(/^v?(\d+)/.exec(String(version || ''))?.[1] ?? NaN);
  return { ok: Number.isFinite(major) && major >= MIN_NODE_MAJOR, major: Number.isFinite(major) ? major : null };
}

/** The host part of the address, for messages; never the path or query. */
export function describeHost(url) {
  try { return new URL(url).host; } catch { return 'an unreadable address'; }
}
