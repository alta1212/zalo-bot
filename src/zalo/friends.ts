import { z } from "zod";
import type { API } from "zca-js";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("zalo.friends");

/** The whole friend list is reloaded after this long. */
const DEFAULT_TTL_MS = 10 * 60_000;
/**
 * A user missing from the cached list triggers a reload at most this often, so someone who just
 * accepted a friend request is recognised quickly without hammering the API on every stranger.
 */
const DEFAULT_MISS_REFRESH_MS = 60_000;

const friendListSchema = z.array(z.looseObject({ userId: z.union([z.string(), z.number()]) }));

/**
 * Answers "is this user a friend of the bot's Zalo account?" from `getAllFriends`, cached in memory.
 * One instance per login: a new account has a different friend list.
 */
export class FriendService {
  private friends: ReadonlySet<string> | null = null;
  private loadedAt = 0;
  private loading: Promise<void> | null = null;

  public constructor(
    private readonly api: API,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly missRefreshMs: number = DEFAULT_MISS_REFRESH_MS,
  ) {}

  /** Forces a reload on the next check (the stale list is kept as a fallback). */
  public invalidate(): void {
    this.loadedAt = 0;
  }

  /**
   * True if `userId` is in the friend list. Throws only when the list has never been loaded and
   * loading it fails; a failed reload falls back to the previous (stale) list.
   */
  public async isFriend(userId: string): Promise<boolean> {
    const age = Date.now() - this.loadedAt;
    const expired = this.friends === null || age > this.ttlMs;
    const missRefresh = this.friends !== null && !this.friends.has(userId) && age > this.missRefreshMs;

    if (expired || missRefresh) {
      try {
        await this.refresh();
      } catch (error: unknown) {
        if (this.friends === null) throw error;
        log.warn({ err: toError(error) }, "Failed to reload friend list, using the cached one");
      }
    }
    return this.friends?.has(userId) ?? false;
  }

  private refresh(): Promise<void> {
    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async load(): Promise<void> {
    const raw: unknown = await this.api.getAllFriends();
    const parsed = friendListSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Unexpected getAllFriends response: ${parsed.error.message}`);
    this.friends = new Set(parsed.data.map((friend) => String(friend.userId)));
    this.loadedAt = Date.now();
    log.info({ friends: this.friends.size }, "Friend list loaded");
  }
}
