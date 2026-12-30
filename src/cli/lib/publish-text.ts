import * as fs from 'fs';
import { Errors } from './errors';
import { stripControl, truncate } from './format';

/** Far above any post or comment the server accepts: a wrong path should not be read whole. */
const MAX_FILE_BYTES = 100_000;

// Control characters (line breaks and tabs are fine), direction overrides, broken surrogate halves,
// "tag" characters, supplementary variation selectors, and any run of three invisible characters.
// Emoji and scripts that need invisible characters never use more than two in a row.
const HIDDEN = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E01EF}]|\p{Cs}|(?![\n\t])\p{Cc}|\p{Default_Ignorable_Code_Point}{3}/u;
// Their honest uses: a flag emoji such as Scotland's, and the exact form of a kanji in a name.
const HONEST = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,6}\u{E007F}|\p{Unified_Ideograph}[\u{E0100}-\u{E01EF}]/gu;

/** Refuses text with hidden characters, naming the first. Emoji and every script pass. */
export function assertVisibleText(text: string, what: string): void {
  const found = HIDDEN.exec(text.replace(HONEST, (seen) => '.'.repeat(seen.length)));
  if (!found) return;
  const line = text.slice(0, found.index).split('\n').length;
  const code = found[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
  throw Errors.invalidInput(`${what} contains a hidden character (U+${code}, line ${line})`, 'Remove it and try again.');
}

/** Someone else's name or title as one short line. */
export const plain = (text: string | null | undefined): string =>
  truncate(stripControl(text ?? '').replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2800\p{Default_Ignorable_Code_Point}]/gu, '').replace(/\s+/g, ' ').trim(), 60);

function decode(bytes: Buffer, what: string): string {
  try {
    // Without its final line break: editors and `echo` add one nobody typed.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r?\n$/, '');
  } catch {
    throw Errors.invalidInput(`${what} is not UTF-8 text`);
  }
}

function readTextFile(path: string): string {
  let bytes: Buffer;
  try {
    const stat = fs.statSync(path);
    if (stat.isFile() && stat.size > MAX_FILE_BYTES) throw Errors.invalidInput('The file is too large to publish');
    bytes = fs.readFileSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!code) throw err;
    throw Errors.invalidInput(`Cannot read the file (${code})`, 'Check the path passed to --file.');
  }
  return decode(bytes, 'The file');
}

export interface TextSources {
  /** Text typed on the command line, by the flag or argument that carried it. */
  inline: Record<string, string | undefined>;
  file?: string;
  stdin?: boolean;
}

/** The text from the one place it was given in, or undefined when it was given nowhere. */
export function readPublishText({ inline, file, stdin }: TextSources): string | undefined {
  const given = [
    ...Object.entries(inline).filter(([, value]) => value !== undefined).map(([name, value]) => ({ name, read: () => value! })),
    ...(file !== undefined ? [{ name: '--file', read: () => readTextFile(file) }] : []),
    ...(stdin ? [{ name: '--stdin', read: () => decode(fs.readFileSync(0), 'The input') }] : []),
  ];
  if (given.length > 1) throw Errors.invalidInput(`Pass the text once: got ${given.map((g) => g.name).join(' and ')}`);
  return given[0]?.read().replace(/\r\n/g, '\n');
}
