import type { ToolDeclaration } from "./messages.js";
import { z } from "zod";
import type { JsonObject } from "../types/index.js";

export const TOOL_NAMES = {
  saveMemory: "save_memory",
  searchMemory: "search_memory",
  updateMemory: "update_memory",
  deleteMemory: "delete_memory",
  searchImages: "search_images",
  getStickers: "get_stickers",
  getChatHistory: "get_chat_history",
} as const;

/** Max messages get_chat_history returns (Zalo cloud history: 4 pages × 50). */
export const MAX_HISTORY_MESSAGES = 200;
/** Longest range get_chat_history accepts, in calendar days (1/11 → 8/11 is 7 days). Longer → refused. */
export const MAX_HISTORY_DAYS = 7;
/** Messages returned when the model gives neither `count` nor a time range. */
export const DEFAULT_HISTORY_MESSAGES = 100;

/** Max images sent for one message (across all search_images calls). */
export const MAX_SEARCH_IMAGES = 4;

/** Max stickers sent for one reply (one sticker is plenty for an emotion). */
export const MAX_REPLY_STICKERS = 1;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

export const saveMemoryArgsSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  subjectUserIds: z.array(z.string().trim().min(1)).default([]),
});
export type SaveMemoryArgs = z.infer<typeof saveMemoryArgsSchema>;

export const searchMemoryArgsSchema = z.object({
  query: z.string().trim().default(""),
  userIds: z.array(z.string().trim().min(1)).default([]),
});
export type SearchMemoryArgs = z.infer<typeof searchMemoryArgsSchema>;

const deleteMemoryArgsSchema = z.object({ recordId: z.uuid() });
export type DeleteMemoryArgs = z.infer<typeof deleteMemoryArgsSchema>;

const updateMemoryArgsSchema = deleteMemoryArgsSchema.extend({ content: saveMemoryArgsSchema.shape.content });
export type UpdateMemoryArgs = z.infer<typeof updateMemoryArgsSchema>;

export const searchImagesArgsSchema = z.object({
  query: z.string().trim().min(1).max(300),
  count: z.coerce.number().int().min(1).max(MAX_SEARCH_IMAGES).default(MAX_SEARCH_IMAGES),
});
export type SearchImagesArgs = z.infer<typeof searchImagesArgsSchema>;

export const getStickersArgsSchema = z.object({
  keyword: z.string().trim().min(1).max(50),
});
export type GetStickersArgs = z.infer<typeof getStickersArgsSchema>;

// Ranges are validated by the executor (not zod) so a too-long range comes back as a refusal with a
// reason the model can explain, instead of an "invalid arguments" error it would just work around.
export const getChatHistoryArgsSchema = z.object({
  from: z.string().trim().min(1).optional(),
  to: z.string().trim().min(1).optional(),
  minutes: z.coerce.number().positive().optional(),
  count: z.coerce
    .number()
    .transform((v) => Math.min(Math.max(Math.round(v), 1), MAX_HISTORY_MESSAGES))
    .optional(),
});
export type GetChatHistoryArgs = z.infer<typeof getChatHistoryArgsSchema>;

/** Implemented by the handler layer, bound to the current thread + sender. */
export interface ToolExecutor {
  saveMemory(args: SaveMemoryArgs): Promise<JsonObject>;
  searchMemory(args: SearchMemoryArgs): Promise<JsonObject>;
  updateMemory(args: UpdateMemoryArgs): Promise<JsonObject>;
  deleteMemory(args: DeleteMemoryArgs): Promise<JsonObject>;
  searchImages(args: SearchImagesArgs): Promise<JsonObject>;
  getStickers(args: GetStickersArgs): Promise<JsonObject>;
  getChatHistory(args: GetChatHistoryArgs): Promise<JsonObject>;
}

const recordIdParameter = {
  type: "string",
  description: "ID của bản ghi đúng với yêu cầu, lấy từ kết quả search_memory trong lượt này có editable: true.",
};

