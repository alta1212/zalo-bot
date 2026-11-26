/** Counters shown by `/status`. In memory only: they restart from zero with the process. */
export interface BotStatsSnapshot {
  readonly startedAt: number;
  /** Messages from other people received by the handler. */
  readonly messagesReceived: number;
  readonly aiReplies: number;
  readonly aiFailures: number;
  readonly summaries: number;
  /** Direct messages from non-friends that were not sent to the AI. */
  readonly strangersBlocked: number;
  readonly lastModel: string | null;
  readonly lastError: { readonly at: number; readonly message: string } | null;
}

type Counter = "messagesReceived" | "aiReplies" | "aiFailures" | "summaries" | "strangersBlocked";

export class BotStats {
  private readonly startedAt = Date.now();
  private readonly counters: Record<Counter, number> = {
    messagesReceived: 0,
    aiReplies: 0,
    aiFailures: 0,
    summaries: 0,
    strangersBlocked: 0,
  };
  private lastModel: string | null = null;
  private lastError: { at: number; message: string } | null = null;

  public increment(counter: Counter): void {
    this.counters[counter] += 1;
  }

  public recordReply(model: string): void {
    this.counters.aiReplies += 1;
    this.lastModel = model;
  }

  public recordFailure(message: string): void {
    this.counters.aiFailures += 1;
    this.lastError = { at: Date.now(), message };
  }

  public snapshot(): BotStatsSnapshot {
    return { startedAt: this.startedAt, ...this.counters, lastModel: this.lastModel, lastError: this.lastError };
  }
}
