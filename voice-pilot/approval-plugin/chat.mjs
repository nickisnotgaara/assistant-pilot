import { Approvals } from "./approvals.mjs";
import { capabilities, intent } from "./intents.mjs";

const prefix = "pflip";
const menuButtons = [
  [{ text: "Что требует внимания?", callback_data: `${prefix}:menu:urgent` }],
  [{ text: "Что по объекту?", callback_data: `${prefix}:menu:objects` },
    { text: "На подтверждение", callback_data: `${prefix}:menu:pending` }],
];
const escape = (text) => String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const shown = (result) => ({ content: [{ type: "text", text: JSON.stringify(result) }] });

export function pilotChat({ db, owner, actions, reads, send, now = Date.now }) {
  const approvals = new Approvals(db, { now });
  const ownDm = (ctx) => ctx.channel === "telegram" && ctx.auth?.isAuthorizedSender === true &&
    ctx.isGroup === false && ctx.accountId === "default" && ctx.senderId === owner &&
    ctx.conversationId === owner && ctx.callback?.chatId === owner;
  const pilotViews = {
    ...reads,
    capabilities: () => capabilities(actions),
    pending: () => approvals.pending(owner),
    menu: async () => {
      await send("Можно написать или сказать голосом:\n«Что сейчас по Ленина?»\n«Найди последнюю смету»\n«Напомни в пятницу в 10:00 запросить акт».", menuButtons);
      return { sent: true };
    },
  };

  async function read(view, details = {}) {
    if (!Object.hasOwn(pilotViews, view)) throw Error("Unknown view");
    return shown(await pilotViews[view](details));
  }

  async function propose(kind, details) {
    if (!Object.hasOwn(actions, kind) || !actions[kind].available()) throw Error("Action or integration unavailable");
    const verified = details?.objectId && reads.objects
      ? (await reads.objects()).find((object) => object.id === details.objectId)
      : undefined;
    if (details?.objectId && reads.objects && !verified) throw Error("Unknown object");
    const { data, preview } = intent(kind, details, { object: verified?.address || verified?.name });
    const proposal = approvals.stage(owner, kind, data, preview);
    if (!proposal.isNew) return shown({ status: proposal.status, repeated: true });
    try {
      const receipt = await send(preview, [[
        { text: "Подтвердить", callback_data: `${prefix}:approve:${proposal.id}` },
        { text: "Исправить", callback_data: `${prefix}:edit:${proposal.id}` },
        { text: "Пропустить", callback_data: `${prefix}:skip:${proposal.id}` },
      ]]);
      const deliveredTo = String(receipt?.chatId ?? receipt?.target?.id ?? "");
      if (!/^\d+$/.test(String(receipt?.messageId ?? "")) || deliveredTo !== owner ||
          !approvals.publish(proposal.id, String(receipt.messageId))) throw Error("Preview was not delivered");
    } catch (error) {
      approvals.discard(proposal.id);
      throw Error("Could not deliver the preview. Nothing changed.", { cause: error });
    }
    return shown({ status: "pending", previewDelivered: true, expiresInMinutes: 30 });
  }

  async function callback(ctx) {
    if (!ownDm(ctx)) return { handled: true };
    const menu = /^menu:(urgent|objects|pending)$/.exec(ctx.callback.payload);
    if (menu) {
      const requests = {
        urgent: "Что требует моего внимания сегодня? Посмотри сводку.",
        objects: "Покажи мои объекты и спроси, какой открыть.",
        pending: "Покажи предложения, которые ждут подтверждения.",
      };
      return { handled: true, submitText: requests[menu[1]] };
    }
    const match = /^(approve|edit|skip):([0-9a-f]{32})$/.exec(ctx.callback.payload);
    if (!match) return { handled: true };
    const [, choice, id] = match;
    const outcome = await approvals.decide({ owner, id, choice, messageId: String(ctx.callback.messageId) }, async (kind, data, actionId) => {
      if (!Object.hasOwn(actions, kind) || !actions[kind].available()) {
        throw Object.assign(Error("Action unavailable"), { code: "STALE" });
      }
      return actions[kind].execute(data, actionId);
    });
    const notes = {
      not_found: "Предложение не найдено. Ничего не изменилось.",
      unpublished: "Кнопка ещё не готова. Попробуйте ещё раз.",
      executing: "Подтверждение уже принято. Ждём результат.",
      settling: "Это предложение уже обрабатывается.",
      expired: "Время подтверждения истекло. Попросите новое предложение.",
      cancelled: choice === "edit" ? "Старое предложение отменено. Напишите, что исправить." : "Пропущено. Ничего не изменилось.",
      stale: "Данные изменились или сервис отключён. Проверьте актуальное состояние и попросите новое предложение.",
      uncertain: "Сервис не подтвердил результат. Автоповтора не будет. Проверьте запись в сервисе.",
    };
    let text = notes[outcome.status] ?? "Предложение уже закрыто.";
    if (outcome.status === "done") {
      const link = outcome.result.url;
      text = `Выполнено. Номер записи: ${outcome.result.reference}`;
      if (typeof link === "string" && /^https:\/\/[^ \r\n]+$/.test(link)) text += `\n${link}`;
    }
    if (["expired", "cancelled", "stale", "uncertain", "done"].includes(outcome.status)) {
      try { await ctx.respond.clearButtons(); } catch {}
    }
    await ctx.respond.reply({ text: escape(text) });
    return { handled: true };
  }

  return { read, propose, callback, claimNotice: (key) => approvals.claimNotice(key) };
}
