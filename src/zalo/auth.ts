import { z } from "zod";
import { Zalo, LoginQRCallbackEventType, ZaloApiLoginQRAborted, type API, type LoginQRCallbackEvent } from "zca-js";
import type { Notifier } from "../telegram/index.js";
import type { Person } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";
import type { SessionStore } from "./session.js";

const log = childLogger("zalo.auth");

export interface LoginOptions {
  readonly sessionStore: SessionStore;
  readonly notifier: Notifier;
  readonly qrMaxAttempts: number;
}

export interface LoginResult {
  readonly api: API;
  readonly self: Person;
  readonly method: "session" | "qr";
}

/** Raised when the QR was regenerated `qrMaxAttempts` times without being scanned. */
export class QrLoginPausedError extends Error {
  public constructor(attempts: number) {
    super(`QR code was not scanned after ${attempts} attempts`);
    this.name = "QrLoginPausedError";
  }
}

const accountProfileSchema = z.object({
  profile: z.looseObject({ userId: z.string().optional(), displayName: z.string().optional(), zaloName: z.string().optional() }),
});

function createZalo(): Zalo {
  // selfListen: the owner's own messages are needed for the `/qr` command in direct chats.
  return new Zalo({ selfListen: true, checkUpdate: false, logging: false });
}

/** Logs in with the stored session; falls back to QR login (QR images are sent to Telegram). */
export async function loginToZalo(options: LoginOptions): Promise<LoginResult> {
  const saved = await options.sessionStore.load();
  if (saved) {
    try {
      const api = await createZalo().login(saved);
      log.info("Logged in to Zalo with stored session");
      const self = await resolveSelf(api);
      await persistSession(api, options.sessionStore);
      return { api, self, method: "session" };
    } catch (error: unknown) {
      log.warn({ err: toError(error) }, "Stored Zalo session rejected, falling back to QR login");
      await options.notifier.sendText("⚠️ Phiên Zalo đã lưu không còn hợp lệ, cần quét QR để đăng nhập lại.");
    }
  } else {
    log.info("No stored Zalo session, starting QR login");
  }

  const api = await loginWithQr(options);
  const self = await resolveSelf(api);
  await persistSession(api, options.sessionStore);
  await options.notifier.sendText(`✅ Đăng nhập Zalo thành công: ${self.name} (${self.id}).`);
  return { api, self, method: "qr" };
}

async function loginWithQr(options: LoginOptions): Promise<API> {
  let attempts = 0;
  const zalo = createZalo();

  const onEvent = (event: LoginQRCallbackEvent): void => {
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated: {
        attempts += 1;
        if (attempts > options.qrMaxAttempts) {
          log.warn({ attempts }, "QR max attempts reached, aborting QR login");
          event.actions.abort();
          return;
        }
        log.info({ attempt: attempts, max: options.qrMaxAttempts }, "QR code generated, sending to Telegram");
        void options.notifier.sendQrImage(
          event.data.image,
          `🔐 Quét mã QR để đăng nhập Zalo bot (lần ${attempts}/${options.qrMaxAttempts}). Mã hết hạn sau ~100 giây.`,
        );
        return;
      }
      case LoginQRCallbackEventType.QRCodeExpired: {
        log.info("QR code expired, generating a new one");
        event.actions.retry();
        return;
      }
      case LoginQRCallbackEventType.QRCodeScanned: {
        log.info({ displayName: event.data.display_name }, "QR code scanned, waiting for confirmation");
        void options.notifier.sendText(`📱 ${event.data.display_name} đã quét QR, hãy xác nhận trên điện thoại.`);
        return;
      }
      case LoginQRCallbackEventType.QRCodeDeclined: {
        log.warn("QR login declined on phone, generating a new QR");
        void options.notifier.sendText("❌ Đăng nhập bị từ chối trên điện thoại. Đang tạo mã QR mới…");
        event.actions.retry();
        return;
      }
      case LoginQRCallbackEventType.GotLoginInfo: {
        log.info("QR login confirmed, received login info");
        return;
      }
    }
  };

  try {
    return await zalo.loginQR({}, onEvent);
  } catch (error: unknown) {
    if (error instanceof ZaloApiLoginQRAborted) throw new QrLoginPausedError(options.qrMaxAttempts);
    throw error;
  }
}

async function resolveSelf(api: API): Promise<Person> {
  const id = api.getOwnId();
  try {
    const parsed = accountProfileSchema.safeParse(await api.fetchAccountInfo());
    const name = parsed.success ? parsed.data.profile.displayName || parsed.data.profile.zaloName : undefined;
    return { id, name: name ?? "Bot" };
  } catch (error: unknown) {
    log.warn({ err: toError(error) }, "fetchAccountInfo failed, using default bot name");
    return { id, name: "Bot" };
  }
}

/** Saves the current cookie jar + imei + userAgent so the next start can skip QR. */
async function persistSession(api: API, store: SessionStore): Promise<void> {
  try {
    const context = api.getContext();
    const cookies = api.getCookie().toJSON()?.cookies ?? [];
    if (cookies.length === 0) {
      log.warn("Cookie jar is empty, not persisting Zalo session");
      return;
    }
    await store.save({ imei: context.imei, userAgent: context.userAgent, cookie: cookies });
  } catch (error: unknown) {
    log.error({ err: toError(error) }, "Failed to persist Zalo session");
  }
}
