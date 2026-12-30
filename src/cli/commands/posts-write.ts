import { createHmac, randomUUID } from 'crypto';
import type { Command } from 'commander';
import pc from 'picocolors';
import { runCreate, runGet, runWrite, type GlobalOpts } from '../lib/actions';
import { API_BASE } from '../lib/api-base';
import { localSecret } from '../lib/dirs';
import { CliError, ErrorKind, Errors, ExitCode } from '../lib/errors';
import { promptConfirm, promptForMissing, promptText } from '../lib/prompts';
import { assertVisibleText, plain, readPublishText } from '../lib/publish-text';
import { isQuietMode } from '../lib/quiet';
import { SYM } from '../lib/symbols';
import { currentUid, requireAuth } from '../lib/uid';
import { getMe } from '../services/me';
import { getProfile } from '../services/profile';
import { createPost, deletePost, getPost } from '../services/posts';
import { createComment, deleteComment } from '../services/comments';
import { createReply, deleteReply } from '../services/replies';
import { POST_TAGS, type CommentCreateResponse, type PostCreateResponse, type ReplyCreateResponse } from '../types/api';

interface PublishOpts extends GlobalOpts {
  public?: boolean;
  dryRun?: boolean;
}

const unverified = () =>
  new CliError(ErrorKind.AUTH_FORBIDDEN, 'Verify your email before posting', ExitCode.NO_PERM, { suggestion: 'numo verify-email' });

const cannotOpen = (postId: string) =>
  new CliError(ErrorKind.NOT_FOUND, `Post not found: ${plain(postId)}`, ExitCode.NOT_FOUND, {
    hint: 'It was deleted, belongs to a team you are not in, or is a team post this server cannot open yet.',
  });

/** The post, or why it cannot be opened. */
export async function openPost(postId: string) {
  return getPost(postId).catch((err) => {
    throw err instanceof CliError && err.kind === ErrorKind.NOT_FOUND ? cannotOpen(postId) : err;
  });
}

/** A refusal by the server, said so that the person knows what to do next. */
async function explain(err: unknown, postId?: string): Promise<never> {
  const kind = err instanceof CliError ? err.kind : undefined;
  if (kind === ErrorKind.AUTH_FORBIDDEN && (await getMe().catch(() => null))?.verified === false) throw unverified();
  if (postId && (kind === ErrorKind.AUTH_FORBIDDEN || kind === ErrorKind.NOT_FOUND)) {
    await openPost(postId).catch((reason) => {
      if (reason instanceof CliError && reason.kind === ErrorKind.NOT_FOUND) throw reason;
    });
  }
  throw err;
}

const REFUSED = new Set([
  ErrorKind.AUTH_REQUIRED, ErrorKind.AUTH_EXPIRED, ErrorKind.AUTH_FORBIDDEN, ErrorKind.INVALID_INPUT,
  ErrorKind.NOT_FOUND, ErrorKind.CONFLICT, ErrorKind.CONFIG_ERROR,
]);
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

/** Whether the server may have published before the answer was lost. */
function mayBePublished(err: CliError): boolean {
  if (REFUSED.has(err.kind)) return false;
  const cause = err.options.cause as { code?: string; mayBeDone?: boolean } | undefined;
  if (cause?.mayBeDone) return true; // refused at last, but an earlier attempt had no answer
  if (err.kind === ErrorKind.RATE_LIMITED) return false;
  if (err.kind === ErrorKind.SERVICE_UNAVAILABLE && err.options.retryable === false) return false;
  return !NEVER_SENT.has(cause?.code ?? '');
}

/**
 * The same person sending the same text to the same place gets the same id, and the server keeps one
 * item per id: running a command again after a lost answer cannot publish twice. The id
 * differs between machines.
 */
function stableId(...parts: string[]): string {
  const uid = currentUid();
  return uid ? createHmac('sha256', localSecret()).update(JSON.stringify([uid, ...parts])).digest('hex').slice(0, 24) : randomUUID();
}

