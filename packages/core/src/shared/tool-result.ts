import type {
  MemoryProposalRef,
  ScriptStep,
  ToolFileEdit,
} from '@n8n-werk/protocol';

import type {NoteCall} from '../intelligence/context/notes.ts';

/** Hint for how the model boundary (`ToolRunner`) should spill an oversized tool output to disk. */
export interface ToolSpillHint {
  /** Which part the model sees when spilled: `'start'` (default) or `'ends'` (start + end, e.g. for commands). */
  preview?: 'start' | 'ends';
  /** Spill even when small enough to go whole, e.g. because the sandbox truncated it. */
  force?: boolean;
  /** Override the default inline threshold before spilling to disk. */
  maxChars?: number;
}

/** Structured metadata produced by a tool for harness internals (never sent to the model). */
export interface ToolResultMeta {
  /** A tool that can run different actions used a read-only action for this call. */
  readOnly?: boolean;
  /** Line range actually returned by `read_file` (1-based, inclusive). */
  readRange?: {path: string; startLine: number; endLine: number};
  /** The file, first line and text hash when a script returns one file read. */
  scriptRead?: {path: string; startLine: number; hash: string};
  /** File edits made inside a compound tool such as `run_script`, in order. */
  fileEdits?: ToolFileEdit[];
  scriptSteps?: ScriptStep[];
  /** Calls inside a compound tool that wait for the model to read memory rules, which the session adds to the results. */
  heldCalls?: NoteCall[];
  /** Optional spilling hint applied at the model boundary (`ToolRunner`). */
  spill?: ToolSpillHint;
  /** A command that kept running as a background job after its call returned: the job's id. */
  job?: string;
  /** Process exit code when the tool ran a command to completion. */
  exitCode?: number;
  /** The memory proposal the call made, which the transcript shows as a card the user answers when they like. */
  memoryProposal?: MemoryProposalRef;
}

export interface ToolResult {
  ok: boolean;
  /** Instructions prepended only to the model's result, not the transcript event. */
  modelPrefix?: string;
  /** Tool output shared with the model and the transcript. */
  output: string;
  /** One-line summary for UIs. */
  summary: string;
  /**
   * Images the model should see with `output`, e.g. a screenshot. The session stores them outside the history and
   * sends them as images when the model takes images in tool results; otherwise `output` gets a note saying so.
   */
  images?: ToolImage[];
  /** Optional structured metadata for harness guards and tracking (never sent to the model). */
  meta?: ToolResultMeta;
}

/** An image a tool hands the model. */
export interface ToolImage {
  data: Uint8Array;
  /** One of image/png, image/jpeg, image/gif, image/webp. */
  mediaType: string;
}

export const ok = (output: string, summary: string): ToolResult => ({
  ok: true,
  output,
  summary,
});

export const fail = (message: string): ToolResult => ({
  ok: false,
  output: `Error: ${message}`,
  summary: message,
});
