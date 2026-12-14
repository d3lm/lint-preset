import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Maps each file to its changed lines (1-based), or to `all` when every line counts as changed,
 * e.g. for untracked files.
 */
export type ChangedLines = Map<string, Set<number> | 'all'>;

export interface DiffScope {
  /**
   * Compare the working tree against the merge base with this ref instead of `HEAD`.
   */
  readonly base?: string;

  /**
   * Compare two commits instead of the working tree, written `a..b` or `a...b` like for `git diff`.
   */
  readonly range?: string;
}

export interface Changes {
  readonly lines: ChangedLines;

  /**
   * Maps the changed files of a range to their blobs in the commit that it ends at.
   * Without it, the changed lines are in the working tree.
   */
  readonly blobs?: ReadonlyMap<string, string>;
}

function git(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });

  // both are null when git itself could not be spawned, and `error` says why git failed to finish
  const stdout = (result.stdout as string | null) ?? '';
  const stderr = result.error?.message ?? (result.stderr as string | null) ?? '';

  return { ok: result.status === 0, stdout, stderr };
}

function gitOrThrow(cwd: string, args: readonly string[]): string {
  const result = git(cwd, args);

  if (!result.ok) {
    throw new Error(`comments: \`git ${args.join(' ')}\` failed: ${result.stderr.trim()}`);
  }

  return result.stdout;
}

/**
 * Splits `-z` output, whose paths are never quoted, unlike line output for names with quotes
 * or control characters.
 */
function splitPaths(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

/**
 * Unquotes a path that git wrote as a C-style string, like `"b/say \"hi\".ts"`.
 * `core.quotePath=false` only stops quoting of non-ASCII names, so quotes,
 * backslashes, and control characters still get quoted.
 */
function unquotePath(value: string): string {
  if (!value.startsWith('"')) {
    return value;
  }

  try {
    return JSON.parse(value) as string;
  } catch {
    return value;
  }
}

export function findRepoRoot(cwd: string): string | undefined {
  const result = git(cwd, ['rev-parse', '--show-toplevel']);

  return result.ok ? result.stdout.trim() : undefined;
}

/**
 * Counts every added line as changed. A run of removed lines without added lines marks the lines on
 * both sides of it, since it changes the comment it was part of. Context lines count as unchanged,
 * so any amount of context between or around the changes gives the same lines.
 */
export function parseUnifiedDiff(diff: string): ChangedLines {
  const changed: ChangedLines = new Map();

  let lines: Set<number> | undefined;

  /**
   * Counts lines left in the hunk, since an added line like `++ x` shows up as `+++ x` and looks
   * like a header.
   */
  let oldPending = 0;
  let newPending = 0;

  // the line in the new file that the next added or context line has
  let next = 0;
  let removed = false;
  let added = false;

  const endRun = (): void => {
    if (removed && !added) {
      lines?.add(next - 1);
      lines?.add(next);
    }

    removed = false;
    added = false;
  };

  for (const line of diff.split('\n')) {
    if (oldPending > 0 || newPending > 0) {
      if (line.startsWith('+')) {
        newPending -= 1;
        added = true;
        lines?.add(next);
        next += 1;
      } else if (line.startsWith('-')) {
        oldPending -= 1;
        removed = true;
      } else if (line.startsWith(' ') || line === '') {
        // `diff.suppressBlankEmpty` drops the space of a blank context line
        endRun();

        oldPending -= 1;
        newPending -= 1;
        next += 1;
      }

      continue;
    }

    endRun();

    if (line.startsWith('+++ ')) {
      const target = unquotePath(line.slice(4).replace(/\t$/, ''));

      if (target === '/dev/null') {
        lines = undefined;

        continue;
      }

      const file = target.startsWith('b/') ? target.slice(2) : target;

      lines = new Set();

      changed.set(file, lines);

      continue;
    }

    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);

    if (!hunk) {
      continue;
    }

    const start = Number(hunk[2]);
    const count = hunk[3] ? Number(hunk[3]) : 1;

    oldPending = hunk[1] ? Number(hunk[1]) : 1;
    newPending = count;

    // a hunk without lines in the new file names the line before the removed lines
    next = count === 0 ? start + 1 : start;
  }

  endRun();

  return changed;
}

function hasHead(root: string): boolean {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
}

const OBJECT_ID = /^[\da-f]{40}(?:[\da-f]{24})?$/;

interface Commit {
  /**
   * Holds the revision as it was given, for messages.
   */
  readonly revision: string;
  readonly id: string;
}

/**
 * Resolves the revision before it peels the result to a commit, since a suffix like `^{commit}`
 * would become part of a revision like `:/message`.
 */
function resolveCommit(root: string, revision: string): Commit {
  const object = git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', revision]);

  const commit =
    object.ok && OBJECT_ID.test(object.stdout.trim())
      ? git(root, ['rev-parse', '--verify', '--quiet', `${object.stdout.trim()}^{commit}`])
      : undefined;

  if (!commit?.ok) {
    throw new Error(`comments: ${revision} is not a commit`);
  }

  return { revision, id: commit.stdout.trim() };
}

function mergeBase(root: string, left: Commit, right: Commit): string {
  const result = git(root, ['merge-base', left.id, right.id]);

  if (!result.ok) {
    throw new Error(`comments: ${left.revision} and ${right.revision} have no merge base`);
  }

  return result.stdout.trim();
}

/**
 * Reads `a..b` as the changes from `a` to `b`, and `a...b` as the changes from the merge base of
 * both to `b`, like `git diff` does. A side that is left out stands for `HEAD`.
 */
