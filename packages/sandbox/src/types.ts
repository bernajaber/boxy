// The contract this package implements lives in @n8n-werk/protocol, so core depends on it rather than on this package.
export type {
  DirEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  IsolatedProgram,
  IsolatedProgramEvents,
  Location,
  Mount,
  Platform,
  RunOptions,
  RunResult,
  Sandbox,
} from '@n8n-werk/protocol';

export type IsolationMode =
  | 'auto'
  | 'seatbelt'
  | 'bubblewrap'
  | 'windows'
  | 'none';

export interface LocalSandboxOptions {
  /** A single folder. Ignored when `mounts` is given. */
  root?: string;
  mounts?: {name: string; path: string}[];
  isolation?: IsolationMode;
  /** `true` is `"full"`, `false` is `"off"`. `"git"` limits ports on macOS and blocks networking on Linux. */
  allowNetwork?: boolean | 'off' | 'git' | 'full';
  maxOutputBytes?: number;
  /** Extra folders mounted read-only inside the Linux sandbox (e.g. learned skill directories). */
  readOnly?: readonly string[];
  /**
   * What neither commands nor file tools may reach, wherever the project is: the app's own keys, database and socket.
   * Each is how a path starts, since copies and half-written files have longer names.
   */
  privatePaths?: readonly string[];
  /** Saved outputs and job logs belonging to this thread, shared across its Bubblewrap sessions. */
  toolOutputFiles?: Set<string>;
}
