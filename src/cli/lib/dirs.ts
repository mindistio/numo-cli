import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes } from 'crypto';

const LEGACY_DIR = path.join(os.homedir(), '.numo');

/**
 * Get the config directory, following XDG Base Directory Spec.
 * Resolution order:
 * 1. $NUMO_CONFIG_DIR (explicit override)
 * 2. $XDG_CONFIG_HOME/numo
 * 3. ~/.config/numo (XDG default)
 * 4. ~/.numo (legacy fallback: only if it exists AND new dir does NOT)
 */
export function getConfigDir(): string {
  if (process.env.NUMO_CONFIG_DIR) {
    return process.env.NUMO_CONFIG_DIR;
  }

  const xdgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const xdgDir = path.join(xdgHome, 'numo');

  if (fs.existsSync(xdgDir)) return xdgDir;

  // If legacy dir exists but XDG does not, use legacy (until migrated)
  if (fs.existsSync(LEGACY_DIR)) return LEGACY_DIR;

  // Default to XDG (fresh install)
  return xdgDir;
}

/**
 * Ensure the config directory exists with secure permissions.
 */
export function ensureConfigDir(): string {
  const dir = getConfigDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/**
 * Get path to credentials file.
 */
export function getCredentialsPath(): string {
  return path.join(getConfigDir(), 'credentials.json');
}

/** A random value that stays on this machine, made on first use. Without a writable config directory it is fixed. */
export function localSecret(): string {
  const file = path.join(getConfigDir(), 'local-secret');
  const read = () => {
    try {
      const value = fs.readFileSync(file, 'utf8');
      return /^[0-9a-f]{64}$/.test(value) ? value : undefined; // a cut-off write is not a secret
    } catch {
      return undefined;
    }
  };
  const existing = read();
  if (existing) return existing;

  const written = `${file}.${process.pid}`;
  try {
    ensureConfigDir();
    fs.writeFileSync(written, randomBytes(32).toString('hex'), { mode: 0o600 });
    try {
      fs.linkSync(written, file); // whole or not at all, and only the first of two commands started together
    } catch {
      if (!read()) fs.renameSync(written, file); // a broken file, or no hard links here
    }
  } catch { /* nowhere to keep it */ }
  try {
    fs.rmSync(written, { force: true });
  } catch { /* there is no such directory */ }
  return read() ?? 'numo-cli';
}

/**
 * One-time migration from ~/.numo/ to XDG directory.
 * Only migrates if legacy exists and XDG does not.
 */
export function migrateIfNeeded(): void {
  const xdgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const xdgDir = path.join(xdgHome, 'numo');

  // Skip if explicit override
  if (process.env.NUMO_CONFIG_DIR) return;

  // Only migrate if legacy exists and XDG does not
  const legacyCreds = path.join(LEGACY_DIR, 'credentials.json');
  if (!fs.existsSync(legacyCreds) || fs.existsSync(xdgDir)) return;

  try {
    fs.mkdirSync(xdgDir, { recursive: true, mode: 0o700 });

    // Copy credentials
    const data = fs.readFileSync(legacyCreds, 'utf8');
    fs.writeFileSync(path.join(xdgDir, 'credentials.json'), data, { mode: 0o600 });

    process.stderr.write(`Migrated config from ${LEGACY_DIR} to ${xdgDir}\n`);
  } catch {
    // Migration is best-effort
  }
}
