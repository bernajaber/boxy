import {z} from 'zod';

import {
  ApprovalPolicy,
  MessageWhileRunning,
  ModelKeySource,
  ModelReasoning,
  NetworkAccess,
  PermissionRule,
  SubagentAccess,
} from '../index.ts';
import {AgentSessionAgent} from './agent-sessions.ts';

/**
 * A thread exported to one `.loopthread` file (a zip), so someone else can open it in their app: to see what went wrong,
 * and to carry on from it. Its layout is in `docs/plans/thread-export-import.md`.
 */

/** Bumped when a bundle can't be read the old way. Import refuses bundles with a higher number. */
export const BUNDLE_FORMAT = 1;
export const BUNDLE_EXTENSION = 'loopthread';

/** Stand-ins for the exporter's own folders, so the file doesn't name their user or machine. */
export const HOME_PLACEHOLDER = '~';
export const PROJECT_PLACEHOLDER = '$project';
export const REDACTED_SECRET = '[redacted:secret]';

/** A repository the thread worked in, where its checkout stood at export. Paths are as in the bundle (placeholders). */
export const BundleRepo = z.object({
  folder: z.string(),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  /** Canonical `origin` remote (no credentials, no `.git`), e.g. `github.com/n8n-io/n8n`. Absent in older exports. */
  remote: z.string().nullable().optional(),
});
export type BundleRepo = z.infer<typeof BundleRepo>;

/** What the exporting app was: shown on the imported thread. */
export const BundleApp = z.object({
  version: z.string(),
  /** e.g. "darwin". */
  os: z.string(),
  arch: z.string(),
  electron: z.string().optional(),
});
export type BundleApp = z.infer<typeof BundleApp>;

const AgentSessionSource = z.object({
  kind: z.literal('agent-session'),
  agent: AgentSessionAgent,
  sessionId: z.string(),
  /** The source session file on this machine, when imported locally (for "Reveal source"). */
  filePath: z.string().optional(),
});

const ManifestFields = {
  formatVersion: z.number().int().positive(),
  app: BundleApp,
  exportedAt: z.number(),
  /** The thread's id in the exporter's app. */
  threadId: z.string(),
  title: z.string(),
  /** How many turns it has. */
  turns: z.number().int().nonnegative(),
  /** A turn was running when it was exported; its progress so far is in `journal.jsonl`. */
  running: z.boolean(),
  /** What the exporter said went wrong. */
  note: z.string().max(10_000).optional(),
  repos: z.array(BundleRepo),
  /** How many secrets were replaced with `REDACTED_SECRET`. */
  secretsRedacted: z.number().int().nonnegative(),
  /** What couldn't be included, in words, e.g. "subagent a1b2 (unreadable)". */
  missing: z.array(z.string()),
  /** Present when the bundle was generated from an external coding agent session rather than Loop. */
  source: AgentSessionSource.optional(),
};

/** `manifest.json`. Unknown keys are kept, so an older app can still read a newer minor version. */
export const BundleManifest = z.looseObject({
  ...ManifestFields,
  /** The manifest of the bundle this thread was imported from, when it was: where it came from first. */
  importedFrom: z.looseObject(ManifestFields).optional(),
});
export type BundleManifest = z.infer<typeof BundleManifest>;

/** `context/runtime.json`: how the thread was set up to run when it was exported. Never holds a key. */
export const BundleRuntime = z.looseObject({
  model: z.object({
    id: z.string(),
    name: z.string(),
    providerName: z.string(),
    adapter: z.string(),
    source: z.enum(['catalog', 'custom']),
    /** The id sent to the provider. */
    providerModelId: z.string(),
    /** The endpoint's host only, for custom endpoints. */
    baseUrlHost: z.string().optional(),
    /** The thread's model has been removed from their settings since it ran; the rest is their default's. */
    missing: z.boolean().optional(),
  }),
  contextWindow: z.object({
    model: z.number(),
    modelCap: z.number().nullable(),
    threadCap: z.number().nullable(),
    effective: z.number(),
  }),
  reasoning: ModelReasoning.nullable(),
  effort: z.string().nullable(),
  keySource: ModelKeySource,
  policy: ApprovalPolicy,
  rules: z.array(PermissionRule),
  network: NetworkAccess,
  placement: z.enum(['local', 'cloud']),
  worktree: z.boolean(),
  subagentModel: z.string().nullable(),
  /** Absent in bundles from before it was a setting, when subagents were always read-only. */
  subagentAccess: SubagentAccess.optional(),
  observerModel: z.string().nullable(),
  smallModel: z.string().nullable(),
  memoryWatch: z.enum(['on', 'shadow', 'off']),
  memoryAskFirst: z.boolean(),
  messageWhileRunning: MessageWhileRunning,
  pushSnapshots: z.boolean(),
  mcp: z.array(
    z.object({
      name: z.string(),
      enabled: z.boolean(),
      connected: z.boolean(),
      tools: z.number().int().nonnegative(),
    }),
  ),
});
export type BundleRuntime = z.infer<typeof BundleRuntime>;

/** Local import metadata. Only the desktop link, not a bundle manifest, can identify a Conveyor session. */
export const ImportedSource = z.discriminatedUnion('kind', [
  AgentSessionSource,
  z.object({kind: z.literal('conveyor')}),
]);
export type ImportedSource = z.infer<typeof ImportedSource>;

/** On a thread that was imported: where it came from. */
export const ImportedFrom = z.object({
  /** The thread's id in the exporter's app. */
  threadId: z.string(),
  title: z.string(),
  app: BundleApp,
  exportedAt: z.number(),
  importedAt: z.number(),
  note: z.string().optional(),
  /** How many of the thread's first turns came in the bundle. */
  turns: z.number().int().nonnegative(),
  repos: z.array(BundleRepo),
  /** Their settings at export, when the bundle had them. */
  runtime: BundleRuntime.optional(),
  /** The bundle had no Context snapshot, so the Context page can't show what their model was sent. */
  noContext: z.boolean().optional(),
  /** Present when imported from Conveyor or an external agent session. */
  source: ImportedSource.optional(),
});
export type ImportedFrom = z.infer<typeof ImportedFrom>;

/** What exporting a thread will write, for the user to review before saving it. */
export interface ThreadExportSummary {
  /** Names the prepared bundle for saving or discarding it. */
  token: string;
  title: string;
  /** The whole file's size, compressed. */
  bytes: number;
  /** What's in it, in groups the user recognises, with their sizes before compression. */
  parts: {label: string; bytes: number}[];
  secretsRedacted: number;
  /** Personal data found, which is kept: the user decides whether to send it. */
  personal: {kind: string; where: string; value: string; snippet: string}[];
  missing: string[];
  running: boolean;
}

/** A bundle picked for import, before it's added: what it is and where it would run. */
export interface ThreadImportPreview {
  token: string;
  source?: ImportedSource;
  title: string;
  app: BundleApp;
  exportedAt: number;
  note?: string;
  turns: number;
  repos: BundleRepo[];
  /** The model it ran on there, by name; null when the bundle doesn't say. */
  theirModel: string | null;
  /** The model it will run on here: theirs when it's enabled here, else the default; null when none is enabled. */
  ourModel: {id: string; name: string} | null;
  /** Their settings at export, to compare with ours; null when the bundle doesn't have them. */
  runtime: BundleRuntime | null;
  /** Local non-bot workspaces whose folder sources match the bundle's repositories. */
  matchedProjectIds: string[];
}