function resolveRange(root: string, range: string): { from: string; to: string } {
  const match = /^(.*?)(\.\.\.?)(.*)$/s.exec(range);

  if (!match) {
    throw new Error(`comments: --range expects a..b or a...b, got ${range}`);
  }

  const [, left, dots, right] = match;
  const from = resolveCommit(root, left === '' ? 'HEAD' : left);
  const to = resolveCommit(root, right === '' ? 'HEAD' : right);

  return { from: dots === '...' ? mergeBase(root, from, to) : from.id, to: to.id };
}

const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/**
 * Maps the files that differ between two commits to their blobs in `to`. Deleted files, symlinks,
 * and submodules have no text there, so they are left out.
 */
function listChangedBlobs(root: string, from: string, to: string): Map<string, string> {
  const fields = splitPaths(gitOrThrow(root, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', from, to, '--']));
  const blobs = new Map<string, string>();

  // each file comes as `:<old mode> <new mode> <old blob> <new blob> <status>`, then its path
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, mode, , object] = fields[index].slice(1).split(' ');

    if (REGULAR_FILE_MODES.has(mode)) {
      blobs.set(fields[index + 1], object);
    }
  }

  return blobs;
}

/**
 * Returns the text of each blob, in the order of `objects`. The blobs are as large as the files in
 * scope, which the analysis holds in memory anyway, so their size has no cap.
 */
export function readBlobs(root: string, objects: readonly string[]): string[] {
  if (objects.length === 0) {
    return [];
  }

  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: `${objects.join('\n')}\n`,
    maxBuffer: Infinity,
  });

  // the status is null when git itself could not be spawned
  if (result.status !== 0) {
    const reason = result.error?.message ?? result.stderr.toString();

    throw new Error(`comments: \`git cat-file --batch\` failed: ${reason.trim()}`);
  }

  const output = result.stdout;
  const texts: string[] = [];

  let offset = 0;

  // each blob comes as a line `<object> blob <size>`, then its bytes and a newline
  for (const object of objects) {
    const headerEnd = output.indexOf('\n', offset);
    const [name, type, size] = output.toString('utf8', offset, Math.max(headerEnd, offset)).split(' ');
    const start = headerEnd + 1;
    const end = start + Number(size);

    if (headerEnd === -1 || name !== object || type !== 'blob' || !Number.isInteger(end) || end > output.length) {
      throw new Error(`comments: git could not read the blob ${object}`);
    }

    texts.push(output.toString('utf8', start, end));

    offset = end + 1;
  }

  return texts;
}

export function listUntrackedFiles(root: string): string[] {
  return splitPaths(gitOrThrow(root, ['ls-files', '-z', '--others', '--exclude-standard']));
}

export function listFiles(root: string, paths: readonly string[] = []): string[] {
  return splitPaths(gitOrThrow(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths]));
}

const MAX_HASHED_BYTES = 1024 * 1024;

/**
 * Describes a file by its content, so that saving it again without a change doesn't count as an
 * edit. A file that is too large to read for that is described by its size and the time of its
 * last change instead.
 */
function fileState(absolute: string): string {
  try {
    const stats = statSync(absolute);

    if (!stats.isFile()) {
      return 'no file';
    }

    return stats.size > MAX_HASHED_BYTES
      ? `${stats.size} bytes, changed at ${stats.mtimeMs}`
      : createHash('sha1').update(readFileSync(absolute)).digest('hex');
  } catch {
    return 'missing';
  }
}

/**
 * Maps every file that differs from `HEAD` or is untracked to its state. Any edit to the working
 * tree shows up as a difference between two of these snapshots, including an edit that brings
 * a file back to its committed text, since that file is then missing from the later snapshot.
 * Returns `undefined` when git can't list the files.
 */
export function snapshotChanges(root: string): Map<string, string> | undefined {
  try {
    const tracked = hasHead(root)
      ? splitPaths(gitOrThrow(root, ['diff', '-z', '--name-only', '--no-renames', 'HEAD']))
      : splitPaths(gitOrThrow(root, ['ls-files', '-z', '--cached']));

    const files = new Set([...tracked, ...listUntrackedFiles(root)]);

    return new Map([...files].map((file) => [file, fileState(path.join(root, file))]));
  } catch {
    return undefined;
  }
}

/**
 * Explicit prefixes keep `diff.noprefix` and `diff.mnemonicPrefix` from changing `+++ b/<file>`.
 * `--no-textconv` keeps a filter from numbering lines of text other than the analyzed text, and
 * `--submodule=short` keeps `diff.submodule` from adding the files of submodules.
 */
const DIFF_FLAGS = [
  'diff',
  '-U0',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

export function getChanges(root: string, scope: DiffScope = {}): Changes {
  if (scope.range !== undefined) {
    const { from, to } = resolveRange(root, scope.range);

    return {
      lines: parseUnifiedDiff(gitOrThrow(root, [...DIFF_FLAGS, from, to, '--'])),
      blobs: listChangedBlobs(root, from, to),
    };
  }

  if (!hasHead(root)) {
    return { lines: new Map(listFiles(root).map((file) => [file, 'all'] as const)) };
  }

  const from =
    scope.base === undefined ? 'HEAD' : mergeBase(root, resolveCommit(root, scope.base), resolveCommit(root, 'HEAD'));

  const lines = parseUnifiedDiff(gitOrThrow(root, [...DIFF_FLAGS, from, '--']));

  for (const file of listUntrackedFiles(root)) {
    lines.set(file, 'all');
  }

  return { lines };
}
