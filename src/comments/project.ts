import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { inspectSource, type AnalyzeOptions, type CommentReport, type SyntaxFailure } from './analyze.js';
import { DEFAULT_EXTENSIONS, PrettierOptionsResolver, RustfmtOptionsResolver, type CommentsConfig } from './config.js';
import { getChanges, listFiles, readBlobs, snapshotChanges } from './git.js';

export interface Scope {
  /**
   * Lists files, directories, `file:line`, or `file:start-end` targets.
   * When empty, the git scope below applies.
   */
  readonly targets?: readonly string[];
  readonly base?: string;

  /**
   * Considers the changes between two commits, written `a..b` or `a...b` like for `git diff`.
   * The files are read as `b` holds them, not as the working tree holds them.
   */
  readonly range?: string;

  /**
   * Considers every comment in the files of the git scope instead of only those on changed lines.
   */
  readonly wholeFiles?: boolean;

  /**
   * Considers every file in the repository instead of only changed lines.
   */
  readonly repo?: boolean;
}

export interface FileAnalysis {
  /**
   * Holds the path relative to the project root, with forward slashes.
   */
  readonly file: string;
  readonly absolute: string;

  /**
   * Holds the analyzed text. For a `range`, that is the text of a commit, which can differ from
   * the file at `absolute`.
   */
  readonly source: string;
  readonly comments: readonly CommentReport[];

  /**
   * Set when the file was skipped because the parser stopped at a syntax error.
   * It has no comments then.
   */
  readonly syntaxError?: SyntaxFailure;
}

type LineFilter = Set<number> | 'all';

interface Candidate {
  readonly filter: LineFilter;

  /**
   * Holds the text of the file, from the working tree or from the commit that a range ends at.
   */
  readonly source: string;
}

const DEFAULT_WIDTH = 80;
const DEFAULT_MAX_WIDTH = 120;
const DEFAULT_SINGLE_LINE_WIDTH = 120;
const DEFAULT_TAB_WIDTH = 2;
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

function toPosix(file: string): string {
  return file.split(path.sep).join('/');
}

function mergeFilter(existing: LineFilter | undefined, next: LineFilter): LineFilter {
  if (existing === 'all' || next === 'all') {
    return 'all';
  }

  return existing ? new Set([...existing, ...next]) : next;
}

function walkDirectory(directory: string, files: string[] = []): string[] {
  const entries = readdirSync(directory, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        walkDirectory(path.join(directory, entry.name), files);
      }
    } else if (entry.isFile()) {
      files.push(path.join(directory, entry.name));
    }
  }

  return files;
}

/**
 * Targets, `repo`, `base`, and `range` each choose the files on their own, so only one may be set.
 */
function checkScope(scope: Scope): void {
  const sources = [(scope.targets?.length ?? 0) > 0, scope.repo === true, scope.base, scope.range];

  if (sources.filter((source) => source !== undefined && source !== false).length > 1) {
    throw new Error('comments: pass only one of targets, --repo, --base, and --range');
  }
}

function overlaps(comment: CommentReport, filter: LineFilter): boolean {
  if (filter === 'all') {
    return true;
  }

  for (let line = comment.startLine; line <= comment.endLine; line += 1) {
    if (filter.has(line)) {
      return true;
    }
  }

  return false;
}

export class Project {
  private readonly _prettier: PrettierOptionsResolver;
  private readonly _rustfmt: RustfmtOptionsResolver;
  private readonly _extensions: ReadonlySet<string>;

  constructor(
    readonly root: string,
    readonly config: CommentsConfig,
    private readonly _options: { readonly isGitRepo: boolean; readonly cwd: string; readonly width?: number },
  ) {
    this._prettier = new PrettierOptionsResolver(root);
    this._rustfmt = new RustfmtOptionsResolver(root);
    this._extensions = new Set(config.extensions ?? DEFAULT_EXTENSIONS);
  }

  relative(absolute: string): string {
    return toPosix(path.relative(this.root, absolute));
  }

  private _isIncluded(absolute: string): boolean {
    if (!this._extensions.has(path.extname(absolute))) {
      return false;
    }

    const relative = this.relative(absolute);
    const matches = (patterns: readonly string[]) => patterns.some((pattern) => path.matchesGlob(relative, pattern));
    const include = this.config.include ?? [];

    return (include.length === 0 || matches(include)) && !matches(this.config.ignore ?? []);
  }

  private _filesIn(directory: string): string[] {
    if (!this._options.isGitRepo) {
      return walkDirectory(directory);
    }

    return listFiles(this.root, [path.relative(this.root, directory) || '.']).map((file) => path.join(this.root, file));
  }

