import type {
  TriggerEvent,
  TriggerSource as SourceId,
} from '@n8n-werk/protocol/host-api/triggers';

/**
 * Somewhere events come from. Each source turns what happens in its world (Boxy's threads today; a webhook or a
 * connected app's events later) into `TriggerEvent`s and hands them to `emit`; what matches them and where they go is
 * the hub's business, so a new source adds only itself.
 */
export interface TriggerSource {
  readonly id: SourceId;
  /** Starts reporting events. A source fed by the app itself (the `loop` one) has nothing to start. */
  start(emit: (event: TriggerEvent) => void): void;
  stop(): void;
}

/** Where events end up: the bots, which match them against their triggers. */
export type TriggerSink = (event: TriggerEvent) => void;

/** Starts and stops the sources, and passes every event they report to the sink. A failing sink never stops a source. */
export class TriggerHub {
  private readonly sources = new Map<SourceId, TriggerSource>();
  private started = false;

  constructor(private readonly sink: TriggerSink) {}

  add(source: TriggerSource): void {
    if (this.sources.has(source.id))
      throw new Error(`There's already a trigger source called ${source.id}.`);
    this.sources.set(source.id, source);
    if (this.started) source.start(e => this.emit(e));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const s of this.sources.values()) s.start(e => this.emit(e));
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const s of this.sources.values()) s.stop();
  }

  private emit(event: TriggerEvent): void {
    if (!this.started) return;

    try {
      this.sink(event);
    } catch (err) {
      console.error(`[triggers] ${event.source}:${event.type} failed:`, err);
    }
  }
}
