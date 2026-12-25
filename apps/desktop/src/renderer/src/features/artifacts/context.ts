import {createContext, useContext} from 'react';

import type {Edge} from '@/features/panes';

import type {ArtifactAt, Artifacts} from './model';

/** How an artifact's error gets to the assistant: sent now, or queued behind the running turn. */
export interface ArtifactFix {
  /** A turn is running, so a fix queues instead of sending. */
  busy: boolean;
  /**
   * Sends `text`, or queues it, replacing a fix for the same artifact (`key`) already waiting. Resolves whether it was
   * sent or queued; false when it failed or the user stopped it before the turn began.
   */
  send: (text: string, key: string) => Promise<boolean>;
  /** A fix for `key` is waiting in the queue. */
  queued: (key: string) => boolean;
  /** The running turn is the one the fix for `key` started. */
  running: (key: string) => boolean;
  /** Takes the fix for `key` back out of the queue. */
  unqueue: (key: string) => void;
}

export interface ArtifactsContextValue {
  /** The thread whose saved artifacts load; null hides the cards. */
  threadId: string | null;
  artifacts: Artifacts;
  /** Puts text in the composer, for the user to send; absent hides the Choose buttons. */
  onDraft?: (text: string) => void;
  /** Sends or queues a fix for a page that throws; absent hides the Fix it button. */
  fix?: ArtifactFix;
  /** Whether panes can be split (false on mobile). */
  canSplit?: boolean;
  /** Opens an artifact in its tab (or in a new split pane on `split`) and brings it to the front. */
  open: (at: ArtifactAt, split?: Edge) => void;
  /** Opens a project file as an artifact in its own tab (or in a new split pane); absent hides Open as artifact. */
  openFile?: (path: string, split?: Edge, line?: number) => void;
  /** Opens a run_command call's output full size in its own tab (or in a new split pane); absent hides Open in tab. */
  openCommand?: (callId: string, command: string, split?: Edge) => void;
  /** Opens a web page in a browser tab of the thread (or in a new split pane); absent hides Open in browser. */
  openUrl?: (url: string, split?: Edge) => void;
}

export const ArtifactsContext = createContext<ArtifactsContextValue>({
  threadId: null,
  artifacts: {byGroup: new Map(), groupOf: new Map()},
  open: () => {},
});

export const useArtifacts = () => useContext(ArtifactsContext);

/**
 * Changes whenever the transcript does, so comments the agent answered load again. Apart from the rest, which every file
 * header on the Changes page reads and would render again for.
 */
export const CommentsRevisionContext = createContext<string | undefined>(
  undefined,
);