/** Publishing is visible to other people, so it never happens as a side effect of leaving a flag out. */
function requireConsent(opts: PublishOpts): void {
  if (opts.public || opts.dryRun || !isQuietMode(opts)) return;
  throw new CliError(ErrorKind.MISSING_ARGUMENT, 'Other people will see this: pass --public to publish it', ExitCode.USAGE, {
    hint: 'Nothing was sent. Use --dry-run to see the account, the place and the full text first.',
  });
}

interface Draft {
  kind: 'post' | 'comment' | 'reply';
  postId?: string;
  commentId?: string;
  title?: string;
  text: string;
  tag?: string;
}

/** Who is about to say what, and where. Reads only. */
async function preview(draft: Draft) {
  const [me, profile, post] = await Promise.all([getMe(), getProfile(), draft.postId ? openPost(draft.postId) : undefined]);
  if (me.verified === false) throw unverified();
  return {
    dryRun: true,
    published: false,
    kind: draft.kind,
    account: { uid: me.uid, email: me.email, username: profile.username },
    server: new URL(API_BASE).host,
    visibleTo: post?.squadId ? 'team' : 'everyone',
    ...(post && { post: { id: post.id, title: post.title, authorName: post.authorName ?? null } }),
    ...(draft.commentId && { commentId: draft.commentId }),
    ...(draft.title !== undefined && { title: draft.title, tag: draft.tag }),
    text: draft.text,
  };
}

function printPreview(p: Awaited<ReturnType<typeof preview>>): void {
  const row = (label: string, value: string) => console.log(`  ${pc.dim(label.padEnd(8))} ${value}`);
  console.log('');
  row('As', `${pc.bold(plain(p.account.username) || '(no name)')} ${pc.dim(plain(p.account.email))}`);
  if (p.server !== 'api.numo.ai') row('Server', pc.yellow(plain(p.server)));
  row('Seen by', p.visibleTo === 'team' ? "members of the post's team" : 'everyone in the Numo community');
  if (p.post) row('Under', `${plain(p.post.title)} ${pc.dim(`by ${plain(p.post.authorName) || 'unknown'}`)}`);
  if (p.commentId) row('Reply to', pc.dim(`comment ${plain(p.commentId)}`));
  if (p.title !== undefined) row('Title', pc.bold(p.title));
  if (p.tag) row('Tag', p.tag);
  console.log('');
  for (const line of p.text ? p.text.split('\n') : []) console.log(`  ${pc.dim('|')} ${line}`);
  console.log('');
}

/** Runs `send` once the person, or `--public`, has agreed. */
async function publish(opts: PublishOpts, draft: Draft, send: () => Promise<void>): Promise<void> {
  assertVisibleText(draft.text, 'The text');
  if (opts.dryRun) {
    await runGet({ global: opts, fn: () => preview(draft), spinnerMessage: 'Checking...', onInteractive: (p) => {
      printPreview(p);
      console.log(pc.dim('  Dry run: nothing was published.\n'));
    } });
    return;
  }
  if (!opts.public) {
    const shown = await preview(draft);
    printPreview(shown);
    if (!(await promptConfirm({ message: 'Publish it?', initialValue: false }))) {
      console.log(pc.dim('  Cancelled. Nothing was published.'));
      return;
    }
    // Someone may have signed in as another person in a second terminal while the question was open.
    if ((currentUid() ?? shown.account.uid) !== shown.account.uid) {
      throw new CliError(ErrorKind.CONFLICT, 'The account changed while you were deciding. Nothing was published', ExitCode.CONFLICT);
    }
  }
  await send();
}

const published = (what: string, id: string, replay: boolean | undefined, undo: string) => {
  console.log(`\n  ${pc.green(SYM.check)} ${replay ? `${what} was already published` : `${what} published`}  ${pc.dim(id)}`);
  console.log(`    ${pc.dim(`Take it back with: ${undo}`)}\n`);
};

