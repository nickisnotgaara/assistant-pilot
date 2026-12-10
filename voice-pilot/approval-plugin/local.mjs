import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const TIME_ZONE = "Europe/Moscow";
const DAY_MS = 86_400_000;
const INBOX_TAIL_BYTES = 1024 * 1024;
const INBOX_LIMIT = 20;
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

const normalize = {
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
  "expense.record"({ objectId, amountKopecks, category, state, date, comment, source }) {
    if (!Number.isSafeInteger(amountKopecks) || amountKopecks <= 0) throw new TypeError("Invalid amountKopecks");
    if (state !== "paid" && state !== "committed") throw new TypeError("Invalid expense state");
    if (!isDay(date) || typeof comment !== "string") throw new TypeError("Invalid expense date or comment");
    return {
      objectId: requireText(objectId, "objectId"), amountKopecks, category: requireText(category, "category"),
      state, date, comment, source: source == null ? null : requireText(source, "source"),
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
    return { objectId: requireText(objectId, "objectId"), title: requireText(title, "title"), due };
  },
  "digest.schedule"({ hour, minute }) {
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 ||
        !Number.isInteger(minute) || minute < 0 || minute > 59) throw new TypeError("Invalid digest time");
    return { hour, minute };
  },
  "digest.pause"() {
    return {};
  },
};

export function localPilot({ db, workspaceDir, now = Date.now }) {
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
  const catalog = () => readCatalog(workspaceDir);
  const available = (kind) => {
    if (kind.startsWith("digest.")) return true;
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

  function schedule() {
    const last = latestSchedule.get();
    if (!last?.time) return undefined;
    return { ...JSON.parse(last.time), enabled: last.kind === "digest.schedule", timeZone: TIME_ZONE };
  }

  return {
    actions,
    reads: {
      objects: () => catalog().map(({ card }) => card),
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
          agreements: records("agreement.record", objectId),
          tasks: records("reminder.create", objectId),
          expenses,
          budget: budgetStats(entry.forecast, expenses),
          inbox: entry.channels.size
            ? readInbox(workspaceDir, now()).filter((m) => entry.channels.has(chatKey(m.chatType, m.chatId))).slice(0, INBOX_LIMIT)
            : [],
        };
      },
      inbox: () => readInbox(workspaceDir, now()).slice(0, INBOX_LIMIT),
      schedule,
      digest() {
        const at = now();
        const tomorrow = moscowDay.format(at + DAY_MS);
        const endOfDay = (day) => Date.parse(`${day}T23:59:59.999+03:00`);
        const deadlines = [
          ...records("agreement.record").filter((record) => record.due).map((record) => ({ kind: "agreement", ...record })),
          ...records("reminder.create").map((record) => ({ kind: "reminder", ...record })),
        ].map((record) => [isDay(record.due) ? endOfDay(record.due) : instant(record.due), record])
          .sort(([a], [b]) => a - b);
        return {
          schedule: schedule(),
          overdue: deadlines.filter(([due]) => due < at).map(([, record]) => record),
          soon: deadlines.filter(([due]) => due >= at && due <= endOfDay(tomorrow)).map(([, record]) => record),
          unanswered: unanswered(readInbox(workspaceDir, at), at),
        };
      },
    },
  };
}
