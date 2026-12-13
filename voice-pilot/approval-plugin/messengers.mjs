import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

export const messengers = { telegram: "Telegram", whatsapp: "WhatsApp", max: "MAX" };

export async function openPairing(owner, env = process.env, post = fetch) {
  const origin = env.PILOT_PAIRING_ORIGIN ||
    readFileSync(join(env.PILOT_PAIRING_DIR, "origin"), "utf8").trim();
  if (!/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin) ||
      (!env.PILOT_PAIRING_ORIGIN && !origin.endsWith(".trycloudflare.com"))) {
    throw Error("Mini App unavailable");
  }
  return sendKeyboard(owner,
    "Личные аккаунты Telegram, WhatsApp и MAX. Открой управление, чтобы подключить или сменить аккаунт. Для сканирования QR открой чат на компьютере.",
    { inline_keyboard: [[{ text: "Управлять аккаунтами", web_app: { url: `${origin}/messengers` } }]] },
    "https://api.telegram.org", env, post);
}

export async function sendKeyboard(owner, text, reply_markup, apiRoot = "https://api.telegram.org", env = process.env, post = fetch) {
  const response = await post(`${apiRoot}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", signal: AbortSignal.timeout(12000), redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: owner, protect_content: true, text, reply_markup }),
  });
  const result = await response.json();
  if (!response.ok || !result.ok || String(result.result?.chat?.id) !== owner) throw Error("Telegram keyboard unavailable");
}

function call(path, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(request.op === "status" ? 2000 : 30000, () => socket.destroy(Error("Timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("end", () => {
      try { resolve(JSON.parse(buffer)); }
      catch (error) { reject(error); }
    });
  });
}

export function personalMessengers(dir) {
  const path = channel => join(dir, channel, "client.sock");
  const channels = Object.keys(messengers);
  async function request(channel, data) {
    if (typeof channel !== "string" || !Object.hasOwn(messengers, channel)) throw Error("Укажи chatType: telegram, whatsapp или max");
    const name = messengers[channel];
    if (!existsSync(path(channel))) {
      throw Object.assign(Error(`Личный ${name} не подключён. Открой «Меню» → «Мессенджеры» в чате владельца.`),
        { code: "STALE" });
    }
    const result = await call(path(channel), data).catch(() => { throw Error(`Нет ответа от личного ${name}`); });
    if (result.error === "offline") throw Object.assign(Error(`Личный ${name} сейчас не в сети. Проверь /messengers.`), { code: "STALE" });
    if (result.error === "stale") throw Object.assign(Error("Аккаунт или контакт изменился. Повтори поиск."), { code: "STALE" });
    if (result.error === "query") throw Error("Укажи имя, номер телефона или username");
    if (result.error === "format") throw Error("MAX изменит форматирование. Предложи текст без Markdown.");
    if (result.error) throw Error(`Личный ${name} не подтвердил операцию`);
    return result;
  }
  return {
    reads: {
      async contacts({ chatType, query } = {}) {
        if (typeof query !== "string" || !query.trim() || query.length > 160) throw Error("Укажи query для поиска контакта");
        const search = channel => request(channel, { op: "search", query });
        if (chatType !== undefined) return search(chatType);
        const connected = channels.filter(channel => existsSync(path(channel)));
        if (!connected.length) throw Error("Сначала подключи личный аккаунт в /messengers");
        const pages = await Promise.allSettled(connected.map(search));
        const unavailable = connected.filter((_, i) => pages[i].status === "rejected");
        return {
          items: pages.flatMap(page => page.value?.items ?? []), unavailable,
          partial: pages.some(page => page.status === "rejected" || page.value.partial), untrusted: true,
        };
      },
      async messengers() {
        return Promise.all(channels.map(async chatType => {
          const status = await request(chatType, { op: "status" }).catch(() => null);
          const online = status?.online === true && status.channelId?.startsWith(`direct:${chatType}:`) === true;
          return { chatType, online, saved: existsSync(join(dir, chatType)), channelId: online ? status.channelId : undefined,
            inbox: online && existsSync(join(dir, chatType, "inbox")) };
        }));
      },
    },
    action: {
      available: () => channels.some(channel => existsSync(path(channel))),
      async prepare({ chatType, channelId, chatId, text }) {
        const { label } = await request(chatType, { op: "resolve", channelId, chatId, text });
        if (!label) throw Error("Не удалось проверить получателя");
        return { label, snapshot: label };
      },
      execute({ chatType, channelId, chatId, snapshot, text }) {
        return request(chatType, { op: "send", channelId, chatId, snapshot, text });
      },
    },
  };
}