/** A comment or reply: retried and rerun safely under its own id. `madeId` is the flag that repeats an id the person did not choose. */
async function sendUnder<T>(postId: string, madeId: string | undefined, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CliError && mayBePublished(err)) {
      throw new CliError(err.kind, err.message, err.exitCode, {
        ...err.options,
        retryable: true,
        hint: `It may already be published. Run the same command again${madeId ? ` with ${madeId}` : ''}: it will not publish twice.`,
      });
    }
    return explain(err, postId);
  }
}

/** The server has no duplicate key for posts, so an unclear outcome is reported, never retried. */
async function sendPost(fn: () => Promise<PostCreateResponse>): Promise<PostCreateResponse> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CliError && mayBePublished(err)) {
      throw new CliError(err.kind, err.message, err.exitCode, {
        suggestion: 'numo posts list',
        hint: 'The post may already be published. Look for it before trying again: a second run creates a second post.',
        retryable: false,
      });
    }
    return explain(err);
  }
}

async function commentText(opts: { text?: string; file?: string; stdin?: boolean } & GlobalOpts, words: string[]): Promise<string> {
  const given = readPublishText({
    inline: { 'the text argument': words.length ? words.join(' ') : undefined, '--text': opts.text },
    file: opts.file,
    stdin: opts.stdin,
  });
  const text = given ?? (isQuietMode(opts) ? undefined : await promptText({ message: 'Text', required: true }));
  if (text === undefined) throw Errors.missingArg('Text', 'text');
  if (!text.trim()) throw Errors.invalidInput('The text is empty');
  return text;
}

/** A delete whose answer was lost is retried, and the retry finds nothing: it is gone, as asked. */
async function sendDelete<T>(fn: () => Promise<T>): Promise<T | { deleted: true }> {
  return fn().catch((err) => {
    const cause = err instanceof CliError ? (err.options.cause as { mayBeDone?: boolean } | undefined) : undefined;
    if (cause?.mayBeDone && err.kind === ErrorKind.NOT_FOUND) return { deleted: true as const };
    return explain(err);
  });
}

/** Deleting cannot be undone, and an agent has nobody to ask. */
async function confirmDelete(opts: { yes?: boolean } & GlobalOpts, what: string): Promise<boolean> {
  if (opts.yes) return true;
  if (isQuietMode(opts)) {
    throw new CliError(ErrorKind.MISSING_ARGUMENT, 'This cannot be undone: pass --yes to delete it', ExitCode.USAGE);
  }
  const confirmed = await promptConfirm({ message: `Delete ${what}? This cannot be undone.`, initialValue: false });
  if (!confirmed) console.log(pc.dim('  Cancelled.'));
  return confirmed;
}

const PUBLIC_FLAG = ['--public', 'Agree that other people will see it (required without a terminal)'] as const;
const DRY_RUN_FLAG = ['--dry-run', 'Show the account, the place and the full text without publishing'] as const;
const YES_FLAG = ['--yes', 'Skip the confirmation (required without a terminal)'] as const;

