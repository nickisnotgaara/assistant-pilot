import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { questionStore, dateOf, DAY } from "./questions.mjs";
import { validateSchedule } from "./intents.mjs";

const TIME_ZONE = "Europe/Moscow";
const DAY_MS = 86_400_000;
const INBOX_TAIL_BYTES = 1024 * 1024;
const INBOX_LIMIT = 20;
const groups = { telegram: "telegroup", whatsapp: "whatsgroup", max: "maxgroup" };
export const inChannel = (type, selected) => type === selected || type === groups[selected];
const channels = new Map([
  ["тг", "telegram"], ["тшг", "telegram"], ["телеграм", "telegram"], ["tg", "telegram"], ["tgapi", "telegram"],
  ["wa", "whatsapp"], ["wapi", "whatsapp"], ["ватсап", "whatsapp"], ["макс", "max"],
]);
const UNANSWERED_MS = 4 * 60 * 60 * 1000;
const moscowDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

const nonempty = (value) => typeof value === "string" && value.trim() !== "";
const optionalText = (value) => nonempty(value) ? value : null;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;

function isDay(value) {
  if (typeof value !== "string" || !dayPattern.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

function instant(value, assumeUTC = false) {
  const match = typeof value === "string" && value.match(instantPattern);
  if (!match || !isDay(value.slice(0, 10)) || (!match[1] && !assumeUTC)) return NaN;
  return Date.parse(value.replace(" ", "T") + (match[1] ? "" : "Z"));
}

function readCatalog(workspaceDir) {
  let raw;
  let root = false;
  for (const path of ["objects.json", "ledger/objects.json"]) {
    try {
      raw = readFileSync(join(workspaceDir, path), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    root = path === "objects.json";
    break;
  }
  if (raw === undefined) return [];
  const data = JSON.parse(raw);
  if (!Array.isArray(data?.objects)) throw new TypeError("Invalid object catalog");
  const ids = new Set();
  return data.objects.map((row) => {
    if (!isObject(row)) throw new TypeError("Invalid object in catalog");
    const demo = root && row.id === undefined && row.address === "Ленина, 12";
    const id = demo ? "lenina-12" : row.id;
    if (!nonempty(id) || ids.has(id)) throw new TypeError("Missing or duplicate object ID");
    ids.add(id);
    const due = isDay(row.due) || Number.isFinite(instant(row.due)) ? row.due : null;
    return {
      card: {
        id, name: optionalText(row.name) ?? optionalText(row.address) ?? id,
        address: optionalText(row.address), aliases: stringList(row.aliases),
        stage: optionalText(row.stage), latestUpdate: optionalText(row.latest_update),
        nextStep: optionalText(row.next_step), due,
        demo: demo || row.demo === true,
      },
      channels: new Set(stringList(row.channels).flatMap((value) => {
        const colon = value.indexOf(":");
        return colon > 0 && colon < value.length - 1
          ? [chatKey(value.slice(0, colon), value.slice(colon + 1))] : [];
      })),
      forecast: isObject(row.budget) ? row.budget : {},
      history: row.history && {
        historical: true, untrusted: true, updated: row.updated, parties: row.parties, notes: row.notes,
        context: row.context?.slice(-12), ...row.history, plannedProfitKopecks: rublesToKopecks(row.budget?.planned_profit),
        containsTestRecords: row.history.expenses?.some((e) => /(?:^|\s)(?:тест|test)(?:\s|$)/iu.test(e.comment)),
      },
    };
  });
}

function stringList(value) {
  return Array.isArray(value) ? value.filter(nonempty) : [];
}

function chatKey(type, id) {
  const chatType = type === "tgapi" ? "telegram" : type === "wapi" ? "whatsapp" : type;
  const chatId = chatType === "whatsapp" && /^\+\d+$/.test(id) ? id.slice(1) : id;
  return `${chatType}:${chatId}`;
}

export function inboxQuery({ chatType, chatId, channelId, days = 7, start, end, direction = "incoming", limit = 10,
  archive = false, ...unknown } = {}, at = Date.now()) {
  if (Object.keys(unknown).length) throw Error("Используй фильтры chatType, chatId, channelId, days, start, end, direction, limit, archive");
  if (chatType !== undefined) {
    const key = requireText(chatType, "chatType").trim().toLowerCase();
    chatType = channels.get(key) ?? key;
    if (!Object.hasOwn(groups, chatType) && !Object.values(groups).includes(chatType)) {
      throw Error("Уточни канал: Telegram, WhatsApp или MAX");
    }
  }
  if (chatId !== undefined) requireText(chatId, "chatId");
  if (channelId !== undefined) requireText(channelId, "channelId");
  if (!["incoming", "outgoing", "both"].includes(direction) || typeof archive !== "boolean" ||
      !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(days) || days < 1 || days > 366) {
    throw Error("Укажи направление incoming, outgoing или both и период от 1 до 366 дней");
  }
  const to = end === undefined ? at : Math.min(at, instant(end));
  const from = start === undefined ? to - days * DAY_MS : instant(start);
  if (!(from < to && to - from <= 366 * DAY_MS)) throw Error("Уточни границы периода с часовым поясом");
  return { chatType, chatId, channelId, from, to, direction, limit: Math.min(limit, INBOX_LIMIT), archive };
}

function tailLines(path) {
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - INBOX_TAIL_BYTES);
    const tail = Buffer.alloc(size - start);
    const count = readSync(fd, tail, 0, tail.length, start);
    const lines = tail.subarray(0, count).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.reverse();
  } finally {
    closeSync(fd);
  }
}

function readInbox(workspaceDir, at) {
  const messages = [];
  for (const line of tailLines(join(workspaceDir, "ledger", "inbox.jsonl"))) {
    if (!line.trim()) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(raw)) continue;
    const when = instant(raw.date || raw.ts || raw.received_at, true);
    const chatType = optionalText(raw.chat_type) ?? optionalText(raw.channel);
    const fromId = raw.chat_id ?? raw.chat;
    const chatId = Number.isSafeInteger(fromId) ? String(fromId) : optionalText(fromId);
    const text = optionalText(raw.text);
    const hasAttachment = nonempty(raw.content_uri);
    if (!chatType || !/^[a-z][a-z0-9_-]{0,31}$/i.test(chatType) || !chatId || chatId.length > 128 ||
        !Number.isFinite(when) || when > at || (!text && !hasAttachment)) continue;
    if (raw.is_out !== undefined && typeof raw.is_out !== "boolean") continue;
    messages.push({
      id: optionalText(raw.id)?.slice(0, 128) ?? null,
      channelId: optionalText(raw.channel_id)?.slice(0, 128) ?? null, chatType, chatId,
      chat: optionalText(raw.chat)?.slice(0, 160) ?? chatId,
      sender: optionalText(raw.sender)?.slice(0, 160) ?? null,
      date: new Date(when).toISOString(), isOut: raw.is_out ?? null,
      text: text?.slice(0, 800) ?? "",
      source: optionalText(raw.source)?.slice(0, 256) ?? null,
      hasAttachment, untrusted: true,
    });
  }
  return messages.sort((a, b) => b.date.localeCompare(a.date));
}

function unanswered(messages, at) {
  const seen = new Set();
  const waiting = [];
  for (const message of messages) {
    const key = JSON.stringify([message.channelId, chatKey(message.chatType, message.chatId)]);
    if (seen.has(key)) continue;
    seen.add(key);
    const age = at - Date.parse(message.date);
    if (message.isOut === false && age >= UNANSWERED_MS) {
      waiting.push({ ...message, minutesWaiting: Math.floor(age / 60_000) });
      if (waiting.length === INBOX_LIMIT) break;
    }
  }
  return waiting;
}

export function archivedDigest(workspaceDir, at = Date.now()) {
  if (!workspaceDir) return null;
  const today = moscowDay.format(at);
  const overdue = tailLines(join(workspaceDir, "ledger", "agreements.jsonl")).flatMap((line) => {
    let row;
    try { row = JSON.parse(line); } catch { return []; }
    if (!isObject(row) || !["open", "overdue"].includes(row.status) || !isDay(row.due) || row.due >= today ||
        !nonempty(row.what)) return [];
    return [{
      id: optionalText(row.id)?.slice(0, 128),
      object: optionalText(row.object)?.slice(0, 160),
      title: row.what.slice(0, 320),
      due: row.due,
      untrusted: true,
    }];
  }).sort((a, b) => a.due.localeCompare(b.due)).slice(0, INBOX_LIMIT);
  return { historical: true, overdue };
}

const nonnegativeKopecks = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

function rublesToKopecks(value) {
  return typeof value === "number" && /^\d+(?:\.\d{1,2})?$/.test(String(value))
    ? nonnegativeKopecks(Math.round(value * 100)) : null;
}

function budgetStats(forecast, expenses) {
  const totals = { paid: 0, committed: 0 };
  for (const { state, amountKopecks } of expenses) {
    totals[state] += amountKopecks;
    if (!Number.isSafeInteger(totals[state])) throw new RangeError("Expense total exceeds safe range");
  }
  const rubles = forecast.currency === undefined || forecast.currency === "RUB" ? forecast : {};
  const estimateKopecks = nonnegativeKopecks(rubles.estimateKopecks) ?? rublesToKopecks(rubles.estimate);
  const saleKopecks = nonnegativeKopecks(rubles.saleKopecks);
  const purchaseKopecks = nonnegativeKopecks(rubles.purchaseKopecks);
  const otherForecastKopecks = nonnegativeKopecks(rubles.otherForecastKopecks);
  const margin = [saleKopecks, purchaseKopecks, otherForecastKopecks].includes(null)
    ? null : saleKopecks - purchaseKopecks - otherForecastKopecks;
  const spentAndCommitted = totals.paid + totals.committed;
  if (!Number.isSafeInteger(spentAndCommitted)) throw new RangeError("Expense total exceeds safe range");
  const planned = margin === null || estimateKopecks === null ? null : margin - estimateKopecks;
  const forecastProfit = planned === null ? null : margin - Math.max(estimateKopecks, spentAndCommitted);
  return {
    currency: "RUB", estimateKopecks, saleKopecks, purchaseKopecks, otherForecastKopecks,
    plannedMarginKopecks: Number.isSafeInteger(planned) ? planned : null,
    expectedProfitKopecks: Number.isSafeInteger(forecastProfit) ? forecastProfit : null,
    remainingBudgetKopecks: estimateKopecks === null ? null : estimateKopecks - spentAndCommitted,
    paidKopecks: totals.paid, committedKopecks: totals.committed,
  };
}

function requireText(value, field) {
  if (!nonempty(value)) throw new TypeError(`Invalid ${field}`);
  return value;
}

function requireCurrent(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: "STALE" });
}

