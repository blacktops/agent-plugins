// Shared plumbing for the hook scripts: read the hook input, write one JSON answer, never throw into Claude Code.
import { pathToFileURL } from 'node:url';

/** The hook input (JSON on stdin), or {} when there is none or it cannot be read within `ms`. */
export function readInput(ms = 1500, stdin = process.stdin) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { stdin.pause?.(); } catch { /* ignore */ }
      try { resolve(data.trim() ? JSON.parse(data) : {}); } catch { resolve({}); }
    };
    const timer = setTimeout(finish, ms);
    try {
      if (stdin.isTTY) { finish(); return; }
      stdin.setEncoding?.('utf8');
      stdin.on('data', (c) => { data += c; if (data.length > 1024 * 1024) finish(); });
      stdin.on('end', finish);
      stdin.on('error', finish);
    } catch { finish(); }
  });
}

/** True when the module is the script Node was started with. */
export function isMain(metaUrl) {
  try { return Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href; } catch { return false; }
}

/** The session id from the hook input, when it has a usable one. */
export function sessionIdOf(input) {
  const id = input?.session_id;
  return typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(id) ? id : null;
}

/** Whether this Claude Code session is interactive (`cli`) or headless (`sdk-cli` under `claude -p`, or the SDK). */
export function isInteractive(env = process.env) {
  return String(env.CLAUDE_CODE_ENTRYPOINT || '').toLowerCase() === 'cli';
}

/** Writes the answer and exits. `out` is an object (written as JSON) or a string or null. */
export function finish({ out = null, stderr = '', code = 0 } = {}) {
  if (out !== null && out !== undefined) process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
}
