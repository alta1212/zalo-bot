# Zalo Bot

Service Node.js + TypeScript dùng [`zca-js`](https://github.com/RFS-ADRENO/zca-js) để lắng nghe tin nhắn Zalo (cá nhân + nhóm), trả lời bằng Codex (qua [`codex-as-api`](https://github.com/CHOAM-CO/codex-as-api), function calling) và lưu "trí nhớ" vào Upstash Redis.

> Quy tắc code: xem [`AGENT.md`](./AGENT.md).

## Tính năng

- **Đăng nhập Zalo**: khôi phục session từ Redis → nếu không được thì login QR, ảnh QR gửi qua Telegram (GramJS). QR hết hạn tự tạo lại; bị từ chối thì tạo lại; sau `ZALO_QR_MAX_ATTEMPTS` lần không ai quét thì tạm dừng `ZALO_QR_PAUSE_MS` rồi thử lại (tránh spam). Đăng nhập xong lưu session vào Redis.
- **Giám sát kết nối**: listener bị đóng hẳn (hết lượt retry của thư viện) → báo Telegram và chạy lại luồng login.
- **Ngữ cảnh**: `HISTORY_LIMIT` tin nhắn gần nhất (kèm ảnh, tải về rồi gửi base64 cho model).
- **Nhóm**: map id → tên thành viên (cache Redis có TTL), chỉ trả lời theo `BOT_TRIGGER`, tag đúng người khi nhắc tới họ.
- **Cá nhân**: chỉ lưu/tra cứu thông tin của người gửi, không tag. Mặc định chỉ **bạn bè Zalo** mới được AI trả lời; người lạ nhận câu "Phải là bạn bè để chat…" (tối đa 1 lần / 10 phút / người), tắt bằng `DM_FRIENDS_ONLY=false`.
- **Tóm tắt nhóm**: hỏi tự nhiên kiểu `@Bot tóm tắt cho t 2 tiếng qua xảy ra chuyện gì`, `@Bot 50 tin gần đây nói gì`, `@Bot hôm nay có gì mới` → model gọi tool `get_chat_history` (khoảng thời gian bất kỳ tối đa **7 ngày**, vd `tóm tắt 1/11 đến 8/11`; dài hơn, vd 1/11 → 26/11, thì bot từ chối và nói rõ lý do; mỗi lần tối đa 200 tin) rồi tóm tắt theo chủ đề.
- **Lệnh quản trị** `/status`, `/logout`, `/help`: xem phần bên dưới.
- **Tools**: `web_search` (của Codex, chạy phía OpenAI; tắt bằng `CODEX_WEB_SEARCH=false`), `get_chat_history` (lấy lịch sử chat để tóm tắt), `save_memory`, `search_memory`, `update_memory`, `delete_memory`, `search_images` (tìm ảnh qua Tavily, gửi tối đa 4 ảnh sau câu trả lời; chỉ bật khi có `TAVILY_API_KEY`), `get_stickers` (gửi kèm 1 sticker Zalo khi câu trả lời có cảm xúc; tắt bằng `BOT_STICKERS=false`).
- **Codex client**: gọi `/v1/responses` của codex-as-api, retry/backoff, cooldown khi 429, fallback sang model dự phòng (tuỳ chọn), cảnh báo Telegram khi quá tải (tối đa 1 lần / 10 phút).

## Lệnh quản trị (/status, /logout, kết bạn, /help)

Chỉ chủ bot dùng được. Gõ ở một trong hai nơi:

- **Telegram**: nhắn cho tài khoản Telegram của bot (`TELEGRAM_SESSION`) từ số `TELEGRAM_TARGET_PHONE`. Nếu hai số là một thì gõ trong "Saved Messages".
- **Zalo**: gõ từ chính tài khoản Zalo của bot, trong bất kỳ cuộc chat nào (tiện nhất là "Cloud của tôi").

Kết quả luôn gửi qua Telegram, người khác trên Zalo không thấy.

| Lệnh | Tác dụng |
| --- | --- |
| `/status` | Trạng thái kết nối Zalo (tài khoản, kết nối từ lúc nào, lần ngắt gần nhất), Redis ping, model AI, uptime, RAM, thống kê từ lúc chạy (tin nhận, lượt AI trả lời/lỗi, lượt tóm tắt, người lạ bị chặn) |
| `/logout` | Đăng xuất Zalo (gọi API logout của Zalo), xoá `zalo:session` trong Redis, đóng listener. Bot tự chạy lại luồng đăng nhập và gửi **QR mới** qua Telegram (dùng để đổi tài khoản / đăng nhập lại) |
| `/requests` (`/ketban`, `/loimoi`) | Danh sách lời mời kết bạn Zalo đang chờ (tên, id, lời nhắn, gửi bao lâu rồi) |
| `/accept <id>` (`/accept_<id>`, `/dongy <id>`) | Đồng ý kết bạn. Dạng `/accept_<id>` bấm được ngay trên Telegram |
| `/accept all` | Đồng ý tất cả lời mời đang chờ (cách nhau 1,5 giây) |
| `/reject <id>` (`/reject_<id>`, `/tuchoi <id>`) | Từ chối lời mời |
| `/help` | Danh sách lệnh |

**Lời mời kết bạn mới**: khi có người gửi lời mời kết bạn tới tài khoản Zalo của bot, bot gửi ngay qua Telegram (tên, id, lời nhắn, kèm sẵn `/accept_<id>` và `/reject_<id>`). Một người chỉ được báo tối đa 1 lần / 10 phút. Đồng ý xong thì người đó chat riêng được với AI ngay (cache bạn bè được làm mới).

Thống kê nằm trong RAM nên về 0 khi bot khởi động lại.

## Lệnh /qr và /qr-meme (không qua AI)

- `/qr <số tiền>` → gọi `QR_API_URL?money=<số tiền>` (mặc định `https://nuoitanh.com/qr`)
- `/qr-meme <số tiền>` → gọi `QR_MEME_API_URL?money=<số tiền>` (mặc định `https://nuoitanh.com/qr-meme`)

Bot gửi ảnh trả về vào cuộc chat. Hai lệnh dùng chung quy tắc dưới đây.

| Nơi gõ | Ai gõ | Kết quả |
| --- | --- | --- |
| Nhóm | Người khác, **có tag bot** (`@Bot /qr 50000`) | Gửi ảnh QR |
| Nhóm | Người khác, không tag (khi `BOT_TRIGGER=mention`) | Bỏ qua |
| Nhóm | Chính chủ tài khoản | Bỏ qua |
| Chat riêng | Người kia (không cần tag) | Gửi ảnh QR |
| Chat riêng | Chính chủ tài khoản gõ tay | Gửi ảnh QR vào cuộc chat đó |

Số tiền nhận: `10000`, `10.000`, `10,000`, `50k`, `1.5tr`, `2m`, `85kđ` (0đ – 1 tỷ). Sai cú pháp → người khác nhận hướng dẫn; chính chủ gõ sai hoặc lỗi lấy QR → chỉ báo qua Telegram (khách không thấy).

Để nhận được tin do chính chủ gõ, bot bật `selfListen` của zca-js. Tin của chính tài khoản **không bao giờ** được gửi cho AI; tin bot tự gửi (Zalo echo lại) được nhận diện và bỏ qua.

## Cấu trúc

```
src/
  config/     load + validate env (zod)
  logger/     pino logger
  redis/      Upstash client + parse JSON có validate
  zalo/       login (session/QR), connection supervisor, gateway (history, members, send), normalise message
  telegram/   gửi ảnh QR + thông báo (GramJS)
  ai/         Codex client (Responses API), error classes, tools, agent loop, prompt
  rag/        MemoryStore trên Upstash Redis
  commands/   lệnh không qua AI (/qr, /status, /logout)
  admin/      thực thi lệnh quản trị + thống kê cho /status
  web/        đọc nội dung link (chặn SSRF)
  search/     tìm ảnh (Tavily) + tải ảnh kết quả (chặn SSRF, kiểm tra magic bytes)
  handlers/   điều phối xử lý tin nhắn (trigger, mention, tool executor)
  types/      type dùng chung
  utils/      helper (queue, throttle, mask secret, chuẩn hoá tiếng Việt)
  index.ts    bootstrap
scripts/
  create-telegram-session.ts   tạo TELEGRAM_SESSION
```

`logger/`, `redis/`, `utils/` là các module nhỏ thêm vào so với cấu trúc đề xuất để các module khác không phụ thuộc chéo nhau.

## Chạy local

Yêu cầu: Node.js ≥ 20, một database Upstash Redis, một tài khoản ChatGPT dùng được Codex (Plus/Pro/Team), Telegram API ID/HASH (https://my.telegram.org).

```bash
npm install
cp .env.example .env          # điền giá trị

# Tạo TELEGRAM_SESSION cho tài khoản Telegram dùng để GỬI ảnh QR
npm run telegram:session      # nhập số điện thoại + mã OTP, copy dòng TELEGRAM_SESSION=... vào .env

npm run dev                   # chạy với tsx watch
```

Lần đầu chạy, bot gửi ảnh QR tới `TELEGRAM_TARGET_PHONE`. Mở Zalo trên điện thoại → quét QR → xác nhận. Session được lưu ở Redis key `zalo:session`, các lần sau không cần quét lại.

Các script:

| Script | Mô tả |
| --- | --- |
| `npm run dev` | Chạy dev với hot reload (`tsx watch`) |
| `npm run build` | Biên dịch TypeScript ra `dist/` |
| `npm start` | Chạy bản build (`node dist/index.js`) |
| `npm run typecheck` | Kiểm tra type (`tsc --noEmit`) |
| `npm run telegram:session` | Tạo string session GramJS |

## Biến môi trường

Xem [`.env.example`](./.env.example). Thiếu/sai biến bắt buộc → app dừng ngay và log danh sách lỗi.

| Biến | Bắt buộc | Mặc định | Ghi chú |
| --- | --- | --- | --- |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | ✔ | | Từ my.telegram.org |
| `TELEGRAM_SESSION` | ✔ | | String session (GramJS) của tài khoản gửi |
| `TELEGRAM_TARGET_PHONE` | ✔ | | SĐT nhận QR/cảnh báo (vd `+84901234567`) |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | ✔ | | |
| `CODEX_BASE_URL` | | | Để trống = bot tự chạy codex-as-api bên trong. Điền URL (có `/v1`) nếu muốn dùng server ngoài |
| `CODEX_PORT` | | `18080` | Cổng codex-as-api nhúng (chỉ nghe `127.0.0.1`); `0` = ngẫu nhiên |
| `CODEX_API_KEY` | | | Gửi dạng `Authorization: Bearer`; codex-as-api không kiểm tra |
| `CODEX_PRIMARY_MODEL` | | `gpt-5.5` | Xem `GET /v1/models` |
| `CODEX_FALLBACK_MODEL` | | | Model dự phòng (tuỳ chọn), phải khác primary |
| `CODEX_COOLDOWN_MS` | | `60000` | Cooldown model khi 429 không có `Retry-After` |
| `CODEX_REQUEST_TIMEOUT_MS` | | `90000` | Timeout mỗi request |
| `CODEX_REASONING_EFFORT` | | `low` | `low`/`medium`/`high`/`xhigh`; càng cao càng chậm |
| `CODEX_WEB_SEARCH` | | `true` | Bật tool `web_search` có sẵn của Codex (thời tiết, tin tức, giá…) |
| `BOT_TRIGGER` | | `mention` | `mention` \| `always` (chỉ áp dụng cho nhóm) |
| `BOT_NAMES` | | tên Zalo | Các tên gọi bot, không phân biệt dấu |
| `DM_FRIENDS_ONLY` | | `true` | Chat riêng: chỉ bạn bè Zalo của bot được AI trả lời (lệnh `/qr` không bị ảnh hưởng) |
| `HISTORY_LIMIT` | | `20` | Số tin nhắn ngữ cảnh |
| `GROUP_MEMBERS_CACHE_TTL_SEC` | | `600` | TTL cache thành viên nhóm |
| `MAX_CONTEXT_IMAGES` | | `6` | Số ảnh tối đa gửi cho model |
| `BOT_STICKERS` | | `true` | Bật tool `get_stickers` (gửi kèm sticker thể hiện cảm xúc) |
| `TAVILY_API_KEY` | | | API key Tavily cho tool `search_images`; để trống = tắt tìm ảnh |
| `IMAGE_SEARCH_DAILY_LIMIT` | | `30` | Số lượt tìm ảnh tối đa mỗi ngày (giờ VN, đếm trên Redis) |
| `ZALO_QR_MAX_ATTEMPTS` | | `10` | |
| `ZALO_QR_PAUSE_MS` | | `900000` | |
| `QR_API_URL` | | `https://nuoitanh.com/qr` | Endpoint ảnh QR cho lệnh `/qr` |
| `QR_MEME_API_URL` | | `https://nuoitanh.com/qr-meme` | Endpoint ảnh cho lệnh `/qr-meme` |
| `ZALO_LOG_RAW` | | `false` | Log nguyên payload tin nhắn Zalo (debug) |
| `LOG_LEVEL` | | `info` | |

## Ghi chú thiết kế

### Lịch sử tin nhắn
`zca-js` 2.3.0 có `getCloudMessage` (lịch sử nhóm qua cloud message service, thay cho `getGroupChatHistory` đã hỏng 404) cho nhóm nhưng **không có API lịch sử theo từng cuộc trò chuyện 1-1** (`requestOldMessages` chỉ trả về một lô tin chung cho mọi cuộc chat). Vì vậy:

- **Nhóm**: dùng `getCloudMessage(groupId)` (tự phân trang theo `lastMsgId`/`isOld` nếu cần nhiều hơn 50 tin; chỉ thấy tin sau khi bot đăng nhập); lỗi hoặc rỗng thì dùng buffer local.
- **Cá nhân**: dùng buffer Redis `zalo:history:{kind}:{threadId}` (giữ khoảng 2×`HISTORY_LIMIT` tin, TTL 14 ngày). Bot ghi mọi tin nhận được + câu trả lời của chính nó; khi listener kết nối thì nạp sẵn bằng `requestOldMessages`.

### Codex client (`src/ai`)
- Gọi `POST {CODEX_BASE_URL}/responses` (OpenAI Responses API) bằng `fetch`, không dùng SDK: `instructions` = system prompt, `input` = các item `message` (ảnh là `input_image` data URI base64), `function_call`, `function_call_output`.
- Dùng Responses thay vì Chat Completions vì codex-as-api không cho tool `web_search` ở `/v1/chat/completions`. Có web search thì gửi kèm `responses_lite: false` (chế độ lite không hỗ trợ web search).
- `web_search` do OpenAI chạy phía server: model tự tìm rồi trả lời trong cùng một lượt; bot chỉ đếm số lần tìm để log. Link markdown trong câu trả lời được đổi thành `tiêu đề (url)` và bỏ `utm_source=openai`.
- `429` → cooldown model (ưu tiên header `Retry-After`) → chuyển model dự phòng.
- `5xx/408`, timeout, lỗi mạng → retry tối đa 2 lần (500ms → 1500ms) rồi chuyển model.
- `400/404/422` → không retry, trả lỗi. `401/403` → thường do login Codex hết hạn → chuyển model, log lỗi.
- Mọi model đều không dùng được → `AllModelsExhaustedError` → bot trả lời "Bot đang quá tải…" và cảnh báo Telegram (≤ 1 lần / 10 phút).
- Mỗi bước function calling gọi lại `generate()` nên có thể dùng model khác bước trước.

### codex-as-api nhúng (`src/codex`)
Mặc định (`CODEX_BASE_URL` trống) bot tự chạy codex-as-api ngay trong process (`createApp()` của package `codex-as-api`, chỉ nghe `127.0.0.1:CODEX_PORT`), không cần server riêng:

1. Khởi động: nếu thiếu `auth.json` (`~/.codex-as-api/auth.json`) thì khôi phục từ Redis key `codex:auth`.
2. Chưa đăng nhập → tạo **device code** và gửi qua Telegram: mở `https://auth.openai.com/codex/device`, đăng nhập ChatGPT (Plus/Pro/Team), nhập mã. Bot chờ tới khi đăng nhập xong mới login Zalo. Hết hạn → gửi mã mới; 3 mã không ai dùng → nghỉ 15 phút.
3. Đăng nhập xong → lưu `auth.json` (base64) vào Redis. Mỗi 5 phút: token được refresh thì lưu lại; mất đăng nhập thì chạy lại bước 2.
4. Kiểm tra `CODEX_PRIMARY_MODEL`/`CODEX_FALLBACK_MODEL` có trong `GET /v1/models` của tài khoản, thiếu thì cảnh báo Telegram.

Admin key cho `/auth/*` được sinh ngẫu nhiên mỗi lần chạy (hoặc lấy `CODEX_AS_API_ADMIN_KEY` nếu có). `auth.json` chứa refresh token ChatGPT, nên giữ Redis an toàn như với session Zalo.

### Trí nhớ (`src/rag`)

Nhắn bot “Sửa món yêu thích của mình thành bún bò” hoặc “Quên món yêu thích của mình đi”. Bot tra bản ghi trong cuộc trò chuyện hiện tại rồi cập nhật nội dung hoặc xóa bản ghi. Trong nhóm, người đã nhờ lưu và người duy nhất được nói đến trong bản ghi có quyền sửa hoặc xóa. Xóa bộ nhớ chỉ tác động đến bản ghi của bot. Tin nhắn gốc vẫn nằm trong lịch sử Zalo.

Mọi key được tách theo thread, không bao giờ truy vấn chéo:

```
rag:{group|user}:{threadId}:records         HASH  recordId → JSON MemoryRecord
rag:{group|user}:{threadId}:timeline        ZSET  recordId theo createdAt
rag:{group|user}:{threadId}:user:{userId}   SET   recordId có userId là subject (người được nói tới, không tính người nhờ lưu)
```

Tìm kiếm: lọc theo index userId (nếu có) + chấm điểm theo từ khoá trên nội dung và tên subject (không phân biệt dấu tiếng Việt). Đây là tìm kiếm từ khoá, chưa dùng embedding: phù hợp quy mô ghi nhớ của từng nhóm. Nếu cần tìm theo ngữ nghĩa, có thể thay `MemoryStore.search` bằng Upstash Vector mà không phải sửa handler.

### Lời mời kết bạn (`src/zalo/friendRequests.ts`)
Nghe sự kiện `friend_event` (loại `REQUEST`) của zca-js để báo Telegram. Danh sách lời mời đang chờ lấy từ `getFriendRecommendations` (lọc `recommType = ReceivedFriendRequest`); đồng ý/từ chối bằng `acceptFriendRequest` / `rejectFriendRequest`. Sự kiện kết bạn/huỷ kết bạn (`ADD`/`REMOVE`) và mỗi lần đồng ý đều làm mới cache bạn bè.

### Bạn bè (`src/zalo/friends.ts`)
Danh sách bạn bè lấy bằng `getAllFriends`, cache trong RAM 10 phút. Người chưa có trong danh sách sẽ khiến bot tải lại danh sách (tối đa 1 lần/phút), nên ai vừa được chấp nhận kết bạn có thể chat gần như ngay. Nếu không tải được danh sách, bot **vẫn cho chat** (để API lỗi không chặn bạn bè thật) và cảnh báo Telegram.

### Lịch sử chat / tóm tắt (`src/handlers/historyTool.ts`)
Tool `get_chat_history(from?, to?, minutes?, count?)`: `from`/`to` là mốc giờ Việt Nam (`YYYY-MM-DD` hoặc `YYYY-MM-DD HH:mm`), `minutes` là khoảng tương đối, `count` là N tin gần nhất. Khoảng thời gian tối đa 7 ngày lịch (1/11 → 8/11 được, 1/11 → 9/11 thì không); quá giới hạn, mốc ngược hoặc ở tương lai thì tool trả về `rejected` kèm `reason` để bot từ chối và giải thích. Nhóm dùng `getCloudMessage` (khoảng thời gian: quét lùi tối đa 20 trang × 50 = 1000 tin; N tin: tối đa 4 trang), chat riêng dùng buffer Redis (khoảng 2×`HISTORY_LIMIT` tin). Trả về transcript (cũ → mới, mỗi tin tối đa 600 ký tự, tổng tối đa 40k ký tự, giữ tin mới nhất) để model tự tóm tắt. Bot chỉ thấy tin từ lúc đăng nhập, nên khi hỏi khoảng xa hơn model sẽ nói rõ là chỉ thấy được bấy nhiêu.

### Tìm ảnh (`src/search`)
Model gọi `search_images(query, count ≤ 4)` khi người dùng nhờ tìm/gửi ảnh. Bot gọi Tavily `/search` với `include_images`, tải song song các ảnh ứng viên (chặn SSRF qua mọi redirect, tối đa 5MB, chỉ nhận JPEG/PNG/WebP theo magic bytes), giữ tối đa 4 ảnh hợp lệ rồi gửi thành một tin ngay sau câu trả lời chữ. Mỗi lượt tìm tốn 1 credit Tavily; số lượt mỗi ngày bị giới hạn bởi `IMAGE_SEARCH_DAILY_LIMIT` (key Redis `imgsearch:count:YYYY-MM-DD`). Lỗi Tavily / hết lượt / gửi ảnh lỗi đều báo Telegram.

### Sticker cảm xúc (`src/zalo/stickers.ts`)
Model gọi `get_stickers(keyword)` với một từ khoá cảm xúc ngắn ("vui", "buồn", "cười"…) khi câu trả lời có cảm xúc rõ. Bot tra `getStickers` → `getStickersDetail` của Zalo (tối đa 6 id, cache trong RAM 1 giờ theo từ khoá đã bỏ dấu), chọn ngẫu nhiên 1 sticker trong các ứng viên để không lặp lại, rồi gửi bằng `sendSticker` ngay sau câu trả lời chữ. Tối đa 1 sticker/tin nhắn; không tìm được hoặc gửi lỗi thì chỉ ghi log, câu trả lời chữ vẫn giữ nguyên.

### Tag người dùng
Model được yêu cầu viết `<@USER_ID>`; handler đổi thành `@Tên` kèm mention Zalo (pos/len). Id không có trong danh sách thành viên sẽ bị bỏ. Chat cá nhân chỉ hiển thị tên.

## Deploy lên Northflank

1. Push repo lên Git (đã có `.dockerignore`, không đưa `.env` lên).
2. Northflank → **Create service → Deployment service** (hoặc Combined service) → nguồn: repo Git, **Build type: Dockerfile** (`/Dockerfile`).
3. **Networking**: không cần mở port (bot là worker chạy liên tục, không có HTTP server).
4. **Environment**: thêm toàn bộ biến ở trên (nên dùng *Secret group* cho token/key).
5. **Resources**: 0.2 vCPU / 512 MB là đủ cho tải nhỏ. Chạy **đúng 1 instance**: Zalo chỉ cho một kết nối web, nhiều instance sẽ đá nhau (close code 3000).
6. Deploy → xem log. Lần đầu sẽ có ảnh QR gửi tới Telegram.

Session Zalo nằm trong Redis nên redeploy/restart không cần quét lại QR.

## Deploy lên VPS (GitHub Actions)

Workflow [`.github/workflows/deploy-vps.yml`](./.github/workflows/deploy-vps.yml) chạy khi push lên `main` (bỏ qua thay đổi chỉ ở file `.md`) hoặc bấm **Run workflow**:

1. **build**: build image `linux/arm64` (VPS Oracle là ARM) và push lên `ghcr.io/alta1212/zalo-bot` với tag `<commit sha>` và `latest`.
2. **deploy**: copy [`deploy/docker-compose.yml`](./deploy/docker-compose.yml) lên `~/apps/zalo-bot`, SSH vào VPS, đăng nhập GHCR bằng **`GITHUB_TOKEN` của chính job** (hết hạn khi job xong, không cần lưu PAT trên VPS), `docker compose pull` + `up -d`, rồi logout.

Không có zero-downtime, và **cố ý** như vậy: Zalo chỉ cho một kết nối, nên bot cũ phải dừng trước khi bot mới chạy. Mỗi lần deploy bot sẽ mất kết nối vài giây.

### Cài đặt lần đầu

1. **GitHub → Settings → Secrets and variables → Actions**, thêm:
   - `VPS_HOST`: IP hoặc hostname của VPS
   - `VPS_USER`: user SSH (vd `ubuntu`), phải thuộc group `docker`
   - `VPS_SSH_KEY`: private key; public key tương ứng nằm trong `~/.ssh/authorized_keys` của user đó
2. Trên VPS, tạo file biến môi trường (cùng nội dung như `.env` khi chạy local):
   ```bash
   mkdir -p ~/apps/zalo-bot
   nano ~/apps/zalo-bot/app.env
   ```
3. **Tắt bot trên Northflank trước** (hoặc scale về 0), nếu không hai bot sẽ đá nhau (close code 3000).
4. Push lên `main` hoặc vào tab Actions bấm **Run workflow**.

### Dùng hằng ngày trên VPS

```bash
cd ~/apps/zalo-bot
docker compose logs -f --tail 100   # xem log
docker compose restart              # khởi động lại
docker compose down                 # dừng bot
```

Rollback: vào tab Actions, mở lần chạy cũ của **Deploy VPS** → **Re-run all jobs**.

## Lưu ý 

- `zca-js` là API không chính thức; dùng tài khoản Zalo phụ để tránh rủi ro bị khoá.
- Muốn bắt buộc quét QR lại: gõ `/logout` (hoặc xoá Redis key `zalo:session`).
  
