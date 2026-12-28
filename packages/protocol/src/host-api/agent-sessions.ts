import {z} from 'zod';

/** A coding agent whose past sessions the Agent sessions tab can show. */
export const AgentSessionAgent = z.enum(['claude', 'codex']);
export type AgentSessionAgent = z.infer<typeof AgentSessionAgent>;

/** A session id, as the agent's CLI assigned it: safe to put into a shell command (`onRun`) once checked. */
export const AGENT_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const AgentSessionId = z
  .string()
  .min(1)
  .max(200)
  .regex(AGENT_SESSION_ID_PATTERN);
export type AgentSessionId = z.infer<typeof AgentSessionId>;

/** A past session of a coding agent, found on this machine. */
export const AgentSession = z.strictObject({
  id: AgentSessionId,
  agent: AgentSessionAgent,
  title: z.string(),
  /** The working directory the session ran in, when the file said so. */
  cwd: z.string().nullable(),
  /** Its JSONL file, for "reveal in file manager". */
  filePath: z.string(),
  updatedAt: z.string(),
});
export type AgentSession = z.infer<typeof AgentSession>;

/** The longest text a session search takes. */
export const MAX_SESSION_QUERY_CHARS = 500;

/** Whether to show sessions for the current checkout's folders only, or every session on the machine. */
export const AgentSessionScope = z.enum(['checkout', 'all']);
export type AgentSessionScope = z.infer<typeof AgentSessionScope>;

/** A session found by a content search; its snippet is the matching text to show under its title. */
export interface AgentSessionMatch {
  id: AgentSessionId;
  agent: AgentSessionAgent;
  snippet: string;
}

/** One line of a session's transcript: real user/assistant text, or a tool call collapsed to its name. */
export interface AgentSessionTranscriptEntry {
  role: 'user' | 'assistant' | 'tool';
  text: string;
}

/** A session's conversation, read for display in the app; `truncated` when it had more than fit in `entries`. */
export interface AgentSessionTranscript {
  entries: AgentSessionTranscriptEntry[];
  truncated: boolean;
}
