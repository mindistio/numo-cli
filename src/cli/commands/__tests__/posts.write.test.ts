import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const terminal = vi.hoisted(() => ({ interactive: false }));
vi.mock('../../lib/tty', async (orig) => ({ ...(await orig<object>()), isInteractive: () => terminal.interactive }));
vi.mock('../../lib/prompts', async (orig) => ({ ...(await orig<object>()), promptConfirm: vi.fn(), promptText: vi.fn() }));
vi.mock('../../lib/quiet', async (orig) => ({ ...(await orig<object>()), makeClackSpinner: async () => ({ start() {}, stop() {} }) }));
vi.mock('fs', async (orig) => {
  const real = await orig<typeof import('fs')>();
  return { ...real, readFileSync: vi.fn(real.readFileSync) };
});

import { registerPostsCommands } from '../posts';
import { promptConfirm, promptText } from '../../lib/prompts';

// Only the network and the person at the terminal are played here: argument parsing, retries,
// error mapping and output are the real ones.

const token = (uid: string) => `h.${Buffer.from(JSON.stringify({ user_id: uid, email: `${uid}@example.com` })).toString('base64url')}.s`;

type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | 'drop' | 'socket closed' | 'drop-after-writing' | 'refused';
/** A small Numo server: one item per client id, as the real one. */
const server = {
  verified: true as boolean | undefined,
  posts: new Map<string, Record<string, unknown>>(),
  items: new Map<string, Record<string, unknown>>(),
  /** Answers for the next writes, before the server behaves again. */
  next: [] as Answer[],
  requests: [] as { method: string; path: string; body: any; auth: string }[],
};
const writes = () => server.requests.filter((r) => r.method !== 'GET');

const reply = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });
const problem = (status: number, kind: string, message: string, retryable = false) => reply(status, { error: { kind, message, retryable } });
const dropped = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

function handle(method: string, url: string, body: any): Response {
  if (method === 'GET' && url === '/api/me') return reply(200, { uid: 'u1', email: 'u1@example.com', verified: server.verified });
  if (method === 'GET' && url === '/api/profile') return reply(200, { uid: 'u1', email: 'u1@example.com', username: 'Berry', photoURL: null });
  const [, , , postId, , commentId] = url.split('?')[0].split('/').map(decodeURIComponent);
  if (method === 'GET') {
    const post = server.posts.get(postId);
    if (url.endsWith('/comments') || url.includes('/comments?')) return reply(200, { comments: [...server.items.values()] });
    return post ? reply(200, post) : problem(404, 'NOT_FOUND', `Post not found: ${postId}`);
  }
  if (server.verified === false) return problem(403, 'AUTH_FORBIDDEN', 'Please verify your email before posting');
  if (method === 'DELETE') return reply(200, { deleted: true });
  if (url === '/api/posts') {
    const post = { id: `p${server.posts.size + 1}`, authorId: 'u1', createdAt: 1, ...body };
    server.posts.set(post.id, post);
    return reply(201, { post });
  }
  // What a server without team posts answers to a write under one.
  if (!server.posts.has(postId)) return problem(403, 'AUTH_FORBIDDEN', 'Access denied');
  const key = body.commentId ? 'comment' : 'reply';
  const id = body.commentId ?? body.replyId;
  const existing = server.items.get(id);
  if (existing) return reply(200, { [key]: existing, idempotentReplay: true });
  const item = { id, postId, userId: 'u1', text: body.text, createdAt: 1, ...(commentId && { parentCommentId: commentId }) };
  server.items.set(id, item);
  return reply(201, { [key]: item });
}

let configDir = '';
let out = '';
let err = '';
class Exit extends Error {
  constructor(public code: number) { super(`exit ${code}`); }
}

