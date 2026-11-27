import { z } from "zod";
import { FriendRecommendationsType, type API } from "zca-js";
import { childLogger } from "../logger/index.js";

const log = childLogger("zalo.friend-requests");

/** A friend request the bot's Zalo account has received and not answered yet. */
export interface FriendRequest {
  readonly userId: string;
  readonly name: string;
  /** Message the sender wrote with the request ("" when none). */
  readonly message: string;
  /** Epoch ms when the request was sent, null when Zalo does not say. */
  readonly requestedAt: number | null;
}

const recommendationsSchema = z.looseObject({
  recommItems: z
    .array(
      z.looseObject({
        dataInfo: z.looseObject({
          userId: z.union([z.string(), z.number()]),
          displayName: z.string().nullish(),
          zaloName: z.string().nullish(),
          recommType: z.number(),
          recommTime: z.number().nullish(),
          recommInfo: z.looseObject({ message: z.string().nullish() }).nullish(),
        }),
      }),
    )
    .default([]),
});

/** Lists / accepts / rejects received friend requests for one logged-in account. */
export class FriendRequestService {
  public constructor(private readonly api: API) {}

  /** Pending received requests, newest first. */
  public async list(): Promise<FriendRequest[]> {
    const raw: unknown = await this.api.getFriendRecommendations();
    const parsed = recommendationsSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Unexpected getFriendRecommendations response: ${parsed.error.message}`);

    const requests = parsed.data.recommItems
      .map((item) => item.dataInfo)
      .filter((info) => info.recommType === FriendRecommendationsType.ReceivedFriendRequest)
      .map((info) => ({
        userId: String(info.userId),
        name: info.displayName || info.zaloName || String(info.userId),
        message: info.recommInfo?.message?.trim() ?? "",
        requestedAt: toEpochMs(info.recommTime),
      }));
    requests.sort((a, b) => (b.requestedAt ?? 0) - (a.requestedAt ?? 0));
    log.debug({ count: requests.length }, "Friend requests listed");
    return requests;
  }

  public async accept(userId: string): Promise<void> {
    await this.api.acceptFriendRequest(userId);
    log.info({ userId }, "Friend request accepted");
  }

  public async reject(userId: string): Promise<void> {
    await this.api.rejectFriendRequest(userId);
    log.info({ userId }, "Friend request rejected");
  }
}

/** Zalo timestamps are usually ms, sometimes seconds. */
function toEpochMs(value: number | null | undefined): number | null {
  if (!value || value <= 0) return null;
  return value < 1e12 ? value * 1000 : value;
}
