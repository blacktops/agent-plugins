// Renewing a device sign-in. Blacktops asks the person behind a sign-in to confirm it again in the browser
// every 7 days (an org may set fewer). Once that is due, a refresh is refused with `reauthorize_required` and the refresh
// token is kept: it proves possession when the plugin asks for a renewal (`POST api/auth/device/code` with `renew: true`
// and the refresh token). Central answers a user code and a link as for a first sign-in; the plugin opens the browser at
// the link (lib/browser.mjs), prints the link and the code, and the same background poller as a first sign-in collects
// the new tokens. The sign-in keeps its id, its approval and its Agent Channel registration.
//
// A renewal starts only on a person's own action, because it opens the browser: /bt sign-in (refresh.mjs renewNow)
// or the prompt hook when the person submits a prompt (refresh.mjs renewIfDue). A background process (the headers helper,
// the idle listener, the Stop check) only records that a renewal is due and leaves a notice for the next prompt.
//
// Nothing here prints or logs a token, a refresh token or a device code: the device code lives only in
// signin-pending.json (owner-only, deleted when the renewal ends) and the refresh token only in credentials.json.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deviceStart } from './central.mjs';
import { openBrowser, webOriginOf } from './browser.mjs';
import * as store from './store.mjs';

/** The background poller of a sign-in or a renewal: `blacktops.mjs sign-in-wait --data <dir>`, detached. */
export function startPoller(dir, env, spawnImpl = spawn) {
  const self = fileURLToPath(new URL('../blacktops.mjs', import.meta.url));
  const child = spawnImpl(process.execPath, [self, 'sign-in-wait', '--data', dir], {
    detached: true, stdio: 'ignore', windowsHide: true, env: { ...env, CLAUDE_PLUGIN_DATA: dir },
  });
  child?.on?.('error', () => { /* the status command says the sign-in did not finish */ });
  child?.unref?.();
}

/** A sign-in waiting for confirmation in signin-pending.json whose code has not expired. */
export function livePending(dir, now = Date.now()) {
  const p = store.readPending(dir);
  return p?.deviceCode && Date.parse(p.expiresAt) > now ? p : null;
}

/**
 * Starts the renewal of `signIn` (a stored access and refresh pair) and opens the browser at its link: the one time this
 * code's page is opened. Called only on a person's action (see above). The caller holds the credentials lock, so no refresh
 * in another process trades the refresh token while it is presented here. `apiBase` is the API address the sign-in was
 * issued by (refresh.mjs `refreshBase`): the refresh token goes there and nowhere else.
 *
 * Returns { ok: true, start, opened, link } (start: deviceStart's answer, without the device code) or { ok: false, error }
 * (`invalid_grant`: Central refused the refresh token, so the sign-in has ended).
 * deps: fetchImpl, env, spawnImpl (the poller and the browser), noSpawn (tests: neither), now, platform.
 */
export async function beginRenewal(dir, signIn, apiBase, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const start = await deviceStart({
    apiBase, workspaceId: signIn.workspaceId, machineLabel: store.machineLabel(), refreshToken: signIn.refreshToken, fetchImpl: deps.fetchImpl,
  });
  if (!start.ok) return { ok: false, error: start.error, ...(start.retryAfter ? { retryAfter: start.retryAfter } : {}) };
  store.ensureDir(dir);
  store.writePending(dir, {
    deviceCode: start.deviceCode, userCode: start.userCode, verificationUri: start.verificationUri,
    verificationUriComplete: start.verificationUriComplete,
    expiresAt: new Date(now() + start.expiresIn * 1000).toISOString(), interval: start.interval,
    workspaceId: signIn.workspaceId, apiBase, mcpUrl: signIn.mcpUrl, origin: signIn.origin, startedAt: Date.now(),
    // The web origin request pages open on (the confirmation page's origin), kept with the sign-in.
    webOrigin: signIn.webOrigin ?? webOriginOf(start.verificationUri),
    renew: start.renew, renewsSignInId: start.renew ? (signIn.signInId ?? null) : null,
  });
  const spawnImpl = deps.spawnImpl ?? (deps.noSpawn ? null : spawn);
  if (spawnImpl) startPoller(dir, env, spawnImpl);
  const link = start.verificationUriComplete ?? start.verificationUri;
  const opened = spawnImpl ? openBrowser(link, { verificationUri: start.verificationUri, env, platform: deps.platform, spawnImpl }).opened : false;
  const { deviceCode: _secret, ...shown } = start;
  return { ok: true, start: shown, opened, link };
}
