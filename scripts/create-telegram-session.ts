/**
 * Interactive helper that logs in a Telegram account with GramJS and prints a StringSession
 * to put in TELEGRAM_SESSION. Run: `npm run telegram:session`.
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import dotenv from "dotenv";
import { z } from "zod";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { LogLevel } from "telegram/extensions/Logger.js";

dotenv.config({ quiet: true });

const envSchema = z.object({
  TELEGRAM_API_ID: z.coerce.number().int().positive(),
  TELEGRAM_API_HASH: z.string().trim().min(1),
});

async function main(): Promise<void> {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    stdout.write(`Set TELEGRAM_API_ID and TELEGRAM_API_HASH first (from https://my.telegram.org).\n${z.prettifyError(parsed.error)}\n`);
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: stdin, output: stdout });
  const ask = (question: string): Promise<string> => rl.question(question);

  const client = new TelegramClient(new StringSession(""), parsed.data.TELEGRAM_API_ID, parsed.data.TELEGRAM_API_HASH, {
    connectionRetries: 5,
  });
  client.setLogLevel(LogLevel.ERROR);

  try {
    await client.start({
      phoneNumber: () => ask("Sender account phone (e.g. +84901234567): "),
      password: () => ask("2FA password (leave empty if none): "),
      phoneCode: () => ask("Login code from Telegram: "),
      onError: (error: Error) => {
        stdout.write(`Login error: ${error.message}\n`);
      },
    });
    const session = client.session.save();
    stdout.write(`\nTELEGRAM_SESSION=${String(session)}\n\nKeep this secret — it grants full access to the account.\n`);
  } finally {
    rl.close();
    await client.disconnect();
  }
}

main().catch((error: unknown) => {
  stdout.write(`Failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