export function registerPostWriteCommands(posts: Command): void {
  posts
    .command('create [title...]')
    .description('Publish a post to the community')
    .option('--title <title>', 'Post title (or pass it as an argument)')
    .option('--body <text>', 'Post text')
    .option('--file <path>', 'Read the post text from a file')
    .option('--stdin', 'Read the post text from stdin')
    .option('--tag <tag>', `One of: ${POST_TAGS.join(', ')}`, 'other')
    .option(...PUBLIC_FLAG)
    .option(...DRY_RUN_FLAG)
    .addHelpText('after', `
Examples:
  $ numo posts create "What helped me today" --body "A timer and tea."
  $ numo posts create "My week" --file week.md --tag story --dry-run
  $ numo posts create "My week" --file week.md --tag story --public --json

A post has no duplicate protection: if the connection drops, check numo posts list before running it again.`)
    .action(async function (this: Command, words: string[]) {
      const opts = this.optsWithGlobals();
      requireAuth();
      requireConsent(opts);
      if (!POST_TAGS.includes(opts.tag)) throw Errors.invalidInput(`--tag must be one of: ${POST_TAGS.join(', ')}`);

      const givenTitle = readPublishText({ inline: { 'the title argument': words.length ? words.join(' ') : undefined, '--title': opts.title } });
      const title = givenTitle ?? (isQuietMode(opts) ? undefined : await promptText({ message: 'Title', required: true }));
      if (title === undefined) throw Errors.missingArg('Title', 'title');
      if (!title.trim()) throw Errors.invalidInput('The title is empty');
      if (/[\n\t]/.test(title)) throw Errors.invalidInput('The title must be one line');
      assertVisibleText(title, 'The title');

      const givenBody = readPublishText({ inline: { '--body': opts.body }, file: opts.file, stdin: opts.stdin });
      const body = givenBody ?? (isQuietMode(opts) || givenTitle !== undefined ? '' : await promptText({ message: 'Text (enter to skip)' })) ?? '';

      await publish(opts, { kind: 'post', title, text: body, tag: opts.tag }, () => runCreate({
        global: opts,
        fn: () => sendPost(() => createPost({ title, body, tag: opts.tag })),
        dataKey: 'post',
        spinnerMessage: 'Publishing...',
        onInteractive: (post) => published('Post', String(post.id), false, `numo posts delete ${post.id}`),
      }));
    });

  posts
    .command('comment [postId] [text...]')
    .description('Publish a comment on a post')
    .option('--text <text>', 'Comment text (or pass it as an argument)')
    .option('--file <path>', 'Read the text from a file')
    .option('--stdin', 'Read the text from stdin')
    .option('--client-comment-id <id>', 'Your own id for the comment: the same id is never published twice')
    .option(...PUBLIC_FLAG)
    .option(...DRY_RUN_FLAG)
    .addHelpText('after', `
Examples:
  $ numo posts comment abc1234 "Thank you, this helped"
  $ numo posts comment abc1234 --file answer.md --dry-run
  $ cat answer.md | numo posts comment abc1234 --stdin --public --json

Running the same command again on this computer does not publish a second comment. To repeat a text on purpose, pass a new --client-comment-id.`)
    .action(async function (this: Command, postIdArg: string | undefined, words: string[]) {
      const opts = this.optsWithGlobals();
      requireAuth();
      requireConsent(opts);
      const postId = await promptForMissing({ value: postIdArg, message: 'Post ID' });
      const text = await commentText(opts, words);
      const commentId = opts.clientCommentId ?? stableId('comment', postId, text);

      await publish(opts, { kind: 'comment', postId, text }, () => runCreate<CommentCreateResponse>({
        global: opts,
        fn: () => sendUnder(postId, opts.clientCommentId ? undefined : `--client-comment-id ${commentId}`, () => createComment(postId, { commentId, text })),
        dataKey: 'comment',
        spinnerMessage: 'Publishing...',
        onInteractive: (comment, payload) =>
          published('Comment', String(comment.id), payload.idempotentReplay, `numo posts delete-comment ${postId} ${comment.id}`),
      }));
    });

  posts
    .command('reply [postId] [commentId] [text...]')
    .description('Publish a reply to a comment')
    .option('--text <text>', 'Reply text (or pass it as an argument)')
    .option('--file <path>', 'Read the text from a file')
    .option('--stdin', 'Read the text from stdin')
    .option('--client-reply-id <id>', 'Your own id for the reply: the same id is never published twice')
    .option(...PUBLIC_FLAG)
    .option(...DRY_RUN_FLAG)
    .addHelpText('after', `
Examples:
  $ numo posts comments abc1234                          # find the comment id
  $ numo posts reply abc1234 <commentId> "Same here"
  $ numo posts reply abc1234 <commentId> --file answer.md --public --json

Running the same command again on this computer does not publish a second reply. To repeat a text on purpose, pass a new --client-reply-id.`)
    .action(async function (this: Command, postIdArg: string | undefined, commentIdArg: string | undefined, words: string[]) {
      const opts = this.optsWithGlobals();
      requireAuth();
      requireConsent(opts);
      const postId = await promptForMissing({ value: postIdArg, message: 'Post ID' });
      const commentId = await promptForMissing({ value: commentIdArg, message: 'Comment ID' });
      const text = await commentText(opts, words);
      const replyId = opts.clientReplyId ?? stableId('reply', postId, commentId, text);

      await publish(opts, { kind: 'reply', postId, commentId, text }, () => runCreate<ReplyCreateResponse>({
        global: opts,
        fn: () => sendUnder(postId, opts.clientReplyId ? undefined : `--client-reply-id ${replyId}`, () => createReply(postId, commentId, { replyId, text })),
        dataKey: 'reply',
        spinnerMessage: 'Publishing...',
        onInteractive: (reply, payload) =>
          published('Reply', String(reply.id), payload.idempotentReplay, `numo posts delete-reply ${postId} ${commentId} ${reply.id}`),
      }));
    });

  posts
    .command('delete [postId]')
    .description('Delete your own post')
    .option(...YES_FLAG)
    .action(async function (this: Command, postIdArg?: string) {
      const opts = this.optsWithGlobals();
      requireAuth();
      const postId = await promptForMissing({ value: postIdArg, message: 'Post ID' });
      let what = '';
      if (!opts.yes && !isQuietMode(opts)) {
        const post = await openPost(postId);
        if (post.squadId) {
          throw new CliError(ErrorKind.INVALID_INPUT, 'A team post cannot be deleted here', ExitCode.USAGE, { hint: 'Delete it in the Numo app.' });
        }
        what = `the whole post "${plain(post.title)}"`;
      }
      if (!(await confirmDelete(opts, what))) return;
      await runWrite({
        global: opts,
        fn: () => sendDelete(() => deletePost(postId)),
        spinnerMessage: 'Deleting...',
        onInteractive: () => console.log(`\n  ${pc.red(SYM.cross)} Post deleted\n`),
      });
    });

  posts
    .command('delete-comment [postId] [commentId]')
    .description('Delete your own comment')
    .option(...YES_FLAG)
    .action(async function (this: Command, postIdArg?: string, commentIdArg?: string) {
      const opts = this.optsWithGlobals();
      requireAuth();
      const postId = await promptForMissing({ value: postIdArg, message: 'Post ID' });
      const commentId = await promptForMissing({ value: commentIdArg, message: 'Comment ID' });
      if (!(await confirmDelete(opts, `the comment ${plain(commentId)}`))) return;
      await runWrite({
        global: opts,
        fn: () => sendDelete(() => deleteComment(postId, commentId)),
        spinnerMessage: 'Deleting...',
        onInteractive: () => console.log(`\n  ${pc.red(SYM.cross)} Comment deleted\n`),
      });
    });

  posts
    .command('delete-reply [postId] [commentId] [replyId]')
    .description('Delete your own reply')
    .option(...YES_FLAG)
    .action(async function (this: Command, postIdArg?: string, commentIdArg?: string, replyIdArg?: string) {
      const opts = this.optsWithGlobals();
      requireAuth();
      const postId = await promptForMissing({ value: postIdArg, message: 'Post ID' });
      const commentId = await promptForMissing({ value: commentIdArg, message: 'Comment ID' });
      const replyId = await promptForMissing({ value: replyIdArg, message: 'Reply ID' });
      if (!(await confirmDelete(opts, `the reply ${plain(replyId)}`))) return;
      await runWrite({
        global: opts,
        fn: () => sendDelete(() => deleteReply(postId, commentId, replyId)),
        spinnerMessage: 'Deleting...',
        onInteractive: () => console.log(`\n  ${pc.red(SYM.cross)} Reply deleted\n`),
      });
    });
}
