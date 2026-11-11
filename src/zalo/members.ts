import { z } from "zod";
import type { API } from "zca-js";
import type { RedisClient } from "../redis/index.js";
import { safeParseJson } from "../redis/index.js";
import type { GroupMember } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("zalo.members");

const PROFILE_CHUNK_SIZE = 50;

const groupInfoSchema = z.object({
  name: z.string().optional(),
  memberIds: z.array(z.string()).optional(),
  memVerList: z.array(z.string()).optional(),
  currentMems: z
    .array(z.looseObject({ id: z.string(), dName: z.string().optional(), zaloName: z.string().optional() }))
    .optional(),
});

const memberProfilesSchema = z.object({
  profiles: z.record(
    z.string(),
    z.looseObject({ id: z.string().optional(), displayName: z.string().optional(), zaloName: z.string().optional() }),
  ),
});

const cachedGroupSchema = z.object({
  name: z.string(),
  members: z.array(z.object({ id: z.string(), name: z.string() })),
});

export interface GroupDirectory {
  readonly groupId: string;
  readonly name: string;
  readonly members: readonly GroupMember[];
}

/** Resolves group members (id + display name), cached in Redis with a TTL. */
export class GroupMemberService {
  public constructor(
    private readonly redis: RedisClient,
    private readonly ttlSec: number,
  ) {}

  public async getDirectory(api: API, groupId: string): Promise<GroupDirectory> {
    const key = `zalo:group-members:${groupId}`;
    const cachedRaw = await this.redis.get<string>(key);
    if (typeof cachedRaw === "string") {
      const cached = safeParseJson(cachedRaw, cachedGroupSchema);
      if (cached) return { groupId, ...cached };
    }

    const fresh = await this.fetch(api, groupId);
    await this.redis.set(key, JSON.stringify({ name: fresh.name, members: fresh.members }), { ex: this.ttlSec });
    log.debug({ groupId, members: fresh.members.length }, "Group members refreshed");
    return fresh;
  }

  public async invalidate(groupId: string): Promise<void> {
    await this.redis.del(`zalo:group-members:${groupId}`);
  }

  private async fetch(api: API, groupId: string): Promise<GroupDirectory> {
    const response = await api.getGroupInfo(groupId);
    const parsed = groupInfoSchema.safeParse(response.gridInfoMap[groupId]);
    if (!parsed.success) throw new Error(`Unexpected getGroupInfo payload for group ${groupId}`);
    const info = parsed.data;

    const names = new Map<string, string>();
    for (const mem of info.currentMems ?? []) {
      const name = mem.dName || mem.zaloName;
      if (name) names.set(mem.id, name);
    }

    const ids = new Set<string>(info.memberIds ?? []);
    // memVerList entries look like "<uid>_<version>".
    for (const entry of info.memVerList ?? []) {
      const uid = entry.split("_")[0];
      if (uid) ids.add(uid);
    }
    for (const id of names.keys()) ids.add(id);

    const missing = [...ids].filter((id) => !names.has(id));
    for (let i = 0; i < missing.length; i += PROFILE_CHUNK_SIZE) {
      const chunk = missing.slice(i, i + PROFILE_CHUNK_SIZE);
      try {
        const profiles = memberProfilesSchema.safeParse(await api.getGroupMembersInfo(chunk));
        if (!profiles.success) continue;
        for (const [rawId, profile] of Object.entries(profiles.data.profiles)) {
          // Profile keys may carry a "_<version>" suffix.
          const id = profile.id ?? rawId.split("_")[0] ?? rawId;
          const name = profile.displayName || profile.zaloName;
          if (name) names.set(id, name);
        }
      } catch (error: unknown) {
        log.warn({ err: toError(error), groupId, chunkSize: chunk.length }, "getGroupMembersInfo failed for chunk");
      }
    }

    const members: GroupMember[] = [...ids].map((id) => ({ id, name: names.get(id) ?? id }));
    return { groupId, name: info.name ?? groupId, members };
  }
}
