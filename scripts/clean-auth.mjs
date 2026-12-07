import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const LOGGED_OUT_PREFIX = 'auth_info.logged-out-';

/**
 * Determine whether a recorded PID corresponds to a live bot process.
 * On Linux, checks /proc/<pid>/cmdline to avoid false positives from recycled PIDs.
 * @param {number} pid
 * @returns {Promise<boolean>}
 */
async function isBotProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }

  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code !== 'EPERM') return false;
  }

  try {
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    if (cmdline) {
      return (
        cmdline.includes('src/index.js') ||
        cmdline.includes('whatsapp-sticker-bot')
      );
    }
  } catch {
    // Non-Linux or unreadable /proc entry; fall back to process.kill(pid, 0) result
  }

  return true;
}

/**
 * Remove stored WhatsApp auth state so the next start prompts for a fresh QR scan.
 * Preserves .env and all application configuration.
 * @param {{
 *   rootDir?: string,
 *   force?: boolean,
 *   keepBackups?: boolean,
 * }} [options]
 * @returns {Promise<{ removed: string[], stalePidRemoved: boolean }>}
 */
export async function cleanAuth(options = {}) {
  const {
    rootDir = DEFAULT_ROOT,
    force = false,
    keepBackups = false,
  } = options;

  const pidFile = path.join(rootDir, '.bot.pid');
  let stalePidRemoved = false;

  if (existsSync(pidFile)) {
    const rawPid = await readFile(pidFile, 'utf8');
    const pid = Number.parseInt(rawPid.trim(), 10);
    const running = await isBotProcessRunning(pid);
    if (running) {
      if (!force) {
        throw new Error(
          `Bot appears to be running (PID ${pid}). Stop it first (Ctrl+C), or re-run with "npm run clean-auth -- --force".`,
        );
      }
    } else {
      await unlink(pidFile).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
      stalePidRemoved = true;
    }
  }

  const removed = [];
  const authDir = path.join(rootDir, 'auth_info');
  if (existsSync(authDir)) {
    await rm(authDir, { recursive: true, force: true });
    removed.push('auth_info');
  }

  if (!keepBackups) {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(LOGGED_OUT_PREFIX)) {
        await rm(path.join(rootDir, entry.name), {
          recursive: true,
          force: true,
        });
        removed.push(entry.name);
      }
    }
  }

  return { removed, stalePidRemoved };
}

function parseCliArgs(argv) {
  let force = false;
  let keepBackups = false;
  let help = false;

  for (const arg of argv) {
    if (arg === '--force' || arg === '-f') {
      force = true;
    } else if (arg === '--keep-backups') {
      keepBackups = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { force, keepBackups, help };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const { force, keepBackups, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(
        'Usage: npm run clean-auth [-- --force] [-- --keep-backups]\n' +
          'Removes auth_info (and auth_info.logged-out-* backups unless --keep-backups is passed) while keeping .env intact.',
      );
      process.exit(0);
    }

    const { removed, stalePidRemoved } = await cleanAuth({
      force,
      keepBackups,
    });

    if (stalePidRemoved) {
      console.log('[clean-auth] Removed stale .bot.pid file.');
    }

    if (removed.length === 0) {
      console.log(
        '[clean-auth] Auth state is already clean (no auth_info folder found).',
      );
    } else {
      console.log(`[clean-auth] Removed: ${removed.join(', ')}`);
      console.log(
        '[clean-auth] Your .env configuration was kept untouched.',
      );
      console.log(
        '[clean-auth] Next: run "npm start" and scan the QR code in the terminal or at http://localhost:3000/qr.',
      );
    }
  } catch (err) {
    console.error(`[clean-auth] ${err.message}`);
    process.exit(1);
  }
}
