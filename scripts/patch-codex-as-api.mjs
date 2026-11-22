#!/usr/bin/env node
/**
 * Patches two codex-as-api@1.0.1 bugs that break hosted web_search (HTTP 502 for the whole request):
 *  1. Sources without a URL (e.g. OpenAI's built-in weather data) throw
 *     "web_search source N requires a non-empty url" → skip them instead.
 *  2. `response.output_text.annotation.added` (url_citation, emitted whenever the model cites a
 *     search result) is on the "unsupported" list and throws → let it fall through to the
 *     unknown-event path, which ignores it (citations remain in the final message).
 * Idempotent; runs on `npm install` (postinstall).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "node_modules", "codex-as-api", "dist");
const files = ["index.js", "index.cjs", "cli.js"];

const PATCHES = [
  {
    name: "url-less web_search sources",
    marker: "zalo-bot patch: skip url-less sources",
    broken:
      /if \(typeof s\.url !== "string" \|\| s\.url\.length === 0\) \{\s*throw new ChatGPTOAuthProtocolError\(`web_search source \$\{index\} requires a non-empty url`\);\s*\}/,
    fixed: 'if (typeof s.url !== "string" || s.url.length === 0) {\n      continue; /* zalo-bot patch: skip url-less sources */\n    }',
  },
  {
    name: "url_citation annotation events",
    marker: "zalo-bot patch: annotation.added allowed",
    broken: /(var UNSUPPORTED_RESPONSE_EVENT_TYPES = [^\n]*\n(?:[^\n]*\n)*?)\s*"response\.output_text\.annotation\.added",\n/,
    fixed: "$1  /* zalo-bot patch: annotation.added allowed */\n",
  },
];

if (!existsSync(dist)) {
  console.log("[patch-codex-as-api] codex-as-api not installed, skipping");
  process.exit(0);
}

let patched = 0;
for (const name of files) {
  const file = join(dist, name);
  if (!existsSync(file)) continue;
  let source = readFileSync(file, "utf-8");
  for (const patch of PATCHES) {
    if (source.includes(patch.marker)) continue;
    if (!patch.broken.test(source)) {
      console.warn(`[patch-codex-as-api] ${patch.name}: pattern not found in ${name} (library changed?), skipping`);
      continue;
    }
    source = source.replace(patch.broken, patch.fixed);
    patched += 1;
  }
  writeFileSync(file, source);
}
console.log(`[patch-codex-as-api] applied ${patched} patch(es)`);