function scenario({ purchase, sale, renovation, other, dailyCost, days, targetProfit, delayDays = 0, discount = 0 }) {
  for (const [key, value] of Object.entries({ purchase, sale, renovation, other, dailyCost, days, targetProfit, delayDays, discount })) {
    if (!Number.isSafeInteger(value) || value < 0 || value > (key.endsWith("ays") ? 36500 : 1e11))
      throw Error(`Уточни ${key}: целое неотрицательное число, суммы в рублях`);
  }
  const holding = (days + delayDays) * dailyCost;
  const total = purchase + renovation + other + holding;
  const profit = sale - discount - total;
  const maxPurchase = purchase + profit - targetProfit;
  return {
    currency: "RUB", total, holding, profit, breakEvenSale: total, maxPurchase,
    requiredNegotiation: Math.max(0, purchase - maxPurchase), costOfDelay: delayDays * dailyCost,
    roiPercent: total ? Math.round(profit / total * 10000) / 100 : null,
  };
}

const normalize = {
  "object.create": ({ title, address, stage }) => ({ title, address, stage }),
  "object.link": ({ objectId, service, recordId }) => ({ objectId, service, recordId }),
  "budget.plan": ({ objectId, purchaseKopecks, saleKopecks, estimateKopecks, otherForecastKopecks }) =>
    ({ objectId, purchaseKopecks, saleKopecks, estimateKopecks, otherForecastKopecks }),
  "agreement.record"({ objectId, who, what, due, source }) {
    if (due != null && !isDay(due) && !Number.isFinite(instant(due))) throw new TypeError("Invalid due");
    return {
      objectId: requireText(objectId, "objectId"), who: requireText(who, "who"),
      what: requireText(what, "what"), due: due ?? null, source: requireText(source, "source"),
    };
  },
  "agreement.resolve"({ objectId, agreementId, what }) {
    return {
      objectId: requireText(objectId, "objectId"), agreementId: requireText(agreementId, "agreementId"),
      what: requireText(what, "what"),
    };
  },
  "expense.record"({ objectId, amountKopecks, category, state, date, comment, source, payBy }) {
    if (!Number.isSafeInteger(amountKopecks) || amountKopecks <= 0) throw new TypeError("Invalid amountKopecks");
    if (state !== "paid" && state !== "committed") throw new TypeError("Invalid expense state");
    if (!isDay(date) || typeof comment !== "string") throw new TypeError("Invalid expense date or comment");
    return {
      objectId: requireText(objectId, "objectId"), amountKopecks, category: requireText(category, "category"),
      state, date, comment, source: source == null ? null : requireText(source, "source"), ...(payBy && { payBy }),
    };
  },
  "expense.settle"({ objectId, expenseId, amountKopecks, date, source }) {
    if (!Number.isSafeInteger(amountKopecks) || amountKopecks <= 0 || !isDay(date)) throw new TypeError("Invalid settlement");
    return {
      objectId: requireText(objectId, "objectId"), expenseId: requireText(expenseId, "expenseId"),
      amountKopecks, date, source: requireText(source, "source"),
    };
  },
  "reminder.create"({ objectId, title, due }) {
    if (!Number.isFinite(instant(due))) throw new TypeError("Reminder needs a due time with an offset");
    return { ...(objectId !== undefined && { objectId: requireText(objectId, "objectId") }), title: requireText(title, "title"), due };
  },
  "digest.schedule": validateSchedule,
  "question.update": ({ questionId, version, operation, reason, until, objectId }) =>
    ({ questionId, version, operation, reason, until, objectId }),
  "digest.pause"() {
    return {};
  },
};

