// channel_join from the plugin itself (never from the model), so the registration secret Central hands out once goes
// straight into the plugin's data folder and never into a tool result, a transcript or a log.
//
// A session may join as its own participant (`perSession: true`, no registration header). Its secret is
// kept under `sessionRegistrations[<session id>]`; the machine's legacy `registration` is never touched by that.
import { credentialHeaders, credentialIdentity, registrationBelongs, sessionRegistrationOf, REGISTRATION_HEADER } from './config.mjs';
import { freshSignIn } from './refresh.mjs';
import { mcpCallTool } from './central.mjs';
import * as store from './store.mjs';

const STATES = ['pending', 'approved', 'suspended', 'revoked', 'expired'];
// The refusals after which the stored secret means nothing any more, so asking again orphans nothing:
// Central says the registration ended, or that the secret is not valid for this credential.
const SECRET_IS_DEAD = ['registration_ended', 'invalid_registration'];

export function joinArgs(sessionId = null) {
  const host = store.machineLabel();
  // A session's own participant is named after its session, so a person tells the sessions of one machine apart on the
  // roster. The machine label stays the machine's: Central matches "approve new sessions from this machine" on it.
  const name = sessionId ? `Claude Code on ${host} (session ${String(sessionId).slice(0, 8)})` : `Claude Code on ${host}`;
  const args = { name: name.slice(0, 80), machineLabel: host, clientKind: 'claude-code' };
  if (sessionId) {
    args.perSession = true;
    // The session's own id: a join retried for the same session within a few minutes finds the same participant on
    // Central instead of making another one. Only an id of the shape Central accepts is sent.
    if (/^[A-Za-z0-9_-]{8,100}$/.test(String(sessionId))) args.sessionId = String(sessionId);
  }
  return args;
}

/** Whether the stored machine registration belongs to the credential in use now, at the same origin. */
export function registrationMatches(secrets, identity) {
  return registrationBelongs(secrets?.registration, identity);
}

/** Whether the session's own registration belongs to the credential in use now, at the same origin. */
export function sessionRegistrationMatches(secrets, sessionId, identity) {
  return registrationBelongs(sessionRegistrationOf(secrets, sessionId), identity);
}

/** Whether this machine holds any registration (the machine's or any session's) for this credential at this origin. */
export function holdsAnyRegistration(secrets, identity) {
  if (!identity) return false;
  if (registrationMatches(secrets, identity)) return true;
  return Object.values(store.sessionRegistrations(secrets)).some((r) => registrationBelongs(r, identity));
}

/**
 * Asks to join (or reads the state of the registration held) at `mcpUrl`. Returns
 * { ok, state, participantId, created, autoApproved, replaced, reason }.
 * - Without `sessionId`: the machine's legacy registration, exactly as before (plugin 0.4.0).
 * - With `sessionId`: that session's own registration. Held: its secret goes in the header and Central
 *   answers its state. Not held: `perSession: true` and NO registration header (never the machine's), so Central creates
 *   a new registration for the session and returns its secret once.
 * `fresh: true` drops a registration Central says has ended and asks again; any other refusal keeps it, so an approved
 * registration is never left with nobody holding its secret. `readOnly: true` never creates one (status). `stillWanted()`
 * is asked just before the request and before anything is stored; when it says no, nothing is sent or stored (a sign-out
 * in between).
 */
