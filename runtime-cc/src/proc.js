// Spawn one `claude -p` process and read its output line by line, with hard limits:
// - its own process group, killed (TERM, then KILL) at the deadline or when output exceeds the caps;
// - a minimal environment: nothing from the worker's environment leaks in unless listed here;
// - bounded stderr kept only in memory (for outcome detection), never written anywhere by this module.
import { spawn } from 'node:child_process';

export const PROC_LIMITS = Object.freeze({
  stdoutBytes: 50_000_000, // whole stream-json output of one run
  lineBytes: 10_000_000, // one stream-json event
  stderrBytes: 64_000, // kept tail of stderr
  killGraceMs: 3_000, // between SIGTERM and SIGKILL
});

// Variables passed through from the runner's own environment. Everything else is dropped.
const PASS_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM'];

/**
 * @param {object} opts
 * @param {string} opts.bin                    the claude executable
 * @param {string[]} opts.args
 * @param {string} opts.cwd
 * @param {Record<string,string>} opts.env     added on top of the passed-through variables
 * @param {number} opts.timeoutMs
 * @param {(line: string) => void} opts.onLine  each complete stdout line
 * @returns {Promise<{ exitCode: number|null, signal: string|null, timedOut: boolean, overflow: string|null, stderr: string }>}
 */
export function runProcess({ bin, args, cwd, env, timeoutMs, onLine }) {
  const childEnv = {};
  for (const k of PASS_ENV) if (process.env[k] !== undefined) childEnv[k] = process.env[k];
  Object.assign(childEnv, env);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      reject(err);
      return;
    }
    let timedOut = false;
    let overflow = null;
    let stdoutBytes = 0;
    let pending = '';
    let stderr = '';
    let killTimer = null;
    let settled = false;

    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    const stop = () => {
      if (killTimer) return;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), PROC_LIMITS.killGraceMs);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > PROC_LIMITS.stdoutBytes) {
        overflow = 'output too large';
        stop();
        return;
      }
      pending += chunk;
      let nl;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        // Checked before delivery: a too-long line can arrive whole in the chunk that ends it.
        if (Buffer.byteLength(line) > PROC_LIMITS.lineBytes) {
          overflow = 'output line too large';
          pending = '';
          stop();
          return;
        }
        if (line.trim()) onLine(line);
      }
      if (Buffer.byteLength(pending) > PROC_LIMITS.lineBytes) {
        overflow = 'output line too large';
        pending = '';
        stop();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-PROC_LIMITS.stderrBytes);
    });

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      killGroup('SIGKILL'); // leftovers in the group (e.g. a Bash tool's children)
      if (!overflow && pending.trim()) onLine(pending);
      resolve({ exitCode, signal, timedOut, overflow, stderr });
    };
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
    });
    child.on('close', finish);
  });
}
