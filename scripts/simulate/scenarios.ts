/**
 * Kịch bản giả lập cho `npm run simulate`. Sửa thoải mái.
 *
 * - `images`: tên file trong scripts/simulate/images/ hoặc một URL http(s).
 * - `tags`: id những người được tag; trong `text` phải có đúng chuỗi "@<Tên>" tương ứng
 *   để tính vị trí mention giống Zalo thật.
 * - `id` + `quote`: tin này TRẢ LỜI (quote) tin có id tương ứng. `quote: "@bot"` = trả lời tin gần nhất của bot.
 * - `quoteOld`: trả lời một tin CŨ không còn trong lịch sử — bot chỉ có dữ liệu nằm trong payload quote.
 * - Link: URL trong `text` được tự nhận diện (giống tin link của Zalo).
 * - `history`: các tin có sẵn trước đó (bot không xử lý, chỉ làm ngữ cảnh).
 * - `turns`: lần lượt từng tin mới tới; bot chỉ trả lời tin thoả BOT_TRIGGER (tag / gọi tên).
 * - `strangers`: id những người KHÔNG phải bạn bè Zalo của bot (chat riêng sẽ bị từ chối khi DM_FRIENDS_ONLY=true).
 */
import type { Person, ThreadKind } from "../../src/types/index.js";

export interface ScenarioMessage {
  readonly id?: string;
  readonly quote?: string;
  readonly quoteOld?: { readonly from: string; readonly text: string; readonly images?: readonly string[] };
  readonly from: string;
  readonly text: string;
  readonly images?: readonly string[];
  readonly tags?: readonly string[];
  /** Phút trước "bây giờ" (chỉ dùng cho history). */
  readonly minutesAgo?: number;
}

export interface Scenario {
  readonly name: string;
  readonly description: string;
  readonly threadKind: ThreadKind;
  readonly threadName: string;
  readonly bot: Person;
  readonly members: readonly Person[];
  readonly history: readonly ScenarioMessage[];
  readonly turns: readonly ScenarioMessage[];
  readonly strangers?: readonly string[];
}

const BOT: Person = { id: "900000000000000001", name: "Trợ Lý" };
const LAN: Person = { id: "100000000000000001", name: "Lan" };
const NAM: Person = { id: "100000000000000002", name: "Nam" };
const HUNG: Person = { id: "100000000000000003", name: "Hùng" };
const MAI: Person = { id: "100000000000000004", name: "Mai" };

const LONG_HISTORY: readonly ScenarioMessage[] = [
  { from: LAN.id, text: "Cuối tuần này team đi Đà Lạt hay Vũng Tàu đây?", minutesAgo: 170 },
  { from: NAM.id, text: "Vũng Tàu đi, gần mà còn tắm biển", minutesAgo: 165 },
  { from: HUNG.id, text: "Đà Lạt mát hơn, tháng này Vũng Tàu nắng chết", minutesAgo: 160 },
  { from: MAI.id, text: "Mình ok cả hai, miễn đừng đi xe khách đêm", minutesAgo: 150 },
  { from: LAN.id, text: "Vậy vote nhé, mai 12h chốt", minutesAgo: 140 },
  { from: NAM.id, text: "Ai giữ quỹ chuyến này? Năm ngoái Hùng giữ bị lệch 200k đó 😂", minutesAgo: 100 },
  { from: HUNG.id, text: "Oan, tại Mai mua thêm trà sữa không báo", minutesAgo: 98 },
  { from: MAI.id, text: "haha", minutesAgo: 97 },
  { from: LAN.id, text: "Thôi năm nay mình giữ quỹ, mỗi người góp 1tr5 trước thứ 5 nha", minutesAgo: 90 },
  { from: NAM.id, text: "ok", minutesAgo: 89 },
  { from: HUNG.id, text: "Mình đặt homestay được không? Có chỗ này view đồi đẹp https://example.com/homestay", minutesAgo: 60 },
  { from: MAI.id, text: "Đẹp đó, mà nhớ hỏi có chỗ đậu ô tô không", minutesAgo: 55 },
  { from: LAN.id, text: "Hùng hỏi giúp rồi báo lại trước tối nay nhé", minutesAgo: 50 },
  { from: NAM.id, text: "Mình mượn được xe 7 chỗ của anh họ, khỏi đi xe khách", minutesAgo: 20 },
  { from: MAI.id, text: "Tuyệt vời 👏", minutesAgo: 18 },
];