beforeEach(() => {
  terminal.interactive = false;
  Object.assign(server, { verified: true, posts: new Map([['abc1234', { id: 'abc1234', title: 'Hello', authorName: 'Ann' }]]), items: new Map(), next: [], requests: [] });
  out = err = '';
  vi.stubEnv('NUMO_TOKEN', token('u1'));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'numo-config-'));
  vi.stubEnv('NUMO_CONFIG_DIR', configDir);
  vi.spyOn(console, 'log').mockImplementation((...a) => { out += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err += `${a.join(' ')}\n`; });
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Exit(Number(code)); });
  vi.mocked(promptConfirm).mockReset().mockResolvedValue(false);
  vi.mocked(promptText).mockReset().mockResolvedValue('typed');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    const urlPath = url.replace(/^https?:\/\/[^/]+/, '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    server.requests.push({ method, path: urlPath, body, auth: (init.headers as Record<string, string>).Authorization });
    const forced = method === 'GET' ? undefined : server.next.shift();
    if (forced === 'drop') throw dropped('ECONNRESET');
    if (forced === 'socket closed') throw dropped('UND_ERR_SOCKET');
    if (forced === 'refused') throw dropped('ECONNREFUSED');
    if (forced === 'drop-after-writing') { handle(method, urlPath, body); throw dropped('ECONNRESET'); }
    return forced ? reply(forced.status, forced.body ?? {}, forced.headers) : handle(method, urlPath, body);
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(configDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Runs the command to its end, letting the retry pauses pass at once. */
async function run(...args: string[]): Promise<{ code: number; error?: any }> {
  err = '';
  const program = new Command();
  program.exitOverride().option('--json [fields]').option('-q, --quiet');
  registerPostsCommands(program);
  const finished = program.parseAsync(['posts', ...args], { from: 'user' }).then(
    () => ({ code: 0 }),
    (e) => {
      if (e instanceof Exit) return { code: e.code, error: err.trim().startsWith('{') ? JSON.parse(err).error : undefined };
      if (typeof e?.toJSON === 'function') return { code: e.exitCode, error: e.toJSON().error };
      throw e;
    },
  );
  let done = false;
  void finished.finally(() => { done = true; });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return finished;
}

const TEXT = '葛\u{E0100}飾 Перший рядок 👋\n\n  second line, 👩‍💻 + 🏴󠁧󠁢󠁳󠁣󠁴󠁿\ttab — "quotes" $HOME  ';
const COMMENT = ['comment', 'abc1234', TEXT, '--public', '--json'];
const REPLY = ['reply', 'abc1234', 'c1', TEXT, '--public', '--json'];
const POST = ['create', 'A title', '--body', TEXT, '--tag', 'story', '--public', '--json'];

describe('publishing', () => {
  it('a comment, a reply and a post reach the server with the text unchanged', async () => {
    expect((await run(...COMMENT)).code).toBe(0);
    expect(JSON.parse(out).comment).toMatchObject({ postId: 'abc1234', text: TEXT });
    expect((await run(...REPLY)).code).toBe(0);
    expect((await run(...POST)).code).toBe(0);

    expect(writes().map(({ method, path: p, body }) => ({ method, p, text: body.text ?? body.body }))).toEqual([
      { method: 'POST', p: '/api/posts/abc1234/comments', text: TEXT },
      { method: 'POST', p: '/api/posts/abc1234/comments/c1/replies', text: TEXT },
      { method: 'POST', p: '/api/posts', text: TEXT },
    ]);
    expect(writes()[2].body).toEqual({ title: 'A title', body: TEXT, tag: 'story' });
  });

  it('takes the text from a file or stdin, minus the final line break', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'numo-text-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.md'), `${TEXT}\n`);
      expect((await run('comment', 'abc1234', '--file', path.join(dir, 'a.md'), '--public')).code).toBe(0);

      const real = vi.mocked(fs.readFileSync).getMockImplementation()!;
      vi.mocked(fs.readFileSync).mockImplementation(((p: any, o: any) => (p === 0 ? Buffer.from('windows\r\nlines\r\n') : real(p, o))) as never);
      expect((await run('comment', 'abc1234', '--stdin', '--public')).code).toBe(0);
      expect(writes().map((w) => w.body.text)).toEqual([TEXT, 'windows\nlines']);

      vi.mocked(fs.readFileSync).mockImplementation(((p: any, o: any) => (p === 0 ? Buffer.from([0x68, 0xff]) : real(p, o))) as never);
      expect(await run('comment', 'abc1234', '--stdin', '--public')).toMatchObject({ code: 2, error: { message: 'The input is not UTF-8 text' } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['no text', ['comment', 'abc1234'], 'Text is required'],
    ['blank text', ['comment', 'abc1234', ' \n '], 'The text is empty'],
    ['text given twice', ['comment', 'abc1234', 'a', '--text', 'b'], 'Pass the text once: got the text argument and --text'],
    ['a file that is not there', ['comment', 'abc1234', '--file', '/no/such/file'], 'Cannot read the file (ENOENT)'],
    ['no title', ['create', '--body', 'b'], 'Title is required'],
    ['a title of two lines', ['create', 'a\nb'], 'The title must be one line'],
    ['an unknown tag', ['create', 'a', '--tag', 'news'], '--tag must be one of: question, hack-tip, story, meme, other'],
    ['an escape sequence', ['comment', 'abc1234', 'a\n\x1b[2Jb'], 'The text contains a hidden character (U+001B, line 2)'],
    ['a direction override', ['reply', 'abc1234', 'c1', 'a\u202Eb'], 'The text contains a hidden character (U+202E, line 1)'],
    ['invisible tag characters', ['comment', 'abc1234', 'a\u{E0068}\u{E0069}'], 'The text contains a hidden character (U+E0068, line 1)'],
    ['invisible variation selectors', ['comment', 'abc1234', 'hi ☺\u{E0141}\u{E0142}'], 'The text contains a hidden character (U+E0141, line 1)'],
    ['a run of zero-width characters', ['comment', 'abc1234', 'a\u200B\u200C\u200Bb'], 'The text contains a hidden character (U+200B, line 1)'],
    ['a hidden character in a title', ['create', 'a\u2066b'], 'The title contains a hidden character (U+2066, line 1)'],
  ])('refuses %s before any request', async (_what, args, message) => {
    expect(await run(...args, '--public', '--json')).toMatchObject({ code: 2, error: { message } });
    expect(server.requests).toEqual([]);
  });
});

// The cost of a mistake here is a person's words shown to strangers. So leaving a flag out must
// never publish, whoever is running the command.
describe('consent', () => {
  it.each([['comment', COMMENT], ['reply', REPLY], ['post', POST]])('without a terminal and without --public, a %s is refused before any request', async (_kind, args) => {
    for (const quiet of [['--json'], ['-q'], []]) {
      const result = await run(...args.filter((a) => a !== '--public' && a !== '--json'), ...quiet);
      expect(result).toMatchObject({ code: 2, error: { kind: 'MISSING_ARGUMENT', message: 'Other people will see this: pass --public to publish it' } });
    }
    expect(server.requests).toEqual([]);
  });

  it('--json in a terminal does not stand in for a yes', async () => {
    terminal.interactive = true;
    expect((await run('comment', 'abc1234', 'hi', '--json')).code).toBe(2);
    expect(server.requests).toEqual([]);
  });

  it.each([[true, 1], [false, 0]])('in a terminal it shows the account, the place and the text, then asks: %s', async (yes, sent) => {
    terminal.interactive = true;
    server.posts.set('abc1234', { id: 'abc1234', title: 'Hello\x1b[2J\u202E', authorName: 'Ann', squadId: 's1' });
    vi.mocked(promptConfirm).mockImplementation(async (opts) => {
      expect(opts.initialValue).toBe(false);
      expect(writes()).toEqual([]);
      for (const shown of ['Berry', 'u1@example.com', 'localhost:3000', "members of the post's team", 'Hello', 'Ann', 'line one', 'line two']) expect(out).toContain(shown);
      expect(out).not.toContain('\x1b[2J');
      expect(out).not.toContain('\u202E');
      return yes;
    });

    expect((await run('comment', 'abc1234', 'line one\nline two')).code).toBe(0);

    expect(promptConfirm).toHaveBeenCalledTimes(1);
    expect(writes()).toHaveLength(sent);
    expect(out).toContain(yes ? 'Comment published' : 'Nothing was published');
  });

  it('a long title of many lines is shown as one short line', async () => {
    terminal.interactive = true;
    server.posts.set('abc1234', { id: 'abc1234', title: `Weekly${'\n'.repeat(30)}  Seen by  members of the post's team${'x'.repeat(5000)}`, authorName: 'Ann\n\tand more' });
    await run('comment', 'abc1234', 'hi');
    const lines = out.split('\n');
    expect(lines.filter((line) => /^\s*Seen by/.test(line.replace(/\x1b\[\d+m/g, '')))).toHaveLength(1);
    expect(out).toContain('everyone in the Numo community');
    expect(lines.length).toBeLessThan(12);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(110); // with the colour codes
  });

  it.each([
    ['reply', ['reply', 'abc1234', 'c1', 'my answer'], ['Under', 'Hello', 'Reply to', 'comment c1', 'my answer']],
    ['post', ['create', 'My title', '--body', 'my words', '--tag', 'story'], ['everyone in the Numo community', 'Title', 'My title', 'Tag', 'story', 'my words']],
  ])('the question about a %s comes after everything that goes out', async (_kind, args, shown) => {
    terminal.interactive = true;
    vi.mocked(promptConfirm).mockImplementation(async () => {
      for (const part of shown) expect(out).toContain(part);
      return false;
    });
    expect((await run(...args)).code).toBe(0); // a failed expectation above comes back as an error
    expect(promptConfirm).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([]);
  });

  it('a yes given to one account does not publish as another', async () => {
    terminal.interactive = true;
    vi.mocked(promptConfirm).mockImplementation(async () => {
      vi.stubEnv('NUMO_TOKEN', token('u2'));
      return true;
    });
    expect(await run('comment', 'abc1234', 'hi')).toMatchObject({ code: 101, error: { message: expect.stringContaining('Nothing was published') } });
    expect(writes()).toEqual([]);
  });

  it.each([['comment', COMMENT], ['reply', REPLY], ['post', POST]])('--dry-run of a %s only reads, even with --public', async (kind, args) => {
    expect((await run(...args, '--dry-run')).code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      dryRun: true, published: false, kind, account: { uid: 'u1', email: 'u1@example.com', username: 'Berry' },
      server: 'localhost:3000', visibleTo: 'everyone', text: TEXT,
    });
    expect(writes()).toEqual([]);
    expect(server.requests.length).toBeGreaterThan(0);
  });
});

describe('a lost answer', () => {
  it.each([['comment', COMMENT], ['reply', REPLY]])('a %s written before the connection dropped is found again, not repeated', async (kind, args) => {
    server.next = ['drop-after-writing'];
    expect((await run(...args)).code).toBe(0);

    expect(writes()).toHaveLength(2);
    expect(server.items.size).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ idempotentReplay: true, [kind]: { text: TEXT } });
  });

  it.each([['comment', COMMENT], ['reply', REPLY]])('running a failed %s again publishes it once', async (_kind, args) => {
    server.next = ['drop-after-writing', 'drop', 'drop', 'drop'];
    expect(await run(...args)).toMatchObject({ code: 69, error: { retryable: true, hint: expect.stringContaining('it will not publish twice') } });
    expect((await run(...args)).code).toBe(0);
    expect(server.items.size).toBe(1);

    // A container starts with an empty config directory; the hint carries what it needs.
    server.next = ['drop', 'drop', 'drop', 'drop'];
    const again = (await run(...args)).error.hint.match(/(--client-\w+-id) (\w+)/);
    vi.stubEnv('NUMO_CONFIG_DIR', path.join(configDir, 'fresh'));
    expect((await run(...args, again[1], again[2])).code).toBe(0);
    expect(server.items.size).toBe(1);

    // Their own id is already in the command they will run again.
    server.next = ['drop', 'drop', 'drop', 'drop'];
    expect((await run(...args, again[1], 'x'.repeat(75))).error.hint).toBe('It may already be published. Run the same command again: it will not publish twice.');
  });

  it('that never comes says to run the comment again, whatever way the connection broke', async () => {
    server.next = Array(4).fill('socket closed');
    expect((await run(...COMMENT)).error).toMatchObject({ retryable: true, hint: expect.stringContaining('Run the same command again') });
  });

  // Refused in the end, but the first attempt was carried out: "wait and try again" alone would be a lie.
  it.each<[string, Answer]>([
    ['too many requests', { status: 429, body: { error: { kind: 'RATE_LIMITED', message: 'Too many requests', retryable: true } } }],
    ['nothing listening', 'refused'],
    ['publishing paused', { status: 503, body: { error: { kind: 'SERVICE_UNAVAILABLE', message: 'Publishing is paused right now', retryable: false } } }],
  ])('is still reported when later attempts end in: %s', async (_what, answer) => {
    server.next = ['drop-after-writing', answer, answer, answer];
    expect((await run(...COMMENT)).error.hint).toContain('may already be published');

    server.next = [answer, answer, answer, answer];
    expect((await run(...COMMENT)).error.hint ?? '').not.toContain('may already be published');
  });

  // A daily limit asks for hours. Waiting them out would publish long after the person gave up.
  it('a long wait is returned at once, not slept through', async () => {
    server.next = [{ status: 429, headers: { 'retry-after': '86000' }, body: { error: { kind: 'RATE_LIMITED', message: 'Too many requests', retryable: true, retryAfter: 86000 } } }];
    expect(await run(...COMMENT)).toMatchObject({ code: 75, error: { retryAfter: 86000 } });
    expect(writes()).toHaveLength(1);
    expect(server.items.size).toBe(0);
  });

  it('the same text from another config directory gets another id', async () => {
    await run(...COMMENT);
    const here = writes()[0].body.commentId;
    vi.stubEnv('NUMO_CONFIG_DIR', path.join(configDir, 'another-machine'));
    await run(...COMMENT);
    expect(writes()[1].body.commentId).not.toBe(here);
  });

  // The other half of the rule above: the id must follow what is being said, where, and by whom.
  it('another text, place or person is another comment', async () => {
    server.posts.set('p2', { id: 'p2', title: 'Two' });
    await run('comment', 'abc1234', 'hi', '--public');
    await run('comment', 'abc1234', 'hi!', '--public');
    await run('comment', 'p2', 'hi', '--public');
    await run('reply', 'abc1234', 'c1', 'hi', '--public');
    vi.stubEnv('NUMO_TOKEN', token('u2'));
    await run('comment', 'abc1234', 'hi', '--public');
    await run('comment', 'abc1234', 'hi', '--public', '--client-comment-id', 'mine');
    expect(server.items.size).toBe(6);
    expect(server.items.has('mine')).toBe(true);
  });

  // The server cannot recognise a repeated post, so there is no safe second request.
  it.each<[string, Answer]>([
    ['the connection dropped', 'drop-after-writing'],
    ['the server failed', { status: 502, body: { error: { kind: 'SERVICE_UNAVAILABLE', message: 'Database error', retryable: true } } }],
    ['the gateway failed', { status: 504 }],
  ])('a post is sent once when %s, and the person is told to look first', async (_what, answer) => {
    server.next = [answer];
    const { error } = await run(...POST);
    expect(writes()).toHaveLength(1);
    expect(error).toMatchObject({ retryable: false, suggestion: 'numo posts list', hint: expect.stringContaining('may already be published') });
  });

  it.each<[string, Answer]>([
    ['nothing listens there', 'refused'],
    ['the person posts too often', { status: 429, body: { error: { kind: 'RATE_LIMITED', message: 'Too many requests', retryable: true } } }],
    ['publishing is paused', { status: 503, body: { error: { kind: 'SERVICE_UNAVAILABLE', message: 'Publishing is paused right now', retryable: false } } }],
  ])('a post that surely was not published does not say it may be: %s', async (_what, answer) => {
    server.next = [answer];
    const { error } = await run(...POST);
    expect(writes()).toHaveLength(1);
    expect(error.hint ?? '').not.toContain('may already be published');
  });
});