export const memoryToolDeclarations: readonly ToolDeclaration[] = [
  {
    name: TOOL_NAMES.saveMemory,
    description:
      "Lưu (ghi nhớ) một thông tin khi người dùng yêu cầu bot nhớ điều gì đó. " +
      "Gọi khi người dùng muốn bot ghi nhớ, hoặc khi họ cung cấp thông tin mà bot vừa hỏi (vì chưa có trong trí nhớ). Thông tin được lưu riêng cho cuộc trò chuyện hiện tại.",
    parameters: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description:
            "Nội dung cần nhớ, viết lại thành câu đầy đủ, rõ ràng, dùng TÊN người thay cho đại từ (vd: 'Nam thích ăn phở').",
        },
        subjectUserIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Danh sách user id của những người mà thông tin nói về, kể cả người chỉ được nhắc tên. Lấy id từ ngữ cảnh.",
        },
      },
      required: ["content", "subjectUserIds"],
    },
  },
  {
    name: TOOL_NAMES.searchMemory,
    description:
      "Tìm thông tin đã được ghi nhớ trước đó trong cuộc trò chuyện hiện tại. " +
      "Gọi khi người dùng hỏi điều đã nhờ lưu hoặc khi lịch sử chat không đủ để trả lời câu hỏi về một người.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Từ khoá / nội dung câu hỏi để tìm (vd: 'sinh nhật', 'món ăn yêu thích').",
        },
        userIds: {
          type: "array",
          items: { type: "string" },
          description:
            "User id của những người cần tra cứu thông tin (người được hỏi tới / được tag). Để trống nếu không giới hạn theo người.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: TOOL_NAMES.updateMemory,
    description: "Sửa nội dung của một bản ghi khi người gửi yêu cầu cập nhật hoặc đính chính rõ ràng. Tìm bản ghi trước bằng search_memory.",
    parameters: {
      type: "object",
      properties: {
        recordId: recordIdParameter,
        content: {
          type: "string",
          description: "Toàn bộ nội dung sau khi sửa. Giữ nguyên các chi tiết không thuộc yêu cầu sửa.",
        },
      },
      required: ["recordId", "content"],
    },
  },
  {
    name: TOOL_NAMES.deleteMemory,
    description: "Xóa một bản ghi khi người gửi yêu cầu quên hoặc xóa thông tin cụ thể. Tìm bản ghi trước bằng search_memory.",
    parameters: {
      type: "object",
      properties: { recordId: recordIdParameter },
      required: ["recordId"],
    },
  },
];

export const imageSearchToolDeclaration: ToolDeclaration = {
  name: TOOL_NAMES.searchImages,
  description:
    `Tìm ảnh trên Internet và gửi vào cuộc trò chuyện (tối đa ${MAX_SEARCH_IMAGES} ảnh). ` +
    "Chỉ gọi khi người dùng yêu cầu tìm / gửi / cho xem ảnh. Hệ thống tự gửi ảnh ngay sau câu trả lời của bạn.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Từ khoá tìm ảnh, cụ thể và mô tả rõ (vd: 'Goku Ultra Instinct', 'mèo Anh lông ngắn'). Dùng tên riêng tiếng Anh nếu là nhân vật / địa danh quốc tế.",
      },
      count: {
        type: "integer",
        description: `Số ảnh cần gửi, 1-${MAX_SEARCH_IMAGES}. Mặc định ${MAX_SEARCH_IMAGES} nếu người dùng không nói số lượng.`,
      },
    },
    required: ["query"],
  },
};

export const stickerToolDeclaration: ToolDeclaration = {
  name: TOOL_NAMES.getStickers,
  description:
    "Tìm sticker Zalo theo từ khoá cảm xúc và gửi kèm câu trả lời (tối đa 1 sticker mỗi tin nhắn). " +
    "Gọi khi câu trả lời có cảm xúc rõ ràng (vui, buồn, giận, ngạc nhiên, chào, cảm ơn, trêu đùa…) và một sticker sẽ làm tin nhắn sinh động hơn. " +
    "Hệ thống tự gửi sticker ngay sau câu trả lời của bạn.",
  parameters: {
    type: "object",
    properties: {
      keyword: {
        type: "string",
        description:
          "Từ khoá cảm xúc tiếng Việt, ngắn gọn 1-2 từ (vd: 'vui', 'buồn', 'cười', 'giận', 'yêu', 'chào', 'cảm ơn', 'ngạc nhiên'). " +
          "Không mô tả dài, không dùng tên nhân vật.",
      },
    },
    required: ["keyword"],
  },
};

