# Zalo Bot

Service Node.js + TypeScript dùng [`zca-js`](https://github.com/RFS-ADRENO/zca-js) để lắng nghe tin nhắn Zalo (cá nhân + nhóm), trả lời bằng Gemini (function calling) và lưu "trí nhớ" vào Upstash Redis.

> Quy tắc code: xem [`AGENT.md`](./AGENT.md).

## Tính năng

- **Đăng nhập Zalo**: khôi phục session từ Redis → nếu không được thì login QR, ảnh QR gửi qua Telegram (GramJS). QR hết hạn tự tạo lại; bị từ chối thì tạo lại; sau `ZALO_QR_MAX_ATTEMPTS` lần không ai quét thì tạm dừng `ZALO_QR_PAUSE_MS` rồi thử lại (tránh spam). Đăng nhập xong lưu session vào Redis.
- **Giám sát kết nối**: listener bị đóng hẳn (hết lượt retry của thư viện) → báo Telegram và chạy lại luồng login.
- **Ngữ cảnh**: `HISTORY_LIMIT` tin nhắn gần nhất (kèm ảnh, tải về rồi gửi base64 cho model).
- **Nhóm**: map id → tên thành viên (cache Redis có TTL), chỉ trả lời theo `BOT_TRIGGER`, tag đúng người khi nhắc tới họ.
- **Cá nhân**: chỉ lưu/tra cứu thông tin của người gửi, không tag.
- **Tools**: `save_memory`, `search_memory`, `search_images` (tìm ảnh qua Tavily, gửi tối đa 4 ảnh sau câu trả lời; chỉ bật khi có `TAVILY_API_KEY`).
- **Gemini key pool**: round-robin, cooldown theo từng (key, model), retry/backoff, fallback Flash → Flash-Lite, cảnh báo Telegram khi quá tải (tối đa 1 lần / 10 phút).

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

Số tiền nhận: `10000`, `10.000`, `10,000`, `50k`, `1.5tr`, `2m`, `85kđ` (1đ – 1 tỷ). Sai cú pháp → người khác nhận hướng dẫn; chính chủ gõ sai hoặc lỗi lấy QR → chỉ báo qua Telegram (khách không thấy).

Để nhận được tin do chính chủ gõ, bot bật `selfListen` của zca-js. Tin của chính tài khoản **không bao giờ** được gửi cho AI; tin bot tự gửi (Zalo echo lại) được nhận diện và bỏ qua.

## Cấu trúc

```
src/
  config/     load + validate env (zod)
  logger/     pino logger
  redis/      Upstash client + parse JSON có validate
  zalo/       login (session/QR), connection supervisor, gateway (history, members, send), normalise message
  telegram/   gửi ảnh QR + thông báo (GramJS)
  ai/         Gemini client, key pool, error classes, tools, agent loop, prompt
  rag/        MemoryStore trên Upstash Redis
  commands/   lệnh không qua AI (/qr)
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

Yêu cầu: Node.js ≥ 20, một database Upstash Redis, Gemini API key(s), Telegram API ID/HASH (https://my.telegram.org).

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
| `GEMINI_API_KEYS` | ✔ | | `key1,key2,...` (trim, bỏ rỗng, bỏ trùng, ≥ 1 key) |
| `GEMINI_PRIMARY_MODEL` | ✔ | | Flash |
| `GEMINI_FALLBACK_MODEL` | ✔ | | Flash-Lite, phải khác primary |
| `GEMINI_KEY_COOLDOWN_MS` | | `60000` | Cooldown khi 429 không có `retryDelay` |
| `GEMINI_REQUEST_TIMEOUT_MS` | | `60000` | Timeout mỗi request |
| `GEMINI_THINKING_LEVEL` | | `low` | Mức thinking cho Gemini 3+ (`minimal`/`low`/`medium`/`high`); càng cao càng chậm. Model cũ bỏ qua |
| `BOT_TRIGGER` | | `mention` | `mention` \| `always` (chỉ áp dụng cho nhóm) |
| `BOT_NAMES` | | tên Zalo | Các tên gọi bot, không phân biệt dấu |
| `HISTORY_LIMIT` | | `20` | Số tin nhắn ngữ cảnh |
| `GROUP_MEMBERS_CACHE_TTL_SEC` | | `600` | TTL cache thành viên nhóm |
| `MAX_CONTEXT_IMAGES` | | `6` | Số ảnh tối đa gửi cho model |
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

### Gemini key pool (`src/ai`)
- Trạng thái riêng cho từng `(key, model)`: `{ key, model, cooldownUntil }`; chọn key theo round-robin, bỏ qua key đang cooldown.
- `429` → cooldown (ưu tiên `RetryInfo.retryDelay`) → thử key tiếp theo ngay.
- `500/502/503/504/408`, timeout, lỗi mạng → retry tối đa 2 lần trên cùng key (500ms → 1500ms) rồi chuyển key.
- `400` → không retry, trả lỗi. `401/403` → loại key khỏi pool (mọi model) tới khi restart.
- Primary hết key khả dụng → chuyển sang fallback model; fallback cũng hết → `AllKeysExhaustedError` → bot trả lời "Bot đang quá tải…" và cảnh báo Telegram (≤ 1 lần / 10 phút).
- Retry nội bộ của SDK bị tắt (`retryOptions.attempts = 1`) để mọi logic retry nằm ở một chỗ.
- Mỗi bước function calling gọi lại `generate()` nên có thể dùng key/model khác bước trước.
- Log chỉ hiển thị key dạng mask `AIza…abcd`.

Primary model cũng chuyển sang fallback khi mọi key gặp lỗi tạm thời kéo dài (5xx), không chỉ khi gặp 429.

### Trí nhớ (`src/rag`)
Mọi key được tách theo thread, không bao giờ truy vấn chéo:

```
rag:{group|user}:{threadId}:records         HASH  recordId → JSON MemoryRecord
rag:{group|user}:{threadId}:timeline        ZSET  recordId theo createdAt
rag:{group|user}:{threadId}:user:{userId}   SET   recordId có userId là subject (người được nói tới, không tính người nhờ lưu)
```

Tìm kiếm: lọc theo index userId (nếu có) + chấm điểm theo từ khoá trên nội dung và tên subject (không phân biệt dấu tiếng Việt). Đây là tìm kiếm từ khoá, chưa dùng embedding: phù hợp quy mô ghi nhớ của từng nhóm. Nếu cần tìm theo ngữ nghĩa, có thể thay `MemoryStore.search` bằng Upstash Vector mà không phải sửa handler.

### Tìm ảnh (`src/search`)
Model gọi `search_images(query, count ≤ 4)` khi người dùng nhờ tìm/gửi ảnh. Bot gọi Tavily `/search` với `include_images`, tải song song các ảnh ứng viên (chặn SSRF qua mọi redirect, tối đa 5MB, chỉ nhận JPEG/PNG/WebP theo magic bytes), giữ tối đa 4 ảnh hợp lệ rồi gửi thành một tin ngay sau câu trả lời chữ. Mỗi lượt tìm tốn 1 credit Tavily; số lượt mỗi ngày bị giới hạn bởi `IMAGE_SEARCH_DAILY_LIMIT` (key Redis `imgsearch:count:YYYY-MM-DD`). Lỗi Tavily / hết lượt / gửi ảnh lỗi đều báo Telegram.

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

## Lưu ý

- `zca-js` là API không chính thức; dùng tài khoản Zalo phụ để tránh rủi ro bị khoá.
- Muốn bắt buộc quét QR lại: xoá Redis key `zalo:session`.
