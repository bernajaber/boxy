import type {McpRequest, McpServerStatus} from '@n8n-werk/protocol';

import type {StatusTone} from '@/components/status-dot';

export interface ServerRowActions {
  restart: () => void;
  signIn: () => void;
  cancelSignIn: () => void;
  signOut: () => void;
  toggle?: () => void;
  edit?: () => void;
  remove?: () => void;
}

/** What the user can do with a server. */
export function serverRowActions(
  s: McpServerStatus,
  run: (req: McpRequest) => unknown,
  edit: (s: McpServerStatus) => void,
): ServerRowActions {
  const ref = {name: s.name};

  return {
    restart: () => void run({type: 'mcp.restart', ...ref}),
    signIn: () => void run({type: 'mcp.signIn', ...ref}),
    cancelSignIn: () => void run({type: 'mcp.cancelSignIn', ...ref}),
    signOut: () => void run({type: 'mcp.signOut', ...ref}),
    toggle: () =>
      void run({
        type: 'mcp.setDisabled',
        ...ref,
        disabled: s.state !== 'disabled',
      }),
    edit: () => edit(s),
    remove: () =>
      confirm(`Remove the connection "${s.name}"?`) &&
      void run({type: 'mcp.remove', ...ref}),
  };
}

export type Tone = 'good' | 'attention' | 'bad' | 'quiet';

/** The same dot colours the provider cards use. */
export const DOT_TONE: Record<Tone, StatusTone> = {
  good: 'good',
  attention: 'warn',
  bad: 'bad',
  quiet: 'idle',
};

/** What a server is doing, in words for someone who doesn't know what MCP is. */
export function describe(s: McpServerStatus): {
  tone: Tone;
  label: string;
  hint?: string;
} {
  switch (s.state) {
    case 'untrusted':
      return {
        tone: 'attention',
        label: 'Needs approval',
        hint: `Review ${s.file} before this server can start`,
      };
    case 'connected':
      return {tone: 'good', label: 'Connected'};
    case 'starting':
      return {tone: 'quiet', label: 'Connecting…'};
    case 'idle':
      return s.error
        ? {tone: 'bad', label: "Sign-in didn't finish", hint: s.error}
        : {
            tone: 'quiet',
            label: 'Ready',
            hint: 'Connects when you send a message',
          };
    case 'disabled':
      return {tone: 'quiet', label: 'Off'};
    case 'needs-auth':
      return {
        tone: s.error ? 'bad' : 'attention',
        label: s.error
          ? "Sign-in didn't finish"
          : s.signedIn
            ? 'Sign-in expired'
            : 'Needs sign-in',
        hint: s.error ?? `Boxy needs your permission to use ${s.name}`,
      };
    case 'authorizing':
      return {
        tone: 'attention',
        label: 'Signing in…',
        hint: 'Finish signing in in your browser',
      };
    case 'error':
      return {
        tone: 'bad',
        label: "Couldn't connect",
        hint: 'Check the address or command is right, then try again.',
      };
  }
}
