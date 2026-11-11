import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RedisClient } from "../redis/index.js";
import { safeParseJson } from "../redis/index.js";
import type { MemoryRecord, Person, ThreadRef } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { normalizeText, tokenize } from "../utils/index.js";

const log = childLogger("rag");

const personSchema = z.object({ id: z.string(), name: z.string() });

const memoryRecordSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  threadType: z.enum(["user", "group"]),
  content: z.string(),
  authorId: z.string(),
  authorName: z.string(),
  subjects: z.array(personSchema),
  createdAt: z.string(),
});

export interface SaveMemoryInput {
  readonly thread: ThreadRef;
  readonly content: string;
  readonly author: Person;
  readonly subjects: readonly Person[];
  readonly createdAt?: Date;
}

export interface SearchMemoryInput {
  readonly thread: ThreadRef;
  /** Restrict to memories ABOUT any of these users (subjects, not the author). Empty = no filter. */
  readonly userIds: readonly string[];
  /** Free-text query, matched accent-insensitively against content and names. */
  readonly query: string;
  readonly limit?: number;
}

export interface MemorySearchHit {
  readonly record: MemoryRecord;
  readonly score: number;
}

/**
 * Key layout (all keys are scoped to exactly one thread, never queried across threads):
 *   rag:{kind}:{threadId}:records          HASH   recordId -> JSON(MemoryRecord)
 *   rag:{kind}:{threadId}:timeline         ZSET   recordId scored by createdAt (ms)
 *   rag:{kind}:{threadId}:user:{userId}    SET    recordIds whose subjects include that user
 */
export class MemoryStore {
  public constructor(private readonly redis: RedisClient) {}

  public async save(input: SaveMemoryInput): Promise<MemoryRecord> {
    const createdAt = input.createdAt ?? new Date();
    const subjects = dedupePeople(input.subjects);
    const record: MemoryRecord = {
      id: randomUUID(),
      threadId: input.thread.id,
      threadType: input.thread.kind,
      content: input.content.trim(),
      authorId: input.author.id,
      authorName: input.author.name,
      subjects,
      createdAt: createdAt.toISOString(),
    };

    const prefix = threadPrefix(input.thread);
    // Index by subject only: "info about X" must not return memories X merely asked the bot to save.
    const subjectIds = new Set<string>(subjects.map((subject) => subject.id));

    const pipeline = this.redis.pipeline();
    pipeline.hset(`${prefix}:records`, { [record.id]: JSON.stringify(record) });
    pipeline.zadd(`${prefix}:timeline`, { score: createdAt.getTime(), member: record.id });
    for (const userId of subjectIds) {
      pipeline.sadd(`${prefix}:user:${userId}`, record.id);
    }
    await pipeline.exec();

    log.info(
      { thread: input.thread, recordId: record.id, subjects: subjects.map((subject) => subject.id) },
      "Memory saved",
    );
    return record;
  }

  public async search(input: SearchMemoryInput): Promise<MemorySearchHit[]> {
    const prefix = threadPrefix(input.thread);
    const limit = input.limit ?? 10;
    const userIds = Array.from(new Set(input.userIds));

    const userMatchedIds = new Set<string>();
    if (userIds.length > 0) {
      const sets = await Promise.all(userIds.map((userId) => this.redis.smembers(`${prefix}:user:${userId}`)));
      for (const ids of sets) for (const id of ids) userMatchedIds.add(id);
    }

    const records = await this.loadAll(input.thread);
    const queryTokens = tokenize(input.query);
    const normalizedQuery = normalizeText(input.query).trim();

    const hits: MemorySearchHit[] = [];
    for (const record of records) {
      const textScore = scoreText(record, queryTokens, normalizedQuery);
      const userMatch = userMatchedIds.has(record.id);
      // With a user filter: only records involving those users, ranked by text relevance.
      // Without: only records that match the query text.
      if (userIds.length > 0 && !userMatch) continue;
      if (userIds.length === 0 && textScore === 0) continue;
      hits.push({ record, score: textScore + (userMatch ? 1 : 0) });
    }

    hits.sort((a, b) => b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt));
    return hits.slice(0, limit);
  }

  private async loadAll(thread: ThreadRef): Promise<MemoryRecord[]> {
    // HVALS returns a plain string[] (HGETALL comes back as a flat [field, value, ...] array when
    // automatic deserialization is off).
    const raw: string[] = await this.redis.hvals(`${threadPrefix(thread)}:records`);
    const records: MemoryRecord[] = [];
    for (const value of raw) {
      const record = typeof value === "string" ? safeParseJson(value, memoryRecordSchema) : null;
      if (!record) {
        log.warn({ thread }, "Skipping corrupt memory record");
        continue;
      }
      // Defence in depth: never return a record that belongs to another thread.
      if (record.threadId !== thread.id || record.threadType !== thread.kind) continue;
      records.push(record);
    }
    return records;
  }
}

export function threadPrefix(thread: ThreadRef): string {
  return `rag:${thread.kind}:${thread.id}`;
}

function dedupePeople(people: readonly Person[]): Person[] {
  const byId = new Map<string, Person>();
  for (const person of people) if (!byId.has(person.id)) byId.set(person.id, person);
  return Array.from(byId.values());
}

function scoreText(record: MemoryRecord, queryTokens: readonly string[], normalizedQuery: string): number {
  if (queryTokens.length === 0) return 0;
  const haystack = normalizeText(
    // Author is who said it, not who it is about — only content + subjects are searchable.
    [record.content, ...record.subjects.map((subject) => subject.name)].join(" "),
  );
  const haystackTokens = new Set(tokenize(haystack));
  let matched = 0;
  for (const token of queryTokens) if (haystackTokens.has(token)) matched += 1;
  let score = matched / queryTokens.length;
  if (normalizedQuery.length > 3 && haystack.includes(normalizedQuery)) score += 1;
  return score;
}
