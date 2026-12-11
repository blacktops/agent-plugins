// Opening the person's browser at the device page (first sign-in and renewal), the way Claude Code opens one
// for its own sign-in. The link and the code are always printed as well; this only saves the person a copy and paste.
//
// Rules, all of them checked for every launch:
// - The address passes `safePageUrl` (https, or http only to this machine; no user name or password) AND its origin is
//   Central's web origin: BLACKTOPS_WEB_URL when the person set it, otherwise the origin of the `verification_uri`
//   Central answered with (the page the code is entered on). Anything else is never opened.
// - Never in CI (CI, GITHUB_ACTIONS, TF_BUILD), never when BLACKTOPS_NO_BROWSER is set to 1/true/yes, never over SSH
//   (SSH_CONNECTION, SSH_CLIENT or SSH_TTY set), and on Linux never without a display (DISPLAY or WAYLAND_DISPLAY).
// - A fixed program per OS, the address as one argument in an array, no shell: Windows
//   `%SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <url>`, macOS `/usr/bin/open <url>`, Linux
//   `xdg-open <url>`. Any other OS: nothing is opened.
// - A failed launch is silent: the printed link is the fallback. Nothing here prints or logs.
//
// Why rundll32 and not explorer.exe on Windows: url.dll's FileProtocolHandler hands the string to the registered URL
// protocol handler (the default browser) and nothing else, while explorer.exe also interprets its argument as a path or
// shell namespace and always exits 1, so its failures cannot be told apart. The address is checked to be http(s) first,
// and the program is named by its full path so the current directory can never supply a `rundll32.exe`.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { originOf } from './config.mjs';
import { safePageUrl } from './central.mjs';

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const isSet = (v) => typeof v === 'string' && v.trim() !== '';

/** Why no browser may be opened in this environment, or null when one may. */
export function browserProblem(env = process.env, platform = process.platform) {
  if (truthy(env.BLACKTOPS_NO_BROWSER)) return 'turned-off';
  if ((isSet(env.CI) && !/^(0|false|no|off)$/i.test(env.CI.trim())) || truthy(env.GITHUB_ACTIONS) || truthy(env.TF_BUILD)) return 'ci';
  if (isSet(env.SSH_CONNECTION) || isSet(env.SSH_CLIENT) || isSet(env.SSH_TTY)) return 'ssh';
  if (platform === 'linux' && !isSet(env.DISPLAY) && !isSet(env.WAYLAND_DISPLAY)) return 'no-display';
  if (!['win32', 'darwin', 'linux'].includes(platform)) return 'unsupported-os';
  return null;
}

/** The origin a device page may be opened on: BLACKTOPS_WEB_URL's when set and usable, else the verification_uri's. */
export function allowedWebOrigin(env = process.env, verificationUri = null) {
  const configured = isSet(env.BLACKTOPS_WEB_URL) ? safePageUrl(env.BLACKTOPS_WEB_URL.trim()) : null;
  if (isSet(env.BLACKTOPS_WEB_URL)) return configured ? originOf(configured) : null; // set but unusable: open nothing
  const page = safePageUrl(verificationUri);
  return page ? originOf(page) : null;
}

/**
 * The origin of a page address (the sign-in's `verification_uri`, or BLACKTOPS_WEB_URL), or null when it
 * is not a safe page address. Request pages open only on this origin, built by the plugin from it and a checked request id.
 */
export function webOriginOf(pageUrl) {
  const safe = safePageUrl(pageUrl);
  return safe ? originOf(safe) : null;
}

/** Why `url` may not be opened, or null when it may: it must be a safe page address on `allowedOrigin`. */
export function urlProblem(url, allowedOrigin) {
  const safe = safePageUrl(url);
  if (!safe) return 'unsafe-address';
  if (!allowedOrigin || originOf(safe) !== allowedOrigin) return 'foreign-origin';
  return null;
}

/** The fixed program and its arguments for `url` on `platform` (no shell), or null on any other OS. */
export function browserCommand(url, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const root = isSet(env.SystemRoot) && path.win32.isAbsolute(env.SystemRoot) ? env.SystemRoot : 'C:\\Windows';
    return { file: path.win32.join(root, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', url] };
  }
  if (platform === 'darwin') return { file: '/usr/bin/open', args: [url] };
  if (platform === 'linux') return { file: 'xdg-open', args: [url] };
  return null;
}

/**
 * Opens the person's browser at `url` when every rule above allows it. Returns { opened, why } (why: null when opened,
 * otherwise the rule that stopped it, or 'launch-failed'). Never throws, never prints. `spawnImpl` is for tests.
 */
export function openBrowser(url, { verificationUri = null, env = process.env, platform = process.platform, spawnImpl = spawn } = {}) {
  try {
    const envProblem = browserProblem(env, platform);
    if (envProblem) return { opened: false, why: envProblem };
    const problem = urlProblem(url, allowedWebOrigin(env, verificationUri));
    if (problem) return { opened: false, why: problem };
    const cmd = browserCommand(safePageUrl(url), platform, env);
    if (!cmd) return { opened: false, why: 'unsupported-os' };
    const child = spawnImpl(cmd.file, cmd.args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    child?.on?.('error', () => { /* silent: the printed link is the fallback */ });
    child?.unref?.();
    return { opened: true, why: null };
  } catch {
    return { opened: false, why: 'launch-failed' };
  }
}
