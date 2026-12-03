#!/usr/bin/env node
// The MCP entry's headersHelper. Claude Code runs it when it connects the "blacktops" server (and again after a 401 or
// 403), gives it the server's address in CLAUDE_CODE_MCP_SERVER_URL, and merges the JSON it prints into the request
// headers, over the static ones:
// - signed in (device code) for that address's origin: Authorization with the sign-in's access token (refreshed first
//   when it has less than a minute left, so the 401 that made Claude Code run this again is answered
//   with a working token), and X-BlackTops-Registration when this machine joined with that sign-in at that origin;
// - not signed in there, but joined there with an MCP key: only X-BlackTops-Registration (the key itself stays in the
//   static header, from BLACKTOPS_MCP_KEY or the plugin option; Claude Code does not pass either to a helper);
// - otherwise, including when the address is unknown, is another origin, or is plain http to another host: {} and the
//   static header alone applies.
// Only in per-session mode (BLACKTOPS_PER_SESSION=1, opt-in), when Claude Code gives the
// helper the session id (CLAUDE_CODE_SESSION_ID) and that session's own registration is approved, is it sent in place of
// the machine's one, under the same rules. The helper then records in the session's state which registration the tools
// speak as, and the hooks speak as that same one (lib/config.mjs speakingRegistration); otherwise both use the machine's.
// It prints only that JSON object, never a message; any error prints {}. Usage: node mcp-headers.mjs <plugin data dir>
import { readSecrets, dataDir } from './lib/store.mjs';
import { REGISTRATION_HEADER, addressProblem, originOf, signInFor, registrationBelongs, isSignInToken, sessionRegistrationOf, perSessionMode } from './lib/config.mjs';
import { readSession, updateSession, validSessionId } from './lib/store.mjs';
import { freshSignIn } from './lib/refresh.mjs';
import { isMain } from './lib/hook.mjs';

/** The headers for `serverUrl` from the stored secrets. `serverUrl` is required: without it nothing is sent. */
export function headersFor(secrets, serverUrl, sessionId = null, env = process.env) {
  return chooseHeaders(secrets, serverUrl, sessionId, env).headers;
}

/** The headers and, when the session's own registration was chosen, its participant id (what the hooks then speak as). */
export function chooseHeaders(secrets, serverUrl, sessionId = null, env = process.env) {
  const out = {};
  const s = secrets || {};
  if (!serverUrl || addressProblem(serverUrl)) return { headers: out, sessionParticipant: null };
  const origin = originOf(serverUrl);
  // The session's own registration only in per-session mode and once it is approved; else the machine's.
  const own = perSessionMode(env) ? sessionRegistrationOf(s, sessionId) : null;
  const candidates = [own?.state === 'approved' ? own : null, s.registration];
  const ok = (v) => typeof v === 'string' && /^[\x21-\x7e]{8,512}$/.test(v);
  const signIn = signInFor(s, serverUrl);
  let reg = null;
  if (signIn && ok(signIn.credential) && isSignInToken(signIn.credential)) {
    out.Authorization = `Bearer ${signIn.credential}`;
    const identity = { kind: 'sign-in', id: signIn.signInId ?? null, origin };
    reg = candidates.find((r) => ok(r?.secret) && registrationBelongs(r, identity)) ?? null;
  } else {
    // A key: the helper never sees it, so a registration made with a key at this origin is the most it can match.
    reg = candidates.find((r) => ok(r?.secret) && r.credential?.kind === 'key' && r.credential?.origin === origin) ?? null;
  }
  if (reg) out[REGISTRATION_HEADER] = reg.secret;
  return { headers: out, sessionParticipant: reg && reg === candidates[0] ? (reg.participantId ?? null) : null };
}

/** The helper's whole answer: refresh the sign-in when it needs it, then the headers. Never throws. */
export async function helperHeaders(dir, serverUrl, deps = {}, sessionId = null) {
  try {
    // Only a sign-in for this server's origin is refreshed here; any other stored sign-in is not touched.
    // A refresh Blacktops refuses until the person confirms again keeps the sign-in and leaves a notice for the
    // next prompt; this helper never starts a renewal or opens a browser (nobody may be at the keyboard).
    if (dir && signInFor(readSecrets(dir), serverUrl)) await freshSignIn(dir, { fetchImpl: deps.fetchImpl, now: deps.now });
    const chosen = chooseHeaders(readSecrets(dir), serverUrl, sessionId, deps.env ?? process.env);
    // What the MCP tools now speak as, for this session's hooks (ids only, never a secret).
    if (dir && validSessionId(sessionId)) {
      try {
        if ((readSession(dir, sessionId)?.helperRegistration ?? null) !== chosen.sessionParticipant) {
          updateSession(dir, sessionId, (st) => ({ ...st, helperRegistration: chosen.sessionParticipant }));
        }
      } catch { /* best effort */ }
    }
    return chosen.headers;
  } catch {
    return {};
  }
}

if (isMain(import.meta.url)) {
  let out = {};
  try { out = await helperHeaders(dataDir(process.argv[2], process.env), process.env.CLAUDE_CODE_MCP_SERVER_URL, {}, process.env.CLAUDE_CODE_SESSION_ID ?? null); } catch { out = {}; }
  process.stdout.write(JSON.stringify(out));
}