export async function join({ env = process.env, dir, mcpUrl, fetchImpl = globalThis.fetch, fresh = false, stillWanted = () => true, sessionId = null, readOnly = false, timeoutMs }) {
  const perSession = Boolean(sessionId) && store.validSessionId(sessionId);
  if (sessionId && !perSession) return { ok: false, reason: 'error' };
  // An access token near its end is refreshed first (lib/refresh.mjs); a legacy credential is used as it is.
  if (stillWanted()) await freshSignIn(dir, { fetchImpl });
  let secrets = store.readSecrets(dir);
  const identity = credentialIdentity(env, secrets, mcpUrl);
  if (!identity) return { ok: false, reason: 'no-credential' };
  const held = (s) => (perSession ? sessionRegistrationMatches(s, sessionId, identity) : registrationMatches(s, identity));
  // A registration of another credential or another address is not sent, and is kept: it may still be good there.
  const strip = (s) => (perSession ? store.withSessionRegistration(s, sessionId, null) : { ...s, registration: undefined });
  const own = held(secrets) ? secrets : strip(secrets);
  if (readOnly && !held(own)) return { ok: false, reason: 'not-held' };
  const call = (s) => {
    if (!stillWanted()) return Promise.resolve({ ok: false, reason: 'signed-out' });
    // Per session: the session's own secret or no registration header at all, never the machine's.
    const headers = credentialHeaders(env, s, mcpUrl, perSession ? sessionId : null, { machine: !perSession });
    return mcpCallTool({ url: mcpUrl, headers, tool: 'channel_join', args: joinArgs(perSession ? sessionId : null), fetchImpl, ...(timeoutMs ? { timeoutMs, totalMs: timeoutMs } : {}) });
  };
  let r = await call(own);
  const hadOwn = held(own);
  const dead = !r.ok && hadOwn && (SECRET_IS_DEAD.includes(r.code) || r.reason === 'revoked');
  if (dead && fresh && !readOnly) {
    secrets = await store.updateSecrets(dir, (latest) => strip(latest));
    r = await call(secrets);
  } else if (dead) {
    await store.updateSecrets(dir, (latest) => {
      if (perSession) {
        const cur = sessionRegistrationOf(latest, sessionId);
        return cur ? store.withSessionRegistration(latest, sessionId, { ...cur, state: 'revoked' }) : undefined;
      }
      return { ...latest, registration: { ...own.registration, state: 'revoked' } };
    });
  }
  if (!r.ok) return { ok: false, reason: r.reason ?? 'error', status: r.status };
  if (!stillWanted()) return { ok: false, reason: 'signed-out' };
  const j = r.json || {};
  const state = STATES.includes(j.state) ? j.state : 'unknown';
  const participantId = /^xag_[A-Za-z0-9]{1,64}$/.test(String(j.participantId)) ? j.participantId : null;
  const secret = typeof j.registrationSecret === 'string' && /^bto_agentreg_[A-Za-z0-9_]{16,200}$/.test(j.registrationSecret) ? j.registrationSecret : null;
  const autoApproved = j.autoApproved === true && state === 'approved';
  let replaced = null;
  const now = new Date().toISOString();
  // Read and write under the credentials lock, so a refresh in another process is never undone.
  await store.updateSecrets(dir, (latest) => {
    if (perSession) {
      const cur = sessionRegistrationOf(latest, sessionId);
      if (secret && !readOnly) {
        return store.withSessionRegistration(latest, sessionId, { secret, participantId, credential: identity, state, joinedAt: now, header: REGISTRATION_HEADER, lastUsedAt: now });
      }
      if (cur && registrationBelongs(cur, identity)) {
        return store.withSessionRegistration(latest, sessionId, { ...cur, state, participantId: participantId ?? cur.participantId, lastUsedAt: now });
      }
      return undefined;
    }
    if (secret) {
      // One registration is kept per machine. One held for another credential or address is replaced; the person is told
      // which, so they can end it there (it is useless without its secret, but a person reads the roster).
      if (latest.registration?.secret && !registrationMatches(latest, identity)) replaced = { participantId: latest.registration.participantId ?? null, origin: latest.registration.credential?.origin ?? null };
      return { ...latest, registration: { secret, participantId, credential: identity, state, joinedAt: now, header: REGISTRATION_HEADER } };
    }
    if (registrationMatches(latest, identity)) {
      return { ...latest, registration: { ...latest.registration, state, participantId: participantId ?? latest.registration.participantId } };
    }
    return undefined;
  });
  return { ok: true, state, participantId, created: Boolean(secret) && !readOnly, autoApproved, replaced, scope: perSession ? 'session' : 'machine' };
}