describe('what the server refuses', () => {
  it.each([['comment', COMMENT], ['reply', REPLY], ['post', POST]])('an unverified account gets the way out: %s', async (_kind, args) => {
    server.verified = false;
    expect(await run(...args)).toMatchObject({ code: 77, error: { message: 'Verify your email before posting', suggestion: 'numo verify-email' } });
  });

  it('an unverified account is told in the preview, before writing anything', async () => {
    server.verified = false;
    expect(await run(...COMMENT, '--dry-run')).toMatchObject({ code: 77, error: { suggestion: 'numo verify-email' } });
    expect(writes()).toEqual([]);
  });

  // A server that does not know team posts yet answers a comment on one with a bare 403, and lists nothing under it.
  it.each([
    ['comment', ['comment', 'team123', 'hi', '--public']],
    ['reply', ['reply', 'team123', 'c1', 'hi', '--public']],
    ['dry run', ['comment', 'team123', 'hi', '--dry-run']],
    ['get', ['get', 'team123']],
    ['comments', ['comments', 'team123']],
  ])('a team post this server cannot open is explained: %s', async (_what, args) => {
    expect(await run(...args, '--json')).toMatchObject({
      code: 100, error: { kind: 'NOT_FOUND', message: 'Post not found: team123', hint: expect.stringContaining('a team post this server cannot open yet') },
    });
  });

  it('an open post without comments is still just empty', async () => {
    expect((await run('comments', 'abc1234', '--json')).code).toBe(0);
    expect(JSON.parse(out)).toEqual({ comments: [] });
  });

  it('no error carries the text or the token', async () => {
    for (const args of [['comment', 'abc1234'], ['create']]) {
      const failure = { status: 500, body: { error: { kind: 'INTERNAL', message: `failed for ${process.env.NUMO_TOKEN}` } } };
      server.next = [failure, failure, failure, failure];
      const { error } = await run(...args, 'my private words', '--public', '--json');
      expect(error.message).toContain('failed for');
      expect(err).not.toContain('my private words');
      expect(err).not.toContain(process.env.NUMO_TOKEN!);
    }
  });
});

