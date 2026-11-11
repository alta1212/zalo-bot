import { Redis } from "@upstash/redis";
import type { AppConfig } from "../config/index.js";

export type RedisClient = Redis;

/**
 * Creates the Upstash client. Automatic deserialization is disabled so every value
 * read back is a raw string that callers must validate with zod.
 */
export function createRedisClient(config: Pick<AppConfig, "UPSTASH_REDIS_REST_URL" | "UPSTASH_REDIS_REST_TOKEN">): RedisClient {
  return new Redis({
    url: config.UPSTASH_REDIS_REST_URL,
    token: config.UPSTASH_REDIS_REST_TOKEN,
    automaticDeserialization: false,
  });
}
