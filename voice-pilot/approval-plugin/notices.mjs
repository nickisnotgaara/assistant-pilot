import { categories, clean, DAY, dateOf, msk } from "./questions.mjs";

const weekdays = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", weekday: "long" });
const date = value => value.slice(5, 10).split("-").reverse().join(".");
const shortDate = value => {
  if (value.length === 10) return date(value);
  const local = msk.format(Date.parse(value));
  return `${date(local)} ${local.slice(11)}`;
};
const rub = value => `${(value / 100).toLocaleString("ru-RU")} ₽`;
const labels = { morning: "Утро", evening: "Вечер", week: "Итоги недели" };
export const reviewButtons = [
  [{ text: "Разобрать вопросы", callback_data: "pflip:list:mine:0" }, { text: "Кого поторопить", callback_data: "pflip:list:waiting:0" }],
  [{ text: "Все открытые", callback_data: "pflip:list:all:0" }, { text: "Источники", callback_data: "pflip:report:sources" }],
];
export const questionButton = (q, text = "Открыть вопрос") => ({ text, callback_data: `pflip:q:view:${q.id}:${q.version}` });
export function questionLine(q, names = {}) {
  const prefix = [names[q.objectId], q.person].filter(Boolean).join(" · ");
  const due = q.due ? ` · ${q.late ? "просрочено " : "до "}${shortDate(q.due)}` : "";
  return `${prefix ? `${clean(prefix, 90)}: ` : ""}${q.title}${due}` +
    (q.check ? " · проверить исполнение" : "") + (q.deferred ? ` · отложено до ${shortDate(q.until)}` : "");
}

export function coverageLine(coverage, extra) {
  const gaps = [];
  if (extra?.sources.wazzup && !extra.sources.wazzup.webhookReady) gaps.push("приём Wazzup не подтверждён");
  if (coverage?.lastInbound && extra?.sources.activity?.items.some(e => !e.matchedInJournal)) {
    gaps.push("часть входящих amoCRM не удалось сопоставить с журналом");
  }
  if (coverage) {
    if (!coverage.lastInbound) gaps.push("в журнале пока нет входящих");
    if (coverage.journal?.failed || coverage.journal?.backlog || coverage.journal?.skipped) gaps.push("журнал неполный");
    if (coverage.pending) gaps.push(`ждут разбора: ${coverage.pending}`);
    if (coverage.incomplete) gaps.push(`не полностью прочитано: ${coverage.incomplete}`);
    if (coverage.mail?.partial.length) gaps.push(`не все письма: ${coverage.mail.partial.join(", ")}`);
  }
  if (extra?.unavailable.length) gaps.push(`нет данных: ${extra.unavailable.join(", ")}`);
  const partial = extra?.partial.filter(source => source !== "activity");
  if (partial?.length) gaps.push(`неполная выборка: ${partial.join(", ")}`);
  return gaps.length ? `Пробелы: ${gaps.join("; ")}.` : "";
}

