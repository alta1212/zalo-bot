import { maskSecret } from "../utils/index.js";

/** Per-(key, model) runtime state. */
export interface KeyState {
  readonly key: string;
  readonly model: string;
  cooldownUntil: number;
}

export type KeyUnavailableReason = "cooldown" | "disabled";

export interface KeySkip {
  readonly keyMask: string;
  readonly reason: KeyUnavailableReason;
}

export interface KeySelection {
  readonly state: KeyState | null;
  /** Keys that were skipped while searching, for diagnostics. */
  readonly skipped: readonly KeySkip[];
}

/**
 * Round-robin pool of Gemini API keys with independent cooldown state per model.
 * Keys rejected with 401/403 are disabled for every model until process restart.
 */
export class KeyPool {
  private readonly statesByModel = new Map<string, KeyState[]>();
  private readonly cursorByModel = new Map<string, number>();
  private readonly disabledKeys = new Set<string>();

  public constructor(
    private readonly keys: readonly string[],
    private readonly defaultCooldownMs: number,
  ) {
    if (keys.length === 0) throw new Error("KeyPool requires at least one API key");
  }

  public get size(): number {
    return this.keys.length;
  }

  public get activeKeyCount(): number {
    return this.keys.length - this.disabledKeys.size;
  }

  /**
   * Returns the next usable key for `model` in round-robin order, skipping keys that are
   * cooling down, disabled, or already in `exclude` (keys tried earlier in this request).
   */
  public next(model: string, exclude: ReadonlySet<string>, now: number = Date.now()): KeySelection {
    const states = this.statesFor(model);
    const start = this.cursorByModel.get(model) ?? 0;
    const skipped: KeySkip[] = [];

    for (let offset = 0; offset < states.length; offset += 1) {
      const index = (start + offset) % states.length;
      const state = states[index];
      if (!state || exclude.has(state.key)) continue;
      if (this.disabledKeys.has(state.key)) {
        skipped.push({ keyMask: maskSecret(state.key), reason: "disabled" });
        continue;
      }
      if (state.cooldownUntil > now) {
        skipped.push({ keyMask: maskSecret(state.key), reason: "cooldown" });
        continue;
      }
      this.cursorByModel.set(model, (index + 1) % states.length);
      return { state, skipped };
    }
    return { state: null, skipped };
  }

  /** Puts a key into cooldown for this model only. Returns the applied cooldown in ms. */
  public cooldown(state: KeyState, retryDelayMs: number | null, now: number = Date.now()): number {
    const duration = retryDelayMs !== null && retryDelayMs > 0 ? retryDelayMs : this.defaultCooldownMs;
    state.cooldownUntil = Math.max(state.cooldownUntil, now + duration);
    return duration;
  }

  /** Removes a key from rotation for all models until restart. */
  public disable(key: string): void {
    this.disabledKeys.add(key);
  }

  private statesFor(model: string): KeyState[] {
    let states = this.statesByModel.get(model);
    if (!states) {
      states = this.keys.map((key) => ({ key, model, cooldownUntil: 0 }));
      this.statesByModel.set(model, states);
    }
    return states;
  }
}
