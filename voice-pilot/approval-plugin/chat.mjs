import { Approvals } from "./approvals.mjs";
import { capabilities, intent } from "./intents.mjs";
import { categories, clean, DAY, dateOf, keyOf, msk } from "./questions.mjs";
import { coverageLine, formatDigest, questionButton, questionLine, reviewButtons } from "./notices.mjs";
import { messengers } from "./messengers.mjs";

const prefix = "pflip";
const channels = Object.entries(messengers).map(([key, text]) => ({ text, callback_data: `${prefix}:inbox:${key}` }));
const reconnect = [{ text: "Настроить приём Wazzup", callback_data: `${prefix}:menu:receiver` }];
const moscow = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
});
const stamp = (date) => moscow.format(new Date(date));
const menuButtons = [
  [{ text: "Что требует внимания?", callback_data: `${prefix}:menu:urgent` }],
  [{ text: "Утро", callback_data: "pflip:report:morning" }, { text: "Вечер", callback_data: "pflip:report:evening" },
    { text: "Неделя", callback_data: "pflip:report:week" }],
  ...reviewButtons,
  [{ text: "Мои обещания", callback_data: "pflip:list:promises:0" },
    { text: "Расписание сводок", callback_data: "pflip:report:settings" }],
  channels,
  [{ text: "Что по объекту?", callback_data: `${prefix}:menu:objects` },
    { text: "На подтверждение", callback_data: `${prefix}:menu:pending` }],
  [{ text: "Почта", callback_data: `${prefix}:menu:mail` },
    { text: "Планы", callback_data: `${prefix}:menu:agenda` },
    { text: "Финансы", callback_data: `${prefix}:menu:finance` }],
  [{ text: "amoCRM", callback_data: "pflip:menu:amo" }, { text: "Google Диск", callback_data: "pflip:menu:drive" }],
  [{ text: "Проверить подключения", callback_data: `${prefix}:menu:connections` }],
];
const back = [{ text: "Главное меню", callback_data: "pflip:menu:home" }];
const approvalButtons = id => [[
  { text: "Подтвердить", callback_data: `${prefix}:approve:${id}` },
  { text: "Исправить", callback_data: `${prefix}:edit:${id}` },
  { text: "Пропустить", callback_data: `${prefix}:skip:${id}` },
]];
const money = value => Number.isSafeInteger(value) ? `${(value / 100).toLocaleString("ru-RU")} ₽` : "нет данных";
function scheduleStatus(current) {
  if (!current?.enabled) return "Рассылка выключена.";
  const hm = (h, m) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const evening = current.eveningHour == null ? "" : ` и ${hm(current.eveningHour, current.eveningMinute)}`;
  return `Сводки: ${hm(current.hour, current.minute)}${evening} МСК.`;
}
const escape = (text) => String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const shown = (result) => ({ content: [{ type: "text", text: JSON.stringify(result ?? null) }] });

function recentMessages(channel, { items, crmEvents, unavailable, addressChanged, webhookReady, direct }) {
  const lines = [`${messengers[channel]} · входящие за 7 дней · МСК`];
  if (direct) lines.push("Личные сообщения поступают напрямую.");
  else if (addressChanged) lines.push("Адрес приёма изменился. Новые тексты пока не поступают.");
  else if (!webhookReady) lines.push("Приём новых текстов не подтверждён.");
  const recent = crmEvents.filter(event => !event.matchedInJournal);
  if (items.length) {
    lines.push("Журнал сообщений:");
    for (const message of items.slice(0, 5)) {
      const text = message.text.length > 320 ? `${message.text.slice(0, 320)}…` : message.text;
      lines.push(`${stamp(message.date)} · ${message.sender || message.chat}: ${text || "[вложение]"}`);
    }
  }
  if (recent.length) {
    lines.push("amoCRM · без текста:");
    for (const event of recent.slice(0, Math.max(2, 5 - items.length))) {
      lines.push(`${stamp(event.date)} · ${event.contact || "Контакт не указан"}${event.url ? `\n${event.url}` : ""}`);
    }
  }
  if (unavailable.includes("amo")) lines.push("amoCRM не ответила.");
  if (unavailable.includes("journal")) lines.push("Журнал недоступен.");
  if (!items.length && !recent.length) lines.push("В доступных данных входящих не вижу. История неполная.");
  return lines.join("\n");
}

