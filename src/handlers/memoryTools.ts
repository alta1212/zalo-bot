import type { DeleteMemoryArgs, SaveMemoryArgs, SearchMemoryArgs, ToolExecutor, UpdateMemoryArgs } from "../ai/index.js";
import { canChangeMemory, type MemoryStore } from "../rag/index.js";
import type { JsonObject, MemoryRecord, Person, ThreadRef } from "../types/index.js";

export interface ToolExecutorContext {
  readonly thread: ThreadRef;
  readonly sender: Person;
  /** People tagged in the current message (group only). */
  readonly mentioned: readonly Person[];
  /** id → display name for everyone the bot knows in this thread. */
  readonly names: ReadonlyMap<string, string>;
  readonly memory: MemoryStore;
}

export type MemoryToolExecutor = Pick<ToolExecutor, "saveMemory" | "searchMemory" | "updateMemory" | "deleteMemory">;

const NOT_FOUND_MESSAGE = "Không tìm thấy thông tin";

/**
 * Builds the tool executor bound to one thread + sender.
 * Direct chats: memories are always about the sender only and tags are ignored.
 * Groups: subjects must be the sender, tagged users, or known members.
 */
export function createToolExecutor(ctx: ToolExecutorContext): MemoryToolExecutor {
  const isGroup = ctx.thread.kind === "group";
  const nameOf = (id: string): string => ctx.names.get(id) ?? (id === ctx.sender.id ? ctx.sender.name : id);
  const allowedIds = new Set<string>([ctx.sender.id, ...ctx.mentioned.map((p) => p.id), ...ctx.names.keys()]);
  const editableRecords = new Map<string, string>();

  const changeMemory = async (recordId: string, content: string | null): Promise<JsonObject> => {
    const expectedContent = editableRecords.get(recordId);
    if (expectedContent === undefined) {
      return { success: false, message: "Chỉ có thể sửa hoặc xóa bản ghi có quyền chỉnh sửa tìm được trong lượt này." };
    }
    editableRecords.delete(recordId);
    const changed = await ctx.memory.change({ thread: ctx.thread, senderId: ctx.sender.id, recordId, expectedContent, content });
    if (!changed) {
      return { success: false, message: "Bản ghi không còn khả dụng hoặc đã thay đổi. Hãy tra cứu lại trước khi tiếp tục." };
    }
    return { success: true, recordId };
  };

  return {
    async saveMemory(args: SaveMemoryArgs): Promise<JsonObject> {
      let subjectIds: string[];
      if (isGroup) {
        subjectIds = Array.from(new Set(args.subjectUserIds.filter((id) => allowedIds.has(id))));
        if (subjectIds.length === 0) {
          subjectIds = ctx.mentioned.length > 0 ? ctx.mentioned.map((p) => p.id) : [ctx.sender.id];
        }
      } else {
        subjectIds = [ctx.sender.id];
      }

      const record = await ctx.memory.save({
        thread: ctx.thread,
        content: args.content,
        author: ctx.sender,
        subjects: subjectIds.map((id) => ({ id, name: nameOf(id) })),
      });
      return { saved: true, record: toToolRecord(record, isGroup) };
    },

    async searchMemory(args: SearchMemoryArgs): Promise<JsonObject> {
      let userIds: string[];
      if (isGroup) {
        userIds = args.userIds.filter((id) => allowedIds.has(id));
        if (userIds.length === 0 && args.query.length === 0) userIds = [ctx.sender.id];
      } else {
        userIds = [ctx.sender.id];
      }

      const hits = await ctx.memory.search({ thread: ctx.thread, userIds, query: args.query, limit: 10 });
      if (hits.length === 0) return { found: 0, message: NOT_FOUND_MESSAGE };
      return {
        found: hits.length,
        instruction: isGroup
          ? "Trả lời dựa trên các bản ghi này và tag những người liên quan bằng cú pháp trong trường 'tag'."
          : "Trả lời dựa trên các bản ghi này.",
        results: hits.map(({ record }) => {
          const editable = canChangeMemory(record, ctx.sender.id);
          if (editable) editableRecords.set(record.id, record.content);
          return { ...toToolRecord(record, isGroup), recordId: record.id, editable };
        }),
      };
    },

    updateMemory(args: UpdateMemoryArgs): Promise<JsonObject> {
      return changeMemory(args.recordId, args.content);
    },

    deleteMemory(args: DeleteMemoryArgs): Promise<JsonObject> {
      return changeMemory(args.recordId, null);
    },
  };
}

function toToolRecord(record: MemoryRecord, includeTags: boolean): JsonObject {
  const person = (p: Person): JsonObject => (includeTags ? { id: p.id, name: p.name, tag: `<@${p.id}>` } : { id: p.id, name: p.name });
  return {
    content: record.content,
    author: person({ id: record.authorId, name: record.authorName }),
    subjects: record.subjects.map(person),
    createdAt: record.createdAt,
  };
}