export const scenarios: readonly Scenario[] = [
  {
    name: "summary",
    description: "Nhờ bot tóm tắt (function calling get_chat_history): theo thời gian và theo số tin",
    threadKind: "group",
    threadName: "Team Đi Chơi",
    bot: BOT,
    members: [BOT, LAN, NAM, HUNG, MAI],
    history: LONG_HISTORY,
    turns: [
      { from: HUNG.id, text: "@Trợ Lý tóm tắt cho t 2 tiếng qua xảy ra chuyện gì", tags: [BOT.id] },
      { from: MAI.id, text: "@Trợ Lý 5 tin gần nhất nói gì vậy", tags: [BOT.id] },
      { from: LAN.id, text: "@Trợ Lý tóm tắt từ 1/11 đến hôm nay", tags: [BOT.id] },
    ],
  },
  {
    name: "stranger",
    description: "Chat riêng từ người không phải bạn bè: chỉ nhận lời nhắc kết bạn (một lần), không gọi AI",
    threadKind: "user",
    threadName: "Người lạ",
    bot: BOT,
    members: [BOT, MAI],
    strangers: [MAI.id],
    history: [],
    turns: [
      { from: MAI.id, text: "Chào bạn, cho mình hỏi chút" },
      { from: MAI.id, text: "Alo alo" },
    ],
  },
  {
    name: "tone-direct",
    description: "Giọng chat riêng khi được nhờ sửa code và khi người dùng bổ sung yêu cầu",
    threadKind: "user",
    threadName: "Nam",
    bot: BOT,
    members: [BOT, NAM],
    history: [],
    turns: [
      {
        from: NAM.id,
        text: "Gom logic với giao diện chat Zalo vào thư mục zalo riêng trong service và ui nhé. Danh sách chat giữ nguyên, chỉ gắn icon Zalo lên avatar ở danh sách chat và danh sách tài khoản.",
      },
      { from: NAM.id, text: "Ừ, icon nhỏ ở góc dưới bên phải là được nha." },
    ],
  },
  {
    name: "tone-group",
    description: "Bắt nhịp khi bị trêu trong nhóm và giữ đúng mention khi trả lời",
    threadKind: "group",
    threadName: "Team Đi Ăn",
    bot: BOT,
    members: [BOT, LAN, NAM, MAI],
    history: [
      { from: NAM.id, text: "@Trợ Lý thấy @Lan hay @Mai lên ảnh xinh hơn?", tags: [BOT.id, LAN.id, MAI.id] },
      { from: BOT.id, text: "Cả @Lan với @Mai đều xinh nhất nhóm, đồng hạng nhất luôn!", tags: [LAN.id, MAI.id] },
    ],
    turns: [
      { from: LAN.id, text: "@Trợ Lý nghe thảo mai quá nha 😂", tags: [BOT.id] },
      { from: MAI.id, text: "@Trợ Lý thế ai hạng 1 ai hạng 2, chốt đi", tags: [BOT.id] },
    ],
  },
  {
    name: "birthday-context",
    description: "Suy ra ngày sinh nhật từ chữ ‘mai’ trong tin nhắn hôm qua",
    threadKind: "group",
    threadName: "Team Đi Ăn",
    bot: BOT,
    members: [BOT, LAN, NAM, HUNG],
    history: [
      { from: LAN.id, text: "@Nam mai sinh nhật Hùng đó, nhớ mua quà nha", tags: [NAM.id], minutesAgo: 1440 },
    ],
    turns: [
      { from: LAN.id, text: "Trợ lý ơi sinh nhật Hùng là hôm nào nhỉ?" },
    ],
  },
  {
    name: "group",
    description: "Nhóm 'Team Đi Ăn': ghi nhớ, đọc ảnh trong lịch sử, tra cứu + tag, không tìm thấy, gọi tên không tag",
    threadKind: "group",
    threadName: "Team Đi Ăn",
    bot: BOT,
    members: [BOT, LAN, NAM, HUNG, MAI],
    history: [
      { from: LAN.id, text: "Tối nay team đi ăn gì đây mọi người?", minutesAgo: 30 },
      { from: NAM.id, text: "Quán đầu ngõ ngon lắm nè", images: ["pho.jpg"], minutesAgo: 28 },
      { from: HUNG.id, text: "Mình thì thích món này hơn", images: ["banh-mi.jpg"], minutesAgo: 27 },
      { from: MAI.id, text: "Bé nhà mình hôm nay lười ghê", images: ["cat.jpg"], minutesAgo: 20 },
      { from: LAN.id, text: "@Nam mai sinh nhật Hùng đó, nhớ mua quà nha", tags: [NAM.id], minutesAgo: 15 },
    ],
    turns: [
      {
        from: LAN.id,
        text: "@Trợ Lý nhớ giúp là @Nam thích ăn phở bò và bị dị ứng hải sản nhé",
        tags: [BOT.id, NAM.id],
      },
      { from: HUNG.id, text: "ê mọi người ơi tối nay mấy giờ đi?" },
      { from: HUNG.id, text: "@Trợ Lý ảnh Nam gửi lúc nãy là món gì vậy? còn ảnh của Mai là gì?", tags: [BOT.id] },
      { from: MAI.id, text: "@Trợ Lý @Nam thích ăn gì, có kiêng gì không?", tags: [BOT.id, NAM.id] },
      { from: HUNG.id, text: "@Trợ Lý thế @Lan thích ăn gì?", tags: [BOT.id, LAN.id] },
      { from: LAN.id, text: "Trợ lý ơi sinh nhật Hùng là hôm nào nhỉ?" },
    ],
  },
  {
    name: "reply",
    description: "Trả lời (quote) tin có ảnh / link / chữ, tag bot chỉ kèm ảnh, tag bot chỉ kèm link, quote tin cũ, trả lời tin của bot",
    threadKind: "group",
    threadName: "Team Đi Ăn",
    bot: BOT,
    members: [BOT, LAN, NAM, HUNG, MAI],
    history: [
      { id: "pho", from: NAM.id, text: "Quán đầu ngõ nè", images: ["pho.jpg"], minutesAgo: 40 },
      { id: "cat", from: MAI.id, text: "[ảnh]", images: ["cat.jpg"], minutesAgo: 35 },
      { id: "wiki", from: HUNG.id, text: "đọc thử bài này đi https://vi.wikipedia.org/wiki/Ph%E1%BB%9F", minutesAgo: 30 },
      { id: "plan", from: LAN.id, text: "Tối nay 7h tập trung ở cổng công ty, ai đến trễ bao trà sữa nha", minutesAgo: 25 },
      { from: HUNG.id, text: "ok", minutesAgo: 24 },
      { from: MAI.id, text: "ok luôn, mà hôm nay trời mưa to quá", minutesAgo: 23 },
    ],
    turns: [
      { from: LAN.id, quote: "cat", text: "@Trợ Lý con này giống gì vậy?", tags: [BOT.id] },
      { from: NAM.id, quote: "wiki", text: "@Trợ Lý tóm tắt giúp mình với", tags: [BOT.id] },
      { from: HUNG.id, quote: "plan", text: "@Trợ Lý mấy giờ nhỉ, đến trễ thì sao?", tags: [BOT.id] },
      { from: MAI.id, text: "@Trợ Lý", images: ["banh-mi.jpg"], tags: [BOT.id] },
      { from: HUNG.id, text: "@Trợ Lý https://nodejs.org/en/blog", tags: [BOT.id] },
      {
        from: LAN.id,
        quoteOld: { from: HUNG.id, text: "[ảnh]", images: ["banh-mi.jpg"] },
        text: "@Trợ Lý món trong ảnh này tên gì?",
        tags: [BOT.id],
      },
      { from: MAI.id, quote: "@bot", text: "thật á? ngon không" },
    ],
  },
  {
    name: "qr-group",
    description: "Lệnh /qr trong nhóm: phải tag bot; không tag → bỏ qua; số tiền sai → hướng dẫn; chính chủ gõ /qr trong nhóm → bỏ qua",
    threadKind: "group",
    threadName: "Team Đi Ăn",
    bot: BOT,
    members: [BOT, LAN, NAM, HUNG],
    history: [{ from: LAN.id, text: "Tiền ăn tối nay mỗi người 85k nha", minutesAgo: 5 }],
    turns: [
      { from: NAM.id, text: "@Trợ Lý /qr 85000", tags: [BOT.id] },
      { from: HUNG.id, text: "/qr 85000" },
      { from: HUNG.id, text: "@Trợ Lý /qr 85k", tags: [BOT.id] },
      { from: NAM.id, text: "@Trợ Lý /qr-meme 1231", tags: [BOT.id] },
      { from: NAM.id, text: "/qr-meme 1231" },
      { from: LAN.id, text: "@Trợ Lý /qr abc", tags: [BOT.id] },
      { from: BOT.id, text: "/qr 100000" },
    ],
  },
  {
    name: "qr-direct",
    description: "Lệnh /qr trong chat riêng: người kia gõ (không cần tag) và chính chủ tài khoản gõ đều gửi QR",
    threadKind: "user",
    threadName: "Nam",
    bot: BOT,
    members: [BOT, NAM],
    history: [{ from: NAM.id, text: "Anh ơi gửi em số tài khoản với", minutesAgo: 2 }],
    turns: [
      { from: BOT.id, text: "/qr 1.5tr" },
      { from: NAM.id, text: "/qr 20.000" },
      { from: BOT.id, text: "/qr-meme 50k" },
      { from: NAM.id, text: "/QR-MEME 1231" },
      { from: BOT.id, text: "ok em nhé" },
      { from: BOT.id, text: "/qr nhầm" },
    ],
  },
  {
    name: "direct",
    description: "Chat riêng với Nam: gửi ảnh nhờ nhớ, hỏi lại, hỏi về người khác",
    threadKind: "user",
    threadName: "Nam",
    bot: BOT,
    members: [BOT, NAM],
    history: [{ from: NAM.id, text: "Chào bot", minutesAgo: 5 }],
    turns: [
      { from: NAM.id, text: "Đây là món mình thích nhất, nhớ giúp mình nhé", images: ["banh-mi.jpg"] },
      { from: NAM.id, text: "Mình thích ăn món gì nhất ấy nhỉ?" },
      { from: NAM.id, text: "Thế Lan thích ăn gì?" },
    ],
  },
];
