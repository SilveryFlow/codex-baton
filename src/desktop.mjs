import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BatonError, check } from './errors.mjs';
import { deepLink } from './router.mjs';

// This module is invoked only by a human's interactive `open` / `desktop` CLI.
// The URI is reconstructed from a validated ID. Never append the message,
// workspace or title to a command, URI or environment variable.
export async function openDesktop(id) {
  const url = deepLink(id);
  const options = { windowsHide: true, timeout: 10000, shell: false };
  try {
    if (process.platform === 'win32') {
      const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      await promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-Command',
        'Start-Process -FilePath $env:BATON_OPEN -ErrorAction Stop'], { ...options, env: { ...process.env, BATON_OPEN: url } });
    } else if (process.platform === 'darwin') await promisify(execFile)('/usr/bin/open', [url], options);
    else await promisify(execFile)('xdg-open', [url], options);
  } catch { throw new BatonError('open_failed', 'Could not launch the local chat. Open the thread manually in the desktop.'); }
  return { ok: true, launchRequested: true, url };
}

export async function desktop(db, write, once, opener = openDesktop) {
  check(!db.remote, 'forbidden', 'Only the local owner can enable desktop opening.');
  do {
    const wake = db.takeWake();
    if (wake) {
      try { write({ ...await opener(wake.thread), channel: wake.channel }); }
      catch { write({ ok: false, error: 'open_failed', channel: wake.channel, url: deepLink(wake.thread) }); }
    } else if (once) write({ ok: true, launchRequested: false });
    if (!once) await sleep(1200);
  } while (!once);
}
