/**
 * The execution contract: where an agent's actions take effect. Core's planes depend on this interface; packages such as
 * @n8n-werk/sandbox implement it.
 */

export interface ExecOptions {
  /** Workspace path to run in; defaults to the first mount. */
  cwd?: string;
  /** 0 for no limit, where `Sandbox.longRunning` says it's allowed. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
  /** Runs without OS isolation, with the user's full permissions. Only for commands the user approved running so. */
  unsandboxed?: boolean;
  /** Refuses writes to the workspace and caches too, where the OS isolation can: Seatbelt and Bubblewrap. */
  readOnly?: boolean;
}

export interface ExecResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  truncated: boolean;
  /** The command failed and its output looks like the sandbox refused it something, e.g. a write outside the workspace. */
  sandboxDenied?: boolean;
}

export interface RunOptions {
  /** Absolute directory to run in. */
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Most bytes kept of stdout; more fails the run. 16 MiB by default. */
  maxBuffer?: number;
}

export interface RunResult {
  /** The program's exit code; programs like rg and git use non-zero codes for ordinary outcomes. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface DirEntry {
  name: string;
  dir: boolean;
}

export interface FileStat {
  size: number;
  mtimeMs: number;
}

/** Where commands run, for telling the model. */
export interface Platform {
  os: string;
  release: string;
  shell: string;
}

/** A folder the agent can work in. */
export interface Mount {
  /** First path segment that addresses this folder when the workspace has several. */
  readonly name: string;
  /** Absolute, symlink-resolved folder path. */
  readonly path: string;
}

export interface Location {
  mount: Mount;
  /** Absolute, symlink-resolved path inside the mount. */
  abs: string;
}

/** A program started by `Sandbox.isolate`. It doesn't keep this process running unless told to with `ref`. */
export interface IsolatedProgram {
  /** Sends a value as one line of JSON on the program's standard input. */
  send(message: unknown): void;
  kill(): void;
  ref(): void;
  unref(): void;
}

export interface IsolatedProgramEvents {
  /** A line of JSON the program printed. Don't trust it: code in the program may have been written to deceive. */
  message(value: unknown): void;
  /** The program ended, or couldn't start. */
  exit(reason: string): void;
}

/**
 * The folders an agent may read and write. With one mount, workspace paths are relative to it.
 * With several, they start with a mount name ("api/src/index.ts"), as if the folders sat side by side.
 */
export interface Sandbox {
  readonly mounts: readonly Mount[];
  /** Human-readable description of the isolation in effect. */
  readonly description: string;
  /** Resolves a workspace path to an absolute one, throwing if it falls outside every mount. */
  resolve(workspacePath: string): string;
  /**
   * Points the sandbox at other folders mid-session, e.g. when its thread moves to a worktree. Validates first, so a
   * bad list changes nothing. Absent where folders can't change without a new sandbox. `unrelated` when the new
   * folders aren't copies of the old ones (another project's): the old ones are then just outside the workspace,
   * rather than refused as moved.
   */
  retarget?(mounts: readonly Mount[], opts?: {unrelated?: boolean}): void;
  /** Like `resolve`, except the root of a multi-folder workspace expands to every mount. */
  locate(workspacePath: string): Location[];
  readFile(workspacePath: string): Promise<string>;
  /** A file's bytes as they are, e.g. to tell an image or other binary file from text. Absent where only text can be read. */
  readBytes?(workspacePath: string): Promise<Uint8Array>;
  writeFile(workspacePath: string, data: string): Promise<void>;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  /**
   * Runs a program directly, without a shell, for the harness's own read-only lookups (rg, git status). Rejects with an
   * error whose `code` is "ENOENT" when the program isn't installed; a non-zero exit is a result, not an error.
   */
  run(
    file: string,
    args: readonly string[],
    opts: RunOptions,
  ): Promise<RunResult>;
  /** The entries of an absolute directory. */
  readDir(abs: string): Promise<DirEntry[]>;
  /** Size and modification time of an absolute path, or undefined when nothing is there. */
  stat(abs: string): Promise<FileStat | undefined>;
  /** Reads an absolute path the harness itself wrote or chose, such as a saved tool output or AGENTS.md. */
  readAbsolute(abs: string): Promise<string>;
  /**
   * Starts a Node program, given as source text, on the host's own machine but with no use of it: no files, network or
   * other programs. All it can do is compute and exchange lines of JSON. For code the model wrote.
   */
  isolate(source: string, on: IsolatedProgramEvents): IsolatedProgram;
  readonly platform: Platform;
  /**
   * For a path outside every mount and every folder allowed so far: the folder that would have to be allowed to reach
   * it (its git repository, else its own folder). Undefined when the path is already reachable. Sandboxes without it
   * never reach outside their mounts.
   */
  outsideFolder?(workspacePath: string): string | undefined;
  /** Lets file tools reach, and shell commands write, an absolute folder outside the mounts. */
  allowFolder?(dir: string): void;
  /**
   * `exec` can run without a time limit (`timeoutMs: 0`) and streams output as it prints, so a command can be left
   * running in the background.
   */
  readonly longRunning?: boolean;
  /** Commands run under OS isolation that `ExecOptions.unsandboxed` can lift. */
  readonly canEscalate?: boolean;
}
