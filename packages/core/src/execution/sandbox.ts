import type {Sandbox as ProtocolSandbox} from '@n8n-werk/protocol';

/**
 * The execution plane as core sees it. The contract lives in @n8n-werk/protocol so implementations (@n8n-werk/sandbox) and
 * core both depend on it, never on each other.
 */
export interface Sandbox extends ProtocolSandbox {
  /** Sandboxes with private temp directories opt in to per-thread saved output access. */
  readonly toolOutputFiles?: Set<string>;
}

/**
 * The workspace as the intelligence plane may see it: it can look, and run the harness's own read-only lookups (git
 * status, rg), but it can't write files or run commands. Acting on the workspace is the control plane's job, through tools.
 */
export type WorkspaceView = Omit<
  ProtocolSandbox,
  'writeFile' | 'exec' | 'isolate'
>;
