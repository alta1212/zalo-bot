import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { CustomFile } from "telegram/client/uploads.js";
import { LogLevel } from "telegram/extensions/Logger.js";
import { NewMessage, type NewMessageEvent } from "telegram/events/index.js";
import bigInt from "big-integer";
import type { AppConfig } from "../config/index.js";
import { childLogger } from "../logger/index.js";
import { Throttle, toError } from "../utils/index.js";

const log = childLogger("telegram");

export type TelegramConfig = Pick<
  AppConfig,
  "TELEGRAM_API_ID" | "TELEGRAM_API_HASH" | "TELEGRAM_SESSION" | "TELEGRAM_TARGET_PHONE"
>;

/** Public contract used by the rest of the app. Every method is best-effort and never throws. */
export interface Notifier {
  sendQrImage(pngBase64: string, caption: string): Promise<boolean>;
  sendText(text: string): Promise<boolean>;
  /** Sends `text` at most once per `intervalMs` for the given `key`. */
  sendThrottled(key: string, text: string, intervalMs: number): Promise<boolean>;
  disconnect(): Promise<void>;
}

type TelegramTarget = Api.TypeInputPeer;

/** Receives the text of a message the admin sent to the bot's Telegram account. */
export type TelegramCommandHandler = (text: string) => Promise<void>;

export class TelegramNotifier implements Notifier {
  private readonly client: TelegramClient;
  private readonly throttles = new Map<number, Throttle>();
  private target: TelegramTarget | null = null;
  private connecting: Promise<void> | null = null;

  public constructor(private readonly config: TelegramConfig) {
    this.client = new TelegramClient(
      new StringSession(config.TELEGRAM_SESSION),
      config.TELEGRAM_API_ID,
      config.TELEGRAM_API_HASH,
      { connectionRetries: 5 },
    );
    this.client.setLogLevel(LogLevel.ERROR);
  }

  public async sendQrImage(pngBase64: string, caption: string): Promise<boolean> {
    return this.safely("sendQrImage", async () => {
      const peer = await this.resolveTarget();
      const buffer = Buffer.from(pngBase64, "base64");
      const file = new CustomFile("zalo-login-qr.png", buffer.length, "", buffer);
      await this.client.sendFile(peer, { file, caption, forceDocument: false });
    });
  }

  public async sendText(text: string): Promise<boolean> {
    return this.safely("sendText", async () => {
      const peer = await this.resolveTarget();
      await this.client.sendMessage(peer, { message: text });
    });
  }

  public async sendThrottled(key: string, text: string, intervalMs: number): Promise<boolean> {
    let throttle = this.throttles.get(intervalMs);
    if (!throttle) {
      throttle = new Throttle(intervalMs);
      this.throttles.set(intervalMs, throttle);
    }
    if (!throttle.tryAcquire(key)) {
      log.debug({ key }, "Telegram alert throttled");
      return false;
    }
    return this.sendText(text);
  }

  /**
   * Listens for messages from the admin (TELEGRAM_TARGET_PHONE) in their private chat with this
   * Telegram account and passes texts starting with "/" to `handler`. Works when the target is
   * another account and when it is this same account (commands typed in "Saved Messages").
   */
  public async listenForCommands(handler: TelegramCommandHandler): Promise<void> {
    const peer = await this.resolveTarget();
    const adminId = peer instanceof Api.InputPeerUser ? peer.userId.toString() : (await this.client.getMe()).id.toString();

    this.client.addEventHandler(async (event: NewMessageEvent) => {
      const message = event.message;
      const text = message.message.trim();
      if (!text.startsWith("/")) return;
      const chatUserId = message.peerId instanceof Api.PeerUser ? message.peerId.userId.toString() : null;
      if (chatUserId !== adminId || message.senderId?.toString() !== adminId) return;
      try {
        await handler(text);
      } catch (error: unknown) {
        log.error({ err: toError(error), text }, "Telegram command handler failed");
      }
    }, new NewMessage({}));
    // Updates only start flowing after a request on this connection.
    await this.client.getMe();
    log.info("Listening for admin commands on Telegram");
  }

  public async disconnect(): Promise<void> {
    try {
      await this.client.disconnect();
    } catch (error: unknown) {
      log.warn({ err: toError(error) }, "Failed to disconnect Telegram client");
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.client.connected) return;
    if (!this.connecting) {
      this.connecting = this.client
        .connect()
        .then(() => undefined)
        .finally(() => {
          this.connecting = null;
        });
    }
    await this.connecting;
  }

  /** Resolves the recipient by phone number, importing it as a contact if needed. */
  private async resolveTarget(): Promise<TelegramTarget> {
    await this.ensureConnected();
    if (this.target) return this.target;
    const phone = this.config.TELEGRAM_TARGET_PHONE;

    try {
      this.target = await this.client.getInputEntity(phone);
      return this.target;
    } catch (error: unknown) {
      log.debug({ err: toError(error) }, "Phone not in contacts, importing");
    }

    const result = await this.client.invoke(
      new Api.contacts.ImportContacts({
        contacts: [
          new Api.InputPhoneContact({
            clientId: bigInt(Date.now()),
            phone,
            firstName: "Zalo Bot Admin",
            lastName: "",
          }),
        ],
      }),
    );
    const user = result.users.find((candidate): candidate is Api.User => candidate instanceof Api.User);
    if (!user) {
      throw new Error("TELEGRAM_TARGET_PHONE is not a Telegram user or privacy settings block lookup");
    }
    this.target = await this.client.getInputEntity(user);
    return this.target;
  }

  private async safely(operation: string, task: () => Promise<void>): Promise<boolean> {
    try {
      await task();
      return true;
    } catch (error: unknown) {
      log.error({ err: toError(error), operation }, "Telegram operation failed");
      return false;
    }
  }
}