export function pilotChat({ db, owner, actions, reads, send, background, now = Date.now, remember, pair }) {
  const approvals = new Approvals(db, { now });
  const ownDm = (ctx) => ctx.channel === "telegram" && ctx.auth?.isAuthorizedSender === true &&
    ctx.isGroup === false && ctx.accountId === "default" && ctx.senderId === owner &&
    ctx.conversationId === owner && ctx.callback?.chatId === owner;
  const pilotViews = {
    ...reads,
    capabilities: () => capabilities(actions),
    pending: () => approvals.pending(owner).map(row => row.preview),
    menu: async () => {
      const lines = ["Что проверим? Можно написать или сказать голосом."];
      if (reads.schedule) lines.push(scheduleStatus(await reads.schedule()));
      if (approvals.pending(owner).length) lines.push("Есть карточки на согласование. Нажми «На подтверждение».");
      await send(lines.join("\n"), pair ? [...menuButtons, [{ text: "Мессенджеры", callback_data: "pflip:accounts" }]] : menuButtons);
      return { sent: true };
    },
  };

  async function read(view, details = {}) {
    if (!Object.hasOwn(pilotViews, view)) throw Error("Unknown view");
    const result = await pilotViews[view](details);
    if (view === "inbox" || view === "wazzup") {
      const connection = approvals.lastWazzupConnection();
      if (connection) result.lastConnectionAt = new Date(connection.started).toISOString();
    }
    return shown(result);
  }

  const deliver = (key, sendNotice) => approvals.deliverNotice(`${owner}:${key}`, sendNotice);

  async function checkReceiver() {
    const connection = approvals.lastWazzupConnection();
    if (!connection || !actions["wazzup.connect"]?.available()) return;
    const status = await reads.wazzup();
    if (!status.addressChanged) return;
    await deliver(`wazzup:address:${connection.id}`, () =>
      send("У Wazzup сменился адрес приёма. Тексты новых сообщений не доходят. Нажми «Настроить приём Wazzup» и подтверди новый адрес. Входящие по данным amoCRM можно посмотреть кнопками ниже.",
        [reconnect, channels]));
  }

  function verifyReply(data) {
    if (!data.questionId) return;
    const q = reads.questions({ questionId: data.questionId });
    if (q.closedAt || q.version !== data.version || !q.route ||
        ["channelId", "chatType", "chatId"].some(k => q.route[k] !== data[k])) {
      throw Object.assign(Error("Перепроверь вопрос и получателя"), { code: "STALE" });
    }
  }

  async function propose(kind, details) {
    if (!Object.hasOwn(actions, kind) || !actions[kind].available()) throw Error("Action or integration unavailable");
    const verified = details?.objectId && reads.objects
      ? (await reads.objects()).find((object) => object.id === details.objectId)
      : undefined;
    if (details?.objectId && reads.objects && !verified) throw Error("Unknown object");
    const { data } = intent(kind, details);
    if (kind === "wazzup.send" || kind === "messenger.send") verifyReply(data);
    const check = await actions[kind].prepare?.(data);
    const { preview } = intent(kind, details, { object: verified?.address || verified?.name, target: check?.label });
    if (check?.snapshot) data.snapshot = check.snapshot;
    const proposal = approvals.stage(owner, kind, data, preview);
    if (!proposal.isNew) return shown({ status: proposal.status, repeated: true });
    // Published before the card is sent: a fast click must not race the status change.
    if (!approvals.publish(proposal.id)) throw Error("Proposal expired before the preview");
    try {
      await send(preview, approvalButtons(proposal.id));
    } catch (error) {
      approvals.discard(proposal.id);
      throw Error("Could not deliver the preview. Nothing changed.", { cause: error });
    }
    return shown({ status: "pending", previewDelivered: true, expiresInMinutes: 30 });
  }

  async function report(action) {
    if (action === "settings") {
      const current = await reads.schedule();
      await send(`${scheduleStatus(current)}\nДля другого времени напиши, например: «Сводки в 9 и 20 МСК».`, [
        [{ text: "Настроить 08:30 и 19:00", callback_data: "pflip:report:enable" }],
        ...(current?.enabled ? [[{ text: "Приостановить", callback_data: "pflip:report:pause" }]] : []),
      ]);
      return;
    }
    if (action === "enable" || action === "pause") {
      const result = action === "enable" ? await propose("digest.schedule", {
        hour: 8, minute: 30, eveningHour: 19, eveningMinute: 0, weekly: true, mail: true, alerts: true,
      }) : await propose("digest.pause", {});
      if (JSON.parse(result.content[0].text).repeated) await showPending();
      return;
    }
    const period = action === "sources" ? "week" : action;
    const digest = await reads.digest({ period });
    if (action !== "sources") return send(formatDigest(now(), digest, digest), reviewButtons);
    const { news, coverage } = digest.questions;
    const lines = ["Источники за 7 дней · МСК"];
    for (const row of news.slice(0, 10)) {
      lines.push(`${stamp(row.at)} · ${row.channel} · ${clean(row.person, 50)}\n${row.summary}\n${row.source}`);
    }
    if (!news.length) lines.push("В разобранных сообщениях за неделю нет обновлений по делам.");
    for (const e of digest.sources.activity?.items ?? []) {
      lines.push(`${stamp(e.date)} · ${e.chatType} · ${e.contact || "Контакт не указан"} · amoCRM, без текста\n${e.url || ""}`);
    }
    lines.push(coverageLine(coverage, digest), "Цитаты и историю сроков можно открыть в карточке вопроса.");
    return send(lines.filter(Boolean).join("\n\n").slice(0, 3800), [channels, reviewButtons[1]]);
  }

  async function showList(filter, offset) {
    const result = await reads.questions({ filter, offset, limit: 6 });
    const names = Object.fromEntries((await reads.objects()).map(c => [c.id, c.name]));
    const heading = { mine: "Вопросы к тебе", waiting: "Ждём от других", all: "Все открытые вопросы",
      promises: "Мои обещания", closed: "Закрытые вопросы" }[filter];
    const lines = [`${heading}: ${result.total} · МСК`];
    const buttons = [];
    for (const [i, q] of result.items.entries()) {
      lines.push(`${i + 1}. ${categories[q.kind]} · ${questionLine(q, names)}`);
      buttons.push([questionButton(q, `${i + 1}. ${clean(q.person, 32)} · ${clean(q.title, 25)}`)]);
    }
    const pages = [];
    if (offset) pages.push({ text: "Назад", callback_data: `pflip:list:${filter}:${offset - 6}` });
    if (result.nextOffset) pages.push({ text: "Дальше", callback_data: `pflip:list:${filter}:${result.nextOffset}` });
    if (pages.length) buttons.push(pages);
    if (result.items.length) lines.push("Можно голосом: «По первому запроси детали, второй решён по телефону».");
    lines.push(coverageLine(result.coverage));
    await send(lines.filter(Boolean).join("\n\n"), [...buttons, reviewButtons[0], [
      { text: "Открытые", callback_data: "pflip:list:all:0" }, { text: "Закрытые", callback_data: "pflip:list:closed:0" },
    ]]);
    remember?.("review", { at: now(), rows: result.items.map(({ id, version }) => ({ id, version })) });
  }

  async function question(action, questionId, version) {
    const q = await reads.questions({ questionId });
    if (version !== q.version && action !== "view") {
      await send("Появились новые данные. Проверь вопрос ещё раз.", [[questionButton(q)]]);
      return;
    }
    if (action === "view") {
      const names = Object.fromEntries((await reads.objects()).map(c => [c.id, c.name]));
      const lines = [`${q.closedAt ? "Закрыто" : categories[q.kind]} · ${questionLine(q, names)}`,
        `С ${stamp(q.createdAt)} МСК`];
      for (const e of q.history.slice(-5)) {
        lines.push(`${stamp(e.at)} · ${e.channel || "Владелец"} · ${clean(e.quote || e.reason || "Решено", 260)}` +
          (e.previousDue ? `\nСрок: ${e.previousDue} → ${e.due}` : "") + `\n${clean(e.source, 256)}`);
      }
      const button = (text, verb) => ({ text, callback_data: `pflip:q:${verb}:${questionId}:${q.version}` });
      const buttons = [];
      if (!q.closedAt) {
        buttons.push([button(q.mine ? "Подготовить ответ" : "Напомнить человеку", "draft")],
          [button("Решено", "resolve"), button("Завтра в 09:00", "snooze")]);
        if (!q.objectId && !q.agreementId) buttons.push([button("Привязать к объекту", "assign")]);
      } else if (!q.agreementId) buttons.push([button("Вернуть в открытые", "reopen")]);
      await send(lines.join("\n\n").slice(0, 3800), [...buttons, reviewButtons[1]]);
      return;
    }
    if (action === "draft" || action === "assign") {
      const instruction = action === "assign" ? "Уточни объект и подготовь привязку вопроса через question.update."
        : "Подготовь короткий ответ по вопросу. Если это ожидание — карточку напоминания адресату по исходному входящему. Не соглашайся на условия за меня.";
      return { handled: true, submitText: `Открой questions с questionId=${questionId}, версия ${version}. ${instruction}` };
    }
    const reasons = { resolve: "Решено владельцем", snooze: "Вернуться завтра", reopen: "Снова актуально" };
    const result = action === "resolve" && q.agreementId
      ? await propose("agreement.resolve", { objectId: q.objectId, agreementId: q.agreementId, what: q.title })
      : await propose("question.update", {
        questionId, version, operation: action, reason: reasons[action],
        ...(action === "snooze" && { until: `${dateOf(now() + DAY)}T09:00:00+03:00` }),
      });
    if (JSON.parse(result.content[0].text).repeated) await send("Карточка уже отправлена. Проверь «На подтверждение».");
  }

  async function showPending(id) {
    const rows = approvals.pending(owner);
    const row = id ? rows.find(card => card.id === id) : rows.length === 1 ? rows[0] : null;
    if (row) return send(row.preview, approvalButtons(row.id));
    if (id || !rows.length) return send(id ? "Карточка уже закрыта или срок истёк." : "Нет действий на подтверждение.", [back]);
    await send("Выбери действие. На кнопках указан срок подтверждения, МСК.", [
      ...rows.map(card => [{ text: `${stamp(card.expires)} · ${clean(card.preview.split("\n")[0], 42)}`,
        callback_data: `pflip:pending:${card.id}` }]), back,
    ]);
  }

  async function shortcut(action, objectKey) {
    if (action === "home") return pilotViews.menu();
    if (action === "pending") return showPending(objectKey);
    if (action === "urgent") return report(msk.format(now()).slice(11, 13) < "12" ? "morning" : "evening");
    const lines = [];
    const buttons = [];
    if (action === "objects") {
      const objects = await reads.objects();
      if (!objectKey) {
        lines.push(objects.length ? "Какой объект открыть?" : "В реестре пока нет объектов. Напиши адрес и название нового объекта.");
        for (const item of objects.slice(0, 15)) buttons.push([{ text: clean(item.name, 55), callback_data: `pflip:objects:${keyOf(item.id)}` }]);
        if (objects.length > 15) lines.push("Показаны первые 15. Другой объект можно найти по адресу.");
      } else {
        const item = objects.find(o => keyOf(o.id) === objectKey);
        if (!item) return send("Объект не найден. Открой список заново.", [back]);
        const card = await reads.object({ objectId: item.id });
        const { budget, questions, related } = card;
        lines.push(`${item.name}${item.demo ? " · демо" : ""}`, related?.sources.amo?.stage || item.stage,
          `Открытых вопросов: ${questions.counts.open} · к тебе: ${questions.counts.mine}`,
          `Оплачено: ${money(budget.paidKopecks)} · остаток сметы: ${money(budget.remainingBudgetKopecks)}`);
        for (const q of questions.items.slice(0, 4)) buttons.push([questionButton(q, clean(q.title, 55))]);
        if (related?.unavailable.length) lines.push(`Нет ответа: ${related.unavailable.join(", ")}.`);
        lines.push("Для подробностей напиши адрес и что проверить: договорённости, документы или расходы.");
      }
    } else if (action === "finance") {
      lines.push("Финансы по текущему реестру");
      for (const { object, budget, payments } of await reads.portfolio()) {
        lines.push(`\n${object}\nОплачено: ${money(budget.paidKopecks)} · согласовано: ${money(budget.committedKopecks)}`,
          `Остаток сметы: ${money(budget.remainingBudgetKopecks)} · прогноз прибыли: ${money(budget.expectedProfitKopecks)}`);
        for (const p of payments.slice(0, 3)) lines.push(`• ${p.payBy} · ${p.category} · ${money(p.amountKopecks)}`);
      }
    } else if (action === "agenda") {
      const { sources, unavailable, partial } = await reads.digest({ period: "morning" });
      lines.push("Сегодня · МСК");
      for (const event of sources.calendar?.items ?? []) {
        if (event.status !== "cancelled") lines.push(`• ${event.start?.dateTime ? stamp(event.start.dateTime) : "Весь день"} · ${clean(event.summary, 100) || "Встреча"}`);
      }
      for (const task of sources.singularity?.items ?? []) lines.push(`• ${clean(task.title, 100)} · ${(task.deadline || task.start).slice(0, 10)}`);
      const relevant = key => ["calendar", "singularity"].includes(key);
      if (unavailable.some(relevant)) lines.push(`Нет данных: ${unavailable.filter(relevant).join(", ")}.`);
      if (partial.some(relevant)) lines.push("Показана часть расписания.");
      if (lines.length === 1) lines.push("Встреч и задач со сроком на сегодня в выборке нет.");
    } else if (action === "mail") {
      const pages = await Promise.allSettled([reads.gmail({ query: "in:inbox newer_than:1d" }), reads.mailru({ days: 1 })]);
      for (const [i, page] of pages.entries()) {
        const name = i === 0 ? "Gmail" : "Mail.ru";
        if (page.status === "rejected") { lines.push(`${name} недоступна.`); continue; }
        lines.push(`${name} · последние входящие`);
        for (const m of page.value.items.slice(0, 5)) lines.push(`• ${clean(m.sender, 60)} · ${clean(m.subject, 110) || "Без темы"}`);
        if (!page.value.items.length) lines.push("В доступной выборке писем нет.");
      }
      lines.push("Чтобы открыть письмо, назови тему или отправителя.");
    } else {
      const drive = action === "drive";
      const page = drive ? await reads.drive({ folderId: "root" }) : await reads.amo();
      lines.push(drive ? "Google Диск · в корне" : "amoCRM · сделки");
      for (const item of page.items.slice(0, 10)) lines.push(`• ${clean(drive ? item.name : item.title, 130) || "Без названия"}`);
      if (!page.items.length) lines.push("В доступной выборке записей нет.");
      lines.push(drive ? "Назови файл или папку для поиска по Диску." : "Назови сделку или адрес для подробностей.");
    }
    await send(lines.filter(Boolean).join("\n").slice(0, 3800), [...buttons, back]);
  }

  async function callback(ctx) {
    if (!ownDm(ctx)) return { handled: true };
    const payload = ctx.callback.payload;
    if (payload === "accounts") {
      await accounts();
      return { handled: true };
    }
    const digest = /^report:(morning|evening|week|sources|settings|enable|pause)$/.exec(payload);
    const list = /^list:(mine|waiting|all|closed|promises):(\d{1,6})$/.exec(payload);
    const card = /^q:(view|resolve|snooze|reopen|draft|assign):([a-f0-9]{24}):(\d+)$/.exec(payload);
    if (digest || list || card) {
      try {
        if (digest) await report(digest[1]);
        if (list) await showList(list[1], Number(list[2]));
        if (card) return await question(card[1], card[2], Number(card[3])) ?? { handled: true };
      } catch { await send("Не удалось обновить сводку или вопрос. Открой список заново.", reviewButtons); }
      return { handled: true };
    }
    const channel = /^inbox:(telegram|whatsapp|max)$/.exec(ctx.callback.payload)?.[1];
    if (channel) {
      const result = await reads.inbox({ chatType: channel, days: 7, limit: 5 });
      await send(recentMessages(channel, result), result.addressChanged ? [reconnect, channels] : [channels]);
      return { handled: true };
    }
    const selected = /^(objects|pending):([a-f0-9]{24,32})$/.exec(payload);
    const menu = /^menu:(home|urgent|objects|pending|mail|agenda|finance|connections|receiver|drive|amo)$/.exec(payload) ?? selected;
    if (menu) {
      if (menu[1] === "connections") {
        const report = await reads.connections();
        const lines = [`Отвечают: ${report.readable.join(", ") || "—"}`];
        for (const { chatType, online, inbox } of report.messengers ?? []) {
          lines.push(`Личный ${messengers[chatType]}: ${!online ? "нет связи" : inbox ? "подключён, приём включён" : "контакты и отправка"}`);
        }
        if (report.unavailable.length) lines.push(`Нет ответа: ${report.unavailable.join(", ")}`);
        if (report.wazzup) {
          lines.push(report.wazzup.addressChanged ? "У Wazzup старый адрес приёма."
            : report.wazzup.webhookReady ? "Wazzup: адрес приёма проверен." : "Wazzup: приём не подтверждён.");
          lines.push(report.lastInbound ? `Последнее входящее в журнале: ${stamp(report.lastInbound)} МСК.`
            : "В текущем журнале входящих пока нет. История чатов неполная.");
          const disabled = report.wazzup.items.filter((x) => x.state !== "active");
          if (disabled.length) lines.push(`Каналы неактивны: ${disabled.map((x) => x.transport).join(", ")}`);
        }
        await send(lines.join("\n"), report.wazzup?.receiverReady && report.wazzup.webhookReady === false
          ? [reconnect, channels] : [channels]);
        return { handled: true };
      }
      if (menu[1] === "receiver") {
        try {
          if ((await reads.wazzup()).webhookReady) {
            await send("Актуальный адрес Wazzup уже подключён.", [channels]);
            return { handled: true };
          }
          const result = await propose("wazzup.connect", {});
          if (JSON.parse(result.content[0].text).repeated) await send("Карточка уже отправлена. Проверь «На подтверждение».");
        } catch { await send("Пока не удалось проверить приёмник Wazzup. Адрес не изменён."); }
        return { handled: true };
      }
      try { await shortcut(menu[1], menu[2]); }
      catch { await send("Не удалось открыть раздел. Проверь подключения или повтори запрос.", [back]); }
      return { handled: true };
    }
    const match = /^(approve|edit|skip):([0-9a-f]{32})$/.exec(ctx.callback.payload);
    if (!match) return { handled: true };
    const [, choice, id] = match;
    let archive, scheduleChanged;
    const decision = approvals.decide({ owner, id, choice }, async (kind, data, actionId) => {
      if (!Object.hasOwn(actions, kind) || !actions[kind].available()) {
        throw Object.assign(Error("Action unavailable"), { code: "STALE" });
      }
      if (kind === "drive.zip") archive = data.title;
      scheduleChanged = kind === "digest.schedule" || kind === "digest.pause";
      if (kind === "wazzup.send" || kind === "messenger.send") verifyReply(data);
      return actions[kind].execute(data, actionId);
    });
    if (archive && background) {
      background(decision.then((outcome) => {
        if (outcome.status === "done") return;
        return send(outcome.status === "stale"
          ? `«${archive}»: не удалось собрать полный ZIP. Ничего не отправлено. Запроси архив заново.`
          : `«${archive}»: Telegram не подтвердил все части ZIP. Проверь файлы в чате.`);
      }));
      try { await ctx.respond.clearButtons(); } catch {}
      await ctx.respond.reply({ text: escape(`Собираю «${archive}». Можно продолжать переписку.`) });
      return { handled: true };
    }
    const outcome = await decision;
    const notes = {
      not_found: "Предложение не найдено. Ничего не изменилось.",
      unpublished: "Кнопка ещё не готова. Нажми ещё раз.",
      executing: "Подтверждение уже принято. Ждём результат.",
      settling: "Это предложение уже обрабатывается.",
      expired: "Прошло 30 минут. Запроси новую карточку.",
      cancelled: choice === "edit" ? "Отменил. Что исправить?" : "Пропущено. Ничего не изменилось.",
      stale: "Не выполнено. Данные изменились или сервис не ответил. Запроси новую карточку.",
      uncertain: "Нет подтверждения от сервиса. Проверь результат перед повтором.",
    };
    let text = notes[outcome.status] ?? "Предложение уже закрыто.";
    if (outcome.status === "done") {
      const link = outcome.result.url;
      text = outcome.result.parts ? `Выполнено. Частей архива отправлено: ${outcome.result.parts}.`
        : /^[0-9a-f]{32}$/.test(outcome.result.reference) || link ? "Выполнено." : `Выполнено · ${outcome.result.reference}`;
      if (typeof link === "string" && /^https:\/\/[^ \r\n]+$/.test(link)) text += `\n${link}`;
      if (outcome.result.reference === "wazzup-inbox") {
        text = "Выполнено. Wazzup подтвердил адрес для новых сообщений. Пропущенные тексты автоматически не загрузятся.";
      }
      if (scheduleChanged) text = `Выполнено. ${scheduleStatus(await reads.schedule())}`;
    }
    if (["expired", "cancelled", "stale", "uncertain", "done"].includes(outcome.status)) {
      try { await ctx.respond.clearButtons(); } catch {}
    }
    await ctx.respond.reply({ text: escape(text) });
    return { handled: true };
  }

  async function accounts() {
    if (!pair) return;
    try { await pair(); }
    catch { await send("Не удалось открыть управление аккаунтами. Проверь доступность мини-приложения и попробуй снова."); }
  }

  return { read, propose, callback, checkReceiver, deliver, accounts };
}
