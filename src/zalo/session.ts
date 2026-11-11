import { z } from "zod";
import type { Credentials } from "zca-js";
import type { RedisClient } from "../redis/index.js";
import { safeParseJson } from "../redis/index.js";
import { childLogger } from "../logger/index.js";

const log = childLogger("zalo.session");

const SESSION_KEY = "zalo:session";

const storedSessionSchema = z.object({
  imei: z.string().min(1),
  userAgent: z.string().min(1),
  cookie: z.array(z.looseObject({ key: z.string().optional(), value: z.string().optional() })).min(1),
  savedAt: z.string(),
});

export type StoredSession = z.infer<typeof storedSessionSchema>;

/** Persists Zalo credentials (cookie, imei, userAgent) in Redis. */
export class SessionStore {
  public constructor(private readonly redis: RedisClient) {}

  public async load(): Promise<Credentials | null> {
    const raw = await this.redis.get<string>(SESSION_KEY);
    if (raw === null || raw === undefined) return null;
    const session = safeParseJson(raw, storedSessionSchema);
    if (!session) {
      log.warn("Stored Zalo session is invalid, ignoring");
      return null;
    }
    log.info({ savedAt: session.savedAt, cookies: session.cookie.length }, "Loaded Zalo session from Redis");
    return { imei: session.imei, userAgent: session.userAgent, cookie: session.cookie };
  }

  public async save(session: Omit<StoredSession, "savedAt">): Promise<void> {
    const payload: StoredSession = { ...session, savedAt: new Date().toISOString() };
    const validated = storedSessionSchema.parse(payload);
    await this.redis.set(SESSION_KEY, JSON.stringify(validated));
    log.info({ cookies: validated.cookie.length }, "Zalo session saved to Redis");
  }

  public async clear(): Promise<void> {
    await this.redis.del(SESSION_KEY);
    log.warn("Zalo session cleared from Redis");
  }
}