  collect(scope: Scope): Map<string, Candidate> {
    checkScope(scope);

    const files = new Map<string, Candidate>();

    const add = (absolute: string, filter: LineFilter): void => {
      if (!this._isIncluded(absolute) || !existsSync(absolute)) {
        return;
      }

      const existing = files.get(absolute);

      files.set(absolute, {
        filter: mergeFilter(existing?.filter, filter),
        source: existing?.source ?? readFileSync(absolute, 'utf8'),
      });
    };

    if (scope.targets && scope.targets.length > 0) {
      for (const target of scope.targets) {
        const range = /^(.+):(\d+)(?:-(\d+))?$/.exec(target);
        const absolute = path.resolve(this._options.cwd, range ? range[1] : target);

        if (!existsSync(absolute)) {
          throw new Error(`comments: ${target} does not exist`);
        }

        if (statSync(absolute).isDirectory()) {
          for (const file of this._filesIn(absolute)) {
            add(file, 'all');
          }

          continue;
        }

        if (!range) {
          add(absolute, 'all');

          continue;
        }

        const start = Number(range[2]);
        const end = range[3] ? Number(range[3]) : start;

        add(absolute, new Set(Array.from({ length: Math.max(0, end - start + 1) }, (_, offset) => start + offset)));
      }

      return files;
    }

    if (scope.repo) {
      for (const file of this._filesIn(this.root)) {
        add(file, 'all');
      }

      return files;
    }

    if (!this._options.isGitRepo) {
      throw new Error('comments: not a git repository, so pass files or directories explicitly');
    }

    const { lines, blobs } = getChanges(this.root, scope);
    const changed = [...lines].map(([file, filter]) => [file, scope.wholeFiles ? 'all' : filter] as const);

    if (blobs === undefined) {
      for (const [file, filter] of changed) {
        add(path.join(this.root, file), filter);
      }

      return files;
    }

    const committed = changed.flatMap(([file, filter]) => {
      const absolute = path.join(this.root, file);
      const object = blobs.get(file);

      return object !== undefined && this._isIncluded(absolute) ? [{ absolute, filter, object }] : [];
    });

    const sources = readBlobs(
      this.root,
      committed.map(({ object }) => object),
    );

    for (const [index, { absolute, filter }] of committed.entries()) {
      files.set(absolute, { filter, source: sources[index] });
    }

    return files;
  }

  async analyzeFile(
    absolute: string,
    filter: LineFilter = 'all',
    overrides: Pick<AnalyzeOptions, 'exact'> = {},
  ): Promise<FileAnalysis> {
    return this._analyzeSource(absolute, readFileSync(absolute, 'utf8'), filter, overrides);
  }

  private async _analyzeSource(
    absolute: string,
    source: string,
    filter: LineFilter,
    overrides: Pick<AnalyzeOptions, 'exact'> = {},
  ): Promise<FileAnalysis> {
    const isRust = absolute.endsWith('.rs');
    const formatter = isRust ? this._rustfmt.resolve(absolute) : await this._prettier.resolve(absolute);

    const file = this.relative(absolute);
    const width = this._options.width ?? this.config.width ?? formatter.printWidth ?? DEFAULT_WIDTH;

    const maxWidth =
      this.config.maxWidth ??
      Math.max(width, this.config.tolerance === undefined ? DEFAULT_MAX_WIDTH : width + this.config.tolerance);

    const { comments, syntaxError } = inspectSource(source, file, {
      width,
      maxWidth,
      singleLineWidth: this.config.singleLineWidth ?? DEFAULT_SINGLE_LINE_WIDTH,
      tabWidth: formatter.tabWidth ?? DEFAULT_TAB_WIDTH,
      tolerance: Math.min(this.config.tolerance ?? 0, maxWidth - width),
      avoidSentenceOrphans: this.config.avoidSentenceOrphans ?? true,
      style: this.config.style ?? true,
      ...overrides,
    });

    return { file, absolute, source, comments: comments.filter((comment) => overlaps(comment, filter)), syntaxError };
  }

  /**
   * Records the state of every file with uncommitted changes, to compare it with a later
   * snapshot. Returns `undefined` outside of a git repository, where only reading every
   * file would show which ones changed.
   */
  snapshot(): ReadonlyMap<string, string> | undefined {
    return this._options.isGitRepo ? snapshotChanges(this.root) : undefined;
  }

  async analyze(scope: Scope): Promise<FileAnalysis[]> {
    const results: FileAnalysis[] = [];

    for (const [absolute, { filter, source }] of this.collect(scope)) {
      results.push(await this._analyzeSource(absolute, source, filter));
    }

    return results.toSorted((a, b) => a.file.localeCompare(b.file));
  }
}
