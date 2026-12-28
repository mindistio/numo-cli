import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { localSecret } from '../dirs';

let dir = '';
const file = () => path.join(dir, 'local-secret');
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'numo-secret-'));
  vi.stubEnv('NUMO_CONFIG_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('localSecret', () => {
  it('is made once, kept, private, and differs between machines', () => {
    const first = localSecret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(localSecret()).toBe(first);
    expect(fs.readdirSync(dir)).toEqual(['local-secret']);
    if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o600);

    vi.stubEnv('NUMO_CONFIG_DIR', path.join(dir, 'other'));
    expect(localSecret()).not.toBe(first);
  });

  it.each(['', 'abc'])('a cut-off file (%j) is replaced, not used', (left) => {
    fs.writeFileSync(file(), left);
    const secret = localSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(localSecret()).toBe(secret);
  });

  it('without a place to keep it, the value is at least the same every time', () => {
    vi.stubEnv('NUMO_CONFIG_DIR', path.join(file(), 'not-a-directory'));
    fs.writeFileSync(file(), 'x');
    expect(localSecret()).toBe(localSecret());
  });
});
