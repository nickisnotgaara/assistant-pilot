import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import plugin from "../voice-pilot/approval-plugin/index.mjs";

const owner = process.env.PILOT_VOICE_TELEGRAM_ID;
const temp = mkdtempSync(join(tmpdir(), "pilot-probe-"));
try {
  let tool;
  const database = join(temp, "probe.sqlite");
  const production = resolve(".pilot/approvals.sqlite");
  if (existsSync(production)) {
    const db = new DatabaseSync(production, { readOnly: true });
    try { await backup(db, database); } finally { db.close(); }
  }
  plugin.register({
    pluginConfig: { owner, database, python: "python3", mailScript: resolve("scripts/pilot-mail.py") },
    config: {
      agents: { defaults: { workspace: resolve(".pilot/workspace") } },
      channels: { telegram: { dmPolicy: "allowlist", groupPolicy: "disabled", allowFrom: [owner] } },
    },
    registerTool(factory) {
      const turn = { messageChannel: "telegram", requesterSenderId: owner, nativeChannelId: owner };
      if (factory({ ...turn, requesterSenderId: "0" })) throw Error("Owner check failed");
      tool = factory(turn).find((x) => x.name === "pilot_read");
    },
    registerInteractiveHandler() {}, registerService() {}, on() {},
  });
  const read = async (view, details) => JSON.parse((await tool.execute("probe", { view, details })).content[0].text);
  const status = await read("connections");
  for (const { chatType, online, inbox } of status.messengers) {
    console.log(`Личный ${chatType}:`, online ? "подключён" : "нет связи", "приём:", inbox);
  }
  console.log("Чтение:", status.readable.join(", "));
  console.log("Нет ответа:", status.unavailable.join(", ") || "—");
  if (status.unavailable.length) process.exitCode = 1;
  console.log("Wazzup:", status.wazzup?.items.map((x) => `${x.transport}:${x.state}`).join(", "),
    "приёмник:", status.wazzup?.receiverReady, "адрес проверен:", status.wazzup?.webhookReady,
    "адрес сменился:", status.wazzup?.addressChanged, "последнее входящее в журнале:", status.lastInbound ?? "—");
  for (const chatType of ["telegram", "whatsapp", "max"]) {
    const page = await read("inbox", { chatType, limit: 5 });
    console.log(chatType, "последнее в журнале:", page.items[0]?.date ?? "—",
      "событие amoCRM:", page.crmEvents[0]?.date ?? "—", "недоступно:", page.unavailable.join(", ") || "—");
    if (page.crmEvents.some((event) => event.chatType !== chatType || event.isOut)) throw Error("Wrong channel or direction");
  }
  const objects = await read("objects");
  console.log("Карточки:", objects.length, "демо:", objects.filter((x) => x.demo).length);
  if (!objects.length || objects.some((x) => x.demo)) process.exitCode = 1;
  for (const { id } of objects) {
    const card = await read("object", { objectId: id });
    console.log("Карточка:", card.object.id === id, "история:", Boolean(card.history),
      "недоступно:", card.related?.unavailable.join(", ") || "—");
  }
  const caps = await read("capabilities");
  console.log("Действия настроены:", caps.filter((x) => x.enabled).length, "из", caps.length,
    caps.filter((x) => !x.enabled).map((x) => x.kind).join(", "));
  const digest = await read("digest");
  console.log("Сводка:", Object.keys(digest.sources).join(", "), "неполные выборки:", digest.partial.join(", "));
  console.log("Расписание:", digest.schedule?.enabled ? "включено" : "выключено");
  console.log("Открытые вопросы:", digest.questions.counts.open, "ждут разбора:", digest.questions.coverage.pending,
    "ждут подтверждения:", (await read("pending")).length);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