export function localPilot({ db, workspaceDir, archiveDir, now = Date.now }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_local_events (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      object_id TEXT,
      resolves TEXT UNIQUE,
      data TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pilot_local_events_kind ON pilot_local_events(kind, object_id);
  `);
  const byId = db.prepare("SELECT kind, object_id, data FROM pilot_local_events WHERE id = ?");
  const resolved = db.prepare("SELECT 1 FROM pilot_local_events WHERE resolves = ?");
  const insert = db.prepare("INSERT INTO pilot_local_events (id, kind, object_id, resolves, data) VALUES (?, ?, ?, ?, ?)");
  const select = db.prepare(`
    SELECT e.id, e.data FROM pilot_local_events e
    WHERE e.kind = ? AND (? IS NULL OR e.object_id = ?)
    AND NOT EXISTS (SELECT 1 FROM pilot_local_events r WHERE r.resolves = e.id)
    ORDER BY e.seq
  `);
  const latestSchedule = db.prepare(`
    SELECT kind, (SELECT data FROM pilot_local_events WHERE kind = 'digest.schedule'
                  ORDER BY seq DESC LIMIT 1) AS time
    FROM pilot_local_events WHERE kind IN ('digest.schedule', 'digest.pause') ORDER BY seq DESC LIMIT 1
  `);
  const records = (kind, objectId = null) => select.all(kind, objectId, objectId)
    .map(({ id, data }) => ({ id, ...JSON.parse(data) }));
  const catalog = () => [
    ...readCatalog(workspaceDir),
    ...records("object.create").map(({ id, title, address, stage }) => ({
      card: { id, name: title, address, stage, demo: false, aliases: [] }, channels: new Set(), forecast: {},
    })),
  ];
  const questions = questionStore(db, now, catalog);
  const available = (kind) => {
    if (kind.startsWith("digest.") || kind === "question.update" || kind === "object.create" || kind === "reminder.create") return true;
    try {
      return catalog().length > 0;
    } catch {
      return false;
    }
  };
  const actions = Object.fromEntries(Object.entries(normalize).map(([kind, validate]) => [kind, {
    available: () => available(kind),
    execute(input, id) {
      requireText(id, "approval ID");
      if (!isObject(input)) throw new TypeError("Invalid action data");
      const data = validate(input);
      const payload = JSON.stringify(data);
      db.exec("BEGIN IMMEDIATE");
      try {
        const prior = byId.get(id);
        if (prior) {
          if (prior.kind !== kind || prior.data !== payload) throw new Error("Approval ID was already used");
        } else {
          if (data.objectId) requireCurrent(catalog().some(({ card }) => card.id === data.objectId), "Unknown object");
          if (kind === "object.create") requireCurrent(!catalog().some(({ card }) =>
            card.address?.toLowerCase() === data.address.toLowerCase()), "Объект с таким адресом уже есть");
          if (data.agreementId) {
            const target = byId.get(data.agreementId);
            requireCurrent(target?.kind === "agreement.record" && target.object_id === data.objectId &&
              JSON.parse(target.data).what === data.what && !resolved.get(data.agreementId),
            "Agreement does not match an open record for this object");
          }
          if (data.expenseId) {
            const target = byId.get(data.expenseId);
            const original = target?.kind === "expense.record" && JSON.parse(target.data);
            requireCurrent(original?.state === "committed" && target.object_id === data.objectId &&
              original.amountKopecks === data.amountKopecks && !resolved.get(data.expenseId),
            "Expense does not match a pending commitment for this object");
          }
          if (kind === "question.update") questions.update(data);
          if (kind === "agreement.record" || kind === "agreement.resolve") questions.agreement(id, data);
          insert.run(id, kind, data.objectId ?? null, data.agreementId ?? data.expenseId ?? null, payload);
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      return { reference: id };
    },
  }]));
  actions["question.update"].prepare = (data) => {
    const q = questions.current(data);
    return { label: `${q.person} · ${q.title}${q.due ? ` · ${q.due}` : ""}`.slice(0, 160) };
  };

  function schedule() {
    const last = latestSchedule.get();
    if (!last?.time) return undefined;
    return { ...JSON.parse(last.time), enabled: last.kind === "digest.schedule", timeZone: TIME_ZONE };
  }

  function sent(from = 0, to = now()) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pilot_approvals'").get()) return [];
    return db.prepare(`SELECT kind,payload,result,started FROM pilot_approvals
      WHERE kind IN ('wazzup.send','messenger.send') AND status='done' AND started BETWEEN ? AND ? ORDER BY started DESC`)
      .all(from, to).map(({ kind, payload, result, started }) => {
        const { channelId, chatId, chatType, text, snapshot } = JSON.parse(payload);
        const provider = kind === "messenger.send" ? "direct" : "wazzup";
        const id = JSON.parse(result).reference;
        return { id, channelId, chatId, chatType, text, isOut: true, date: new Date(started).toISOString(),
          chat: snapshot ?? chatId, sender: "Ты", source: `${provider}:${chatType}:${chatId}#${id}`, untrusted: true };
      });
  }
  function messages(at, from = 0) {
    const rows = readInbox(workspaceDir, at);
    const key = m => `${m.channelId}:${m.chatType}:${m.chatId}:${m.id}`;
    const seen = new Set(rows.map(key));
    const outgoing = sent(from, at).filter(m => !seen.has(key(m)));
    return [...rows, ...outgoing].sort((a, b) => b.date.localeCompare(a.date));
  }

  const reads = {
      objects: () => catalog().map(({ card }) => card),
      scenario,
      portfolio() {
        const until = moscowDay.format(now() + 7 * DAY_MS);
        return catalog().map(({ card }) => {
          const { budget, expenses } = reads.object({ objectId: card.id });
          const outstanding = expenses.filter((e) => e.state === "committed");
          return {
            object: card.name, budget, payments: outstanding.filter((e) => e.payBy && e.payBy <= until),
            unscheduledKopecks: outstanding.filter((e) => !e.payBy).reduce((sum, e) => sum + e.amountKopecks, 0),
          };
        });
      },
      object({ objectId }) {
        const entry = catalog().find(({ card }) => card.id === objectId);
        if (!entry) return undefined;
        const expenses = [
          ...records("expense.record", objectId),
          ...records("expense.settle", objectId).map(({ expenseId, id, date, source }) => ({
            ...JSON.parse(byId.get(expenseId).data), id, date, source, state: "paid",
          })),
        ];
        return {
          object: entry.card,
          links: Object.fromEntries(records("object.link", objectId).map((link) => [link.service, link.recordId])),
          ...(entry.history && { history: {
            ...entry.history,
            inbox: archiveDir ? readInbox(archiveDir, now()).filter((m) =>
              entry.channels.has(chatKey(m.chatType, m.chatId)) ||
              entry.history.context?.some(({ source }) => m.source && source === m.source)).slice(0, 10) : [],
          } }),
          agreements: records("agreement.record", objectId),
          questions: questions.read({ objectId }),
          tasks: records("reminder.create", objectId),
          expenses,
          budget: budgetStats(records("budget.plan", objectId).at(-1) ?? entry.forecast, expenses),
          inbox: entry.channels.size
            ? messages(now()).filter((m) => entry.channels.has(chatKey(m.chatType, m.chatId))).slice(0, INBOX_LIMIT)
            : [],
        };
      },
      inbox({ chatId, chatType, channelId, direction = "both", from = 0, to = now(), limit = INBOX_LIMIT, archive } = {}) {
        const dir = archive ? archiveDir : workspaceDir;
        if (!dir) throw Error("Архив не подключён");
        return (archive ? readInbox(dir, to) : messages(to, from)).filter((row) =>
          Date.parse(row.date) >= from && (!chatId || row.chatId === chatId) && (!channelId || row.channelId === channelId) &&
          (!chatType || (chatId ? row.chatType === chatType : inChannel(row.chatType, chatType))) &&
          (direction === "both" || row.isOut === (direction === "outgoing"))).slice(0, limit);
      },
      schedule,
      questions: questions.read,
      digest({ period = "evening" } = {}) {
        if (!["morning", "evening", "week"].includes(period)) throw Error("Укажи morning, evening или week");
        const at = now();
        const tomorrow = moscowDay.format(at + DAY_MS);
        const endOfDay = (day) => Date.parse(`${day}T23:59:59.999+03:00`);
        const deadlines = [
          ...records("agreement.record").filter((record) => record.due).map((record) => ({ kind: "agreement", ...record })),
          ...records("reminder.create").map((record) => ({ kind: "reminder", ...record })),
        ].map((record) => [isDay(record.due) ? endOfDay(record.due) : instant(record.due), record])
          .sort(([a], [b]) => a - b);
        const from = dateOf(at - (period === "week" ? 6 : 0) * DAY);
        const expenses = [...records("expense.record"), ...records("expense.settle").map(e => ({ ...e, state: "paid" }))];
        const payments = expenses.filter(e => e.state === "committed" && e.payBy && e.payBy <= dateOf(at + 7 * DAY))
          .sort((a, b) => a.payBy.localeCompare(b.payBy));
        const overruns = [];
        for (const { card, forecast } of catalog()) {
          const budget = budgetStats(records("budget.plan", card.id).at(-1) ?? forecast, expenses.filter(e => e.objectId === card.id));
          if (budget.remainingBudgetKopecks < 0) overruns.push({ objectId: card.id, overKopecks: -budget.remainingBudgetKopecks });
        }
        return {
          period, questions: questions.report(period), payments, overruns,
          paidKopecks: expenses.filter(e => e.state === "paid" && e.date >= from && e.date <= dateOf(at))
            .reduce((sum, e) => sum + e.amountKopecks, 0),
          schedule: schedule(),
          overdue: deadlines.filter(([due]) => due < at).map(([, record]) => record),
          soon: deadlines.filter(([due]) => due >= at && due <= endOfDay(tomorrow)).map(([, record]) => record),
          unanswered: unanswered(messages(at), at),
        };
      },
  };
  return {
    actions, reads, questions, sent,
    objectFor(chatType, chatId) {
      const matches = catalog().filter(({ card, channels }) => !card.demo && channels.has(chatKey(chatType, chatId)));
      return matches.length === 1 ? matches[0].card.id : null;
    },
    knownContact({ channelId, chatType, chatId }) {
      for (const dir of [workspaceDir, archiveDir].filter(Boolean)) {
        const match = readInbox(dir, now()).find((m) => m.channelId === channelId && m.chatType === chatType &&
          m.chatId === chatId && m.isOut === false && m.source?.startsWith("wazzup:"));
        if (match) return match;
      }
    },
  };
}
