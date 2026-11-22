# AGENT.md — Coding Rules

These rules apply to every change in this repository. Any agent or human contributor must follow them.

## Coding Rules

- 100% TypeScript, `"strict": true` in `tsconfig.json`.
- **No `any`.** `unknown` is only allowed at boundaries that receive external data (API responses, `JSON.parse`, env) and must be narrowed immediately with a `zod` schema → every value inside the app has an explicit type.
- Every function, parameter, return value, payload and event has an explicit type/interface.
- Modules are split by responsibility (one folder per module, each with an `index.ts` exporting its public API).
- No hard-coded secrets; all config is read from env and validated with zod at startup (missing variable → app exits with a clear message).
- Structured logging (pino), no scattered `console.log`.
- Explicit error handling: never swallow errors, never let the process crash because of a single bad message.

## Project layout

```
src/
  config/        # load + validate env (zod)
  zalo/          # QR login, session persist/restore, listener, zca-js API wrappers
  telegram/      # send QR image + status notifications
  ai/            # Codex client (codex-as-api, Responses API + hosted web_search) + retry/fallback, tools (function calling), prompt building
  codex/         # embedded codex-as-api server + Telegram device-code login, auth.json backup in Redis
  rag/           # store/search memories on Upstash Redis
  commands/      # chat commands handled without AI (e.g. /qr <amount>)
  handlers/      # group / direct message handling (orchestrates the modules above)
  types/         # shared types
  logger/        # pino root logger + child loggers
  redis/         # Upstash client + zod-validated JSON parsing
  web/           # read web links shared in chat (SSRF-guarded fetch + HTML → text)
  search/        # image search (Tavily) + download of result images
  utils/         # small generic helpers (async queue/throttle, text normalisation, secret masking)
  index.ts       # bootstrap
scripts/         # one-off CLI helpers (e.g. create TELEGRAM_SESSION)
```

## Additional conventions

- Never log raw API keys / tokens / cookies — mask them (`AIza…abcd`).
- Modules import each other only through their `index.ts`.
- Run `npm run typecheck` before considering a change done.