export function formatDigest(now, digest, extra) {
  const { questions, soon, period, payments, paidKopecks, overruns } = digest;
  const { counts, items, objects, news, changes, coverage } = questions;
  const today = dateOf(now);
  const heading = `Недвижимость · ${period === "week" ? `${date(dateOf(now - 6 * DAY))}–` : ""}${date(today)}, ${weekdays.format(now)} · ${labels[period]} · МСК`;
  const blocks = [heading];
  const gaps = coverageLine(coverage, extra);
  const section = (title, lines) => {
    if (lines.length) blocks.push(`${title}\n${lines.map(line => `• ${line}`).join("\n")}`);
  };
  const mine = items.filter(q => q.mine && !q.deferred);
  const waiting = items.filter(q => !q.mine && !q.deferred);
  const decisions = () => {
    blocks.push(`Вопросов к тебе: ${counts.mine || (gaps ? "в реестре нет" : "нет")}` +
      mine.slice(0, 4).map(q => `\n• ${categories[q.kind]} · ${questionLine(q, objects)}`).join(""));
    section(`Ждём от других: ${counts.waiting}`, waiting.slice(0, 3).map(q => questionLine(q, objects)));
  };
  if (period === "morning") decisions();
  const activity = extra?.sources.activity?.items ?? [];
  const missing = activity.filter(e => !e.matchedInJournal);
  if (missing.length) section("amoCRM · есть входящие без текста", missing.slice(0, 3)
    .map(m => `${shortDate(m.date)} · ${m.chatType} · ${clean(m.contact, 55) || "Контакт не указан"}`));
  const grouped = new Map();
  for (const entry of news) {
    const name = objects[entry.objectId] || entry.person || entry.channel;
    const updates = grouped.get(name) ?? new Set();
    if (updates.size < 2) updates.add(`${objects[entry.objectId] && entry.person ? `${entry.person}: ` : ""}${entry.summary}`);
    grouped.set(name, updates);
  }
  section(period === "morning" ? "С вечера" : "По объектам и переписке", [...grouped].slice(0, 5)
    .map(([name, updates]) => `${clean(name, 50)} — ${clean([...updates].join("; "), 240)}`));
  section("Переносы", changes.slice(-3).map(c => `${c.person}: ${c.title} · ${shortDate(c.from)} → ${shortDate(c.to)}`));
  if (period !== "morning") decisions();
  const sources = extra?.sources;
  const calendar = sources?.calendar?.items ?? [];
  section(period === "morning" ? "Сегодня" : "Завтра", calendar.filter(e => e.status !== "cancelled").slice(0, 4)
    .map(e => `${e.start?.dateTime ? msk.format(Date.parse(e.start.dateTime)).slice(11) : "весь день"} · ${clean(e.summary, 95) || "Встреча"}`));
  const due = soon.filter(e => e.kind === "reminder").map(e => `${shortDate(e.due)} · ${clean(e.title, 100)}`);
  for (const task of sources?.singularity?.items ?? []) due.push(`${shortDate(task.deadline || task.start)} · ${clean(task.title, 100)}`);
  section("Ближайшие задачи", due.slice(0, 4));
  const finance = [];
  for (const item of overruns ?? []) finance.push(`${objects[item.objectId]} · оплачено и согласовано сверх сметы: ${rub(item.overKopecks)}`);
  if (paidKopecks) finance.push(`Оплачено за ${period === "week" ? "неделю" : "сегодня"}: ${rub(paidKopecks)}`);
  for (const e of payments.slice(0, 3)) finance.push(`${objects[e.objectId]} · ${rub(e.amountKopecks)} · ${e.payBy < today ? "срок прошёл" : "до"} ${shortDate(e.payBy)}`);
  section("Деньги", finance);
  if (!digest.schedule?.mail) {
    const mail = ["gmail", "mailru"].flatMap(key => (sources?.[key]?.items ?? []).slice(0, 2)
      .map(m => `${key === "gmail" ? "Gmail" : "Mail.ru"} · ${clean(m.subject || m.sender || "Без темы", 82)}`));
    section("Входящие за сутки", mail);
  }
  const footer = [
    `Новых: ${counts.created} · Закрыто: ${counts.closed}`,
    `Открытых вопросов: ${counts.open} · Старше 3 дней: ${counts.older} · Просрочено: ${counts.late}` +
      (counts.deferred ? ` · Отложено: ${counts.deferred}` : ""),
    gaps,
  ].filter(Boolean).join("\n");
  const body = blocks.join("\n\n");
  const max = 3800 - footer.length;
  return `${body.length <= max ? body : `${body.slice(0, max)}…`}\n\n${footer}`;
}

export async function sendNotices({ reads, recipients, now, supplement, attention }) {
  const schedule = reads.schedule();
  const [date, time] = msk.format(now).split(" ");
  const [hour, minute] = time.split(":").map(Number);
  const minutes = hour * 60 + minute;
  const evening = schedule?.eveningHour != null && minutes >= schedule.eveningHour * 60 + schedule.eveningMinute;
  const period = evening || schedule?.hour >= 12 ? "evening" : "morning";
  const digest = await reads.digest({ period });
  // One notice is built once and delivered to every owner; an unreachable chat must not block the others.
  async function deliver(key, build) {
    let message;
    let failure;
    for (const recipient of recipients) {
      try { await recipient.deliver(key, async () => recipient.send(...(message ??= await build()))); }
      catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  let sent = 0;
  for (const reminder of digest.overdue.filter(({ kind }) => kind === "reminder")) {
    const heading = reminder.objectId ? `Напоминание · ${reminder.objectId}` : "Напоминание";
    await deliver(`reminder:${reminder.id}`, () => [`${heading}\n• ${reminder.title} · ${reminder.due}`]);
    if (++sent >= 8) break;
  }
  for (const q of attention?.(schedule?.enabled && schedule.alerts) ?? []) {
    const wake = q.until;
    await deliver(`attention:${q.id}:${q.due ?? ""}:${q.until ?? ""}`, () => [
      `${wake ? "Вернуться к вопросу" : "Срочно"} · ${questionLine(q, digest.questions.objects)}`, [[questionButton(q)]]]);
    if (++sent >= 4) break;
  }
  if (!schedule?.enabled) return;
  if (minutes >= schedule.hour * 60 + schedule.minute && (period === "evening" || hour < 12)) {
    await deliver(`digest:${date}:${period}`, async () => {
      const extra = await supplement?.(period);
      return [formatDigest(now, await reads.digest({ period }), extra), reviewButtons];
    });
  }
  if (schedule.weekly && hour >= 19 && new Date(`${date}T00:00:00Z`).getUTCDay() === 0) {
    await deliver(`digest:${date}:week`, async () => [formatDigest(now, await reads.digest({ period: "week" }),
      await supplement?.("week")), reviewButtons]);
  }
}