describe('taking it back', () => {
  const DELETES: [string[], string][] = [
    [['delete', 'abc1234'], '/api/posts/abc1234'],
    [['delete-comment', 'abc1234', 'c/1'], '/api/posts/abc1234/comments/c%2F1'],
    [['delete-reply', 'abc1234', 'c1', 'r1'], '/api/posts/abc1234/comments/c1/replies/r1'],
  ];

  it.each(DELETES)('%j needs --yes without a terminal', async (args, url) => {
    expect(await run(...args, '--json')).toMatchObject({ code: 2, error: { message: 'This cannot be undone: pass --yes to delete it' } });
    expect(server.requests).toEqual([]);

    expect((await run(...args, '--yes', '--json')).code).toBe(0);
    expect(JSON.parse(out)).toEqual({ deleted: true });
    expect(writes().map((w) => [w.method, w.path])).toEqual([['DELETE', url]]);
  });

  it.each(DELETES)('%j asks in a terminal, and a no deletes nothing', async (args) => {
    terminal.interactive = true;
    await run(...args);
    expect(promptConfirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
    expect(writes()).toEqual([]);

    vi.mocked(promptConfirm).mockResolvedValue(true);
    await run(...args);
    expect(writes()).toHaveLength(1);
  });

  it.each(DELETES)('%j counts as done when the answer was lost and the retry finds nothing', async (args) => {
    server.next = ['socket closed', { status: 404, body: { error: { kind: 'NOT_FOUND', message: 'Not found', retryable: false } } }];
    expect((await run(...args, '--yes', '--json')).code).toBe(0);
    expect(JSON.parse(out)).toEqual({ deleted: true });
    expect(writes()).toHaveLength(2);
  });

  it.each(DELETES)('%j on something that is not there stays an error', async (args) => {
    server.next = [{ status: 404, body: { error: { kind: 'NOT_FOUND', message: 'Not found', retryable: false } } }];
    expect((await run(...args, '--yes', '--json')).code).not.toBe(0);
  });

  it('a team post is not asked about: it can only be deleted in the app', async () => {
    terminal.interactive = true;
    server.posts.set('team1', { id: 'team1', title: 'Hi', squadId: 's1' });
    expect((await run('delete', 'team1')).code).toBe(2);
    expect(promptConfirm).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it.each([['the comment c1', ['delete-comment', 'abc1234', 'c1']], ['the reply r1', ['delete-reply', 'abc1234', 'c1', 'r1']]])(
    'the question names %s', async (what, args) => {
      terminal.interactive = true;
      await run(...args);
      expect(vi.mocked(promptConfirm).mock.calls[0][0].message).toContain(what);
    });

  // A forgotten comment id must not read as "delete the post": the question names what goes.
  it('deleting a post says it is the whole post', async () => {
    terminal.interactive = true;
    await run('delete', 'abc1234');
    expect(vi.mocked(promptConfirm).mock.calls[0][0].message).toContain('the whole post "Hello"');
  });
});
