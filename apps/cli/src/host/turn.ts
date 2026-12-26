import type {HostClient} from '@n8n-werk/host';
import type {ClientMsg, CoreEvent} from '@n8n-werk/protocol';

export type CardEvent = Extract<CoreEvent, {type: 'approval.request'}>;
export type TurnFinished = Extract<CoreEvent, {type: 'turn.finished'}>;
/** The user's (or the policy's) answer to a card. */
export type CardAnswer = Omit<
  Extract<ClientMsg, {type: 'approval.respond'}>,
  'type' | 'requestId'
>;

/** Said when the app, or the `boxy` whose host this is, quit. */
export const HOST_LOST = 'Lost the connection to the Boxy host.';

export interface TurnIo {
  /** Every event of the thread, in order. */
  onEvent?(event: CoreEvent): void;
  /** Answers a card; null leaves it to someone else (e.g. the app, when it's resolved there first). */
  answer(card: CardEvent): Promise<CardAnswer | null> | CardAnswer | null;
}

export interface FollowedTurn {
  /** The thread's turn ending; fails when the host goes away first. */
  done: Promise<TurnFinished>;
  /** Stops following without waiting for the end. */
  stop(): void;
}

/**
 * Follows a thread's events until its turn finishes, answering its cards one at a time. Call it before starting the
 * turn, so nothing is missed.
 */
export function followTurn(
  client: HostClient,
  threadId: string,
  io: TurnIo,
): FollowedTurn {
  let off = () => {};

  let cards = Promise.resolve();

  const done = new Promise<TurnFinished>((resolve, reject) => {
    void client.closed.then(() => reject(new Error(HOST_LOST)));
    off = client.on('event', event => {
      if (event.sessionId !== threadId) return;
      io.onEvent?.(event);

      if (event.type === 'approval.request')
        cards = cards.then(async () => {
          let answer: CardAnswer | null;

          try {
            answer = await io.answer(event);
          } catch (error) {
            // Say a secret wasn't saved. Refused, so the turn and its next cards go on.
            console.error("Couldn't answer the card:", error);
            answer = {
              decision: 'reject',
              note: "The terminal couldn't answer this.",
            };
          }

          if (!answer) return;
          await client
            .invoke('sendToThread', threadId, {
              type: 'approval.respond',
              requestId: event.requestId,
              ...answer,
            })
            .catch(() => {});
        });

      if (event.type === 'turn.finished') {
        off();
        resolve(event);
      }
    });
  });

  // Whoever stopped following, or failed to start the turn, isn't waiting for it.
  done.catch(() => {});

  return {done, stop: () => off()};
}

/** Stops the thread's running turn. */
export function cancelTurn(client: HostClient, threadId: string): void {
  void client
    .invoke('sendToThread', threadId, {type: 'session.cancel'})
    .catch(() => {});
}