export const chatHistoryToolDeclaration: ToolDeclaration = {
  name: TOOL_NAMES.getChatHistory,
  description:
    "Lấy lịch sử tin nhắn của cuộc trò chuyện hiện tại, xa hơn phần lịch sử ngắn đã có trong ngữ cảnh. " +
    "Gọi khi người dùng nhờ tóm tắt, hỏi đã xảy ra chuyện gì / mọi người nói gì trong một khoảng thời gian hoặc N tin gần đây, " +
    "hoặc hỏi về một chuyện cũ không có trong ngữ cảnh. Trả về các dòng tin nhắn (cũ → mới) để bạn tự tóm tắt / trả lời. " +
    `Khoảng thời gian tối đa ${MAX_HISTORY_DAYS} ngày; dài hơn thì tool từ chối kèm lý do (cứ gọi, đừng tự đoán).`,
  parameters: {
    type: "object",
    properties: {
      from: {
        type: "string",
        description:
          "Mốc bắt đầu, giờ Việt Nam, dạng 'YYYY-MM-DD HH:mm' hoặc 'YYYY-MM-DD' (= 00:00). Dùng khi người dùng nói mốc cụ thể: " +
          "'từ 22h 24/11' → '2026-11-24 22:00', 'từ 1/11 đến 8/11' → from '2026-11-01'. Suy năm từ ngày hiện tại.",
      },
      to: {
        type: "string",
        description:
          "Mốc kết thúc, cùng định dạng. 'YYYY-MM-DD' = hết ngày đó (23:59). Bỏ trống = đến bây giờ. Vd 'từ 1/11 đến 8/11' → to '2026-11-08'.",
      },
      minutes: {
        type: "integer",
        description:
          "Thay cho from/to khi người dùng nói khoảng tương đối: '2 tiếng qua' → 120, '30 phút' → 30, '3 ngày qua' → 4320.",
      },
      count: {
        type: "integer",
        description:
          `Số tin nhắn gần nhất cần lấy (1-${MAX_HISTORY_MESSAGES}). Vd: '50 tin gần đây' → 50. ` +
          `Nếu người dùng không nói thời gian lẫn số tin, bỏ trống tất cả (mặc định ${DEFAULT_HISTORY_MESSAGES} tin).`,
      },
    },
    required: [],
  },
};

export type ToolDispatchResult =
  | { readonly ok: true; readonly name: ToolName; readonly response: JsonObject }
  | { readonly ok: false; readonly name: string; readonly response: JsonObject };

/** Validates model-provided args with zod and runs the matching tool. Never throws. */
export async function dispatchToolCall(
  name: string,
  rawArgs: Record<string, unknown>,
  executor: ToolExecutor,
): Promise<ToolDispatchResult> {
  switch (name) {
    case TOOL_NAMES.saveMemory: {
      const parsed = saveMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.saveMemory(parsed.data) };
    }
    case TOOL_NAMES.searchMemory: {
      const parsed = searchMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.searchMemory(parsed.data) };
    }
    case TOOL_NAMES.updateMemory: {
      const parsed = updateMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.updateMemory(parsed.data) };
    }
    case TOOL_NAMES.deleteMemory: {
      const parsed = deleteMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.deleteMemory(parsed.data) };
    }
    case TOOL_NAMES.searchImages: {
      const parsed = searchImagesArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.searchImages(parsed.data) };
    }
    case TOOL_NAMES.getStickers: {
      const parsed = getStickersArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.getStickers(parsed.data) };
    }
    case TOOL_NAMES.getChatHistory: {
      const parsed = getChatHistoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.getChatHistory(parsed.data) };
    }
    default:
      return { ok: false, name, response: { error: `Unknown tool: ${name}` } };
  }
}

function invalidArgs(name: string, error: z.ZodError): ToolDispatchResult {
  return { ok: false, name, response: { error: `Invalid arguments: ${z.prettifyError(error)}` } };
}
