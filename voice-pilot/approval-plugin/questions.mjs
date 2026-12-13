import { createHash } from "node:crypto";
import { dueDate } from "./intents.mjs";

export const DAY = 86_400_000;
export const msk = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" });
export const dateOf = (at) => msk.format(at).slice(0, 10);
export const deadline = (due) => due ? Date.parse(due.length === 10 ? `${due}T23:59:59.999+03:00` : due) : Infinity;
export const keyOf = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
export const categories = {
  decision: "Решить", promise: "Ты обещал", waiting: "Ждём", risk: "Риск", clarify: "Уточнить",
};
export const clean = (s, max = 160) => typeof s === "string"
  ? s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max) : "";
const documents = { estimate: /смет|estimate/iu, contract: /договор|contract/iu, invoice: /сч[её]т|invoice/iu, act: /акт|certificate/iu };
const stale = () => { throw Object.assign(Error("Вопрос изменился. Открой его заново."), { code: "STALE" }); };
const own = (q) => q.kind !== "waiting" || q.check;
export const startOf = (at, period) => Date.parse(`${dateOf(at)}T00:00:00+03:00`) -
  (period === "week" ? 6 * DAY : period === "morning" ? 6 * 3600000 : 0);
const dueTime = (value) => {
  try { return dueDate(value); } catch { return null; }
};

// This is a derived index of observations. It cannot settle expenses, edit agreements or send messages.
export function questionStore(db, now, catalog) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_questions (
      id TEXT PRIMARY KEY, closed INTEGER NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pilot_messages (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
      retry INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, summary TEXT, incomplete INTEGER DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pilot_queue ON pilot_messages(at) WHERE retry IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pilot_thread ON pilot_messages(json_extract(data,'$.thread'), at);
    CREATE TABLE IF NOT EXISTS pilot_question_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const state = (key) => JSON.parse(db.prepare("SELECT value FROM pilot_question_state WHERE key=?").get(key)?.value ?? "null");
  const save = (key, value) => db.prepare("INSERT OR REPLACE INTO pilot_question_state VALUES (?,?)").run(key, JSON.stringify(value));
  const get = (id) => JSON.parse(db.prepare("SELECT data FROM pilot_questions WHERE id=?").get(id)?.data ?? "null");
  const list = (closed = false) => db.prepare("SELECT data FROM pilot_questions WHERE closed=?").all(+closed).map(r => JSON.parse(r.data));
  function store(q, event) {
    q.version++;
    q.history.push(event);
    db.prepare("INSERT OR REPLACE INTO pilot_questions VALUES (?,?,?)").run(q.id, +!!q.closedAt, JSON.stringify(q));
  }
  function current({ questionId, version, operation, until, objectId }) {
    const q = get(questionId);
    if (!q || q.version !== version || Boolean(q.closedAt) !== (operation === "reopen") ||
        (q.agreementId && operation !== "snooze") || (operation === "snooze" && !(Date.parse(until) > now())) ||
        (operation === "assign" && !catalog().some(({ card }) => !card.demo && card.id === objectId))) stale();
    return q;
  }
  function update(data) {
    const q = current(data);
    const at = now();
    const { operation, until, reason, objectId } = data;
    if (operation === "resolve") q.closedAt = at;
    else if (operation === "reopen") { q.closedAt = null; q.check = false; }
    else if (operation === "assign") {
      if (q.objectId) stale();
      q.objectId = objectId;
      if (q.thread) save(`object:${q.thread}`, objectId);
    }
    else if (operation !== "snooze") stale();
    q.until = until ?? null;
    store(q, { at, operation, reason, until, objectId, source: "owner" });
  }
  function promise(id, { direction, person, title, due, amount, currency }) {
    const at = now();
    const kind = direction === "mine" ? "promise" : "waiting";
    store({
      id: keyOf("promise", id), kind, person, title, due, amount, currency,
      createdAt: at, version: 0, history: [],
    }, { at, operation: "record", source: "owner", quote: title, due });
  }

  function agreement(id, data) {
    const at = now();
    if (data.agreementId) {
      const q = list().find(row => row.agreementId === data.agreementId);
      if (q) {
        q.closedAt = at;
        store(q, { at, operation: "resolve", source: "owner" });
      }
      return;
    }
    const matches = list().filter(q => !q.agreementId && q.objectId === data.objectId &&
      q.history.some(e => e.source === data.source && e.source?.startsWith("direct:")));
    const q = matches.length === 1 ? matches[0] : {
      id: keyOf("agreement", id), kind: "waiting", objectId: data.objectId, createdAt: at, version: 0, history: [],
    };
    Object.assign(q, { agreementId: id, person: data.who, title: data.what, due: data.due });
    store(q, { at, operation: "record", source: data.source, quote: data.what, due: data.due });
  }

  function candidates(m) {
    return list().filter(q => q.createdAt <= m.at && q.objectId === m.objectId &&
      (q.thread === m.thread || (m.objectId && m.personKey && q.personKey === m.personKey)))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 25);
  }

  function apply(m, analysis, allowed, open) {
    const reported = new Set();
    for (const [i, item] of analysis.items.entries()) {
      const { kind, target, quote, title, due, doc, urgent } = item;
      const event = { at: m.at, source: m.source, channel: m.channel, quote, operation: kind, due };
      if (target) {
        const q = get(target);
        if (reported.has(target)) continue;
        if (!q || q.closedAt || !allowed.has(target) || q.version !== allowed.get(target)) stale();
        reported.add(target);
        if (m.at < q.history.at(-1).at) {
          event.operation = "earlier";
        } else if (kind === "move" && due && !q.agreementId && (q.kind === "waiting" ? !m.out : m.out)) {
          event.previousDue = q.due;
          q.due = due;
          q.until = null;
        } else if (kind === "delivery" && !q.agreementId && doc && doc === q.doc && q.objectId &&
                   m.document && documents[doc].test(m.document) && !m.group && !m.incomplete &&
                   ((q.kind === "waiting" && !m.out) || (q.kind === "promise" && m.out)) &&
                   open.filter(other => other.doc === doc).length === 1) {
          q.closedAt = m.at;
        } else if (kind !== "note") {
          q.check = true;
          q.until = null;
          event.operation = "check";
        }
        store(q, event);
      } else if (Object.hasOwn(categories, kind)) {
        const id = keyOf(m.id, i);
        store({
          id, kind, title, due, doc, urgent, person: m.person, thread: m.thread, personKey: m.personKey,
          objectId: m.objectId, route: m.route, createdAt: m.at, version: 0, history: [],
        }, event);
      }
    }
  }

  async function process(m, extract) {
    m.objectId ??= state(`object:${m.thread}`);
    const open = candidates(m);
    const allowed = new Map(open.map(q => [q.id, q.version]));
    const previous = db.prepare(`SELECT data FROM pilot_messages WHERE at<=? AND id!=? AND retry IS NULL
      AND json_extract(data,'$.thread')=? ORDER BY at DESC LIMIT 4`).all(m.at, m.id, m.thread)
      .map(row => JSON.parse(row.data)).reverse().map(({ text, out, at }) => ({ text: text.slice(0, 500), out, date: msk.format(at) }));
    const response = await extract({
      text: m.text, out: m.out, group: m.group, date: msk.format(m.at), weekday: new Date(m.at + 3 * 3600000).getUTCDay(),
      previous, hasDocument: Boolean(m.document),
      open: open.map(({ id, title, kind, due, doc }) => ({ id, title, kind, due, doc })),
    });
    const analysis = verify(response, m, allowed);
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare(`UPDATE pilot_messages SET retry=NULL,summary=?,data=?,incomplete=?
        WHERE id=? AND retry IS NOT NULL`).run(analysis.summary, JSON.stringify({ ...m, uri: undefined, document: undefined }),
        +!!m.incomplete, m.id);
      if (result.changes) apply(m, analysis, allowed, open);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function publicRow(q, full = false) {
    const { thread, personKey, history, route, ...fields } = q;
    return {
      ...fields, untrusted: true, mine: Boolean(own(q)), late: deadline(q.due) < now() && !q.closedAt,
      deferred: Date.parse(q.until) > now(), last: history.at(-1),
      ...(full && { history, route }),
    };
  }
  function read({ questionId, objectId, person, filter = "all", offset = 0, limit = 10, period = "evening", review } = {}) {
    if (review === true) {
      const snapshot = state("review");
      if (!snapshot || now() - snapshot.at > DAY) throw Error("Открой заново список вопросов");
      return { items: snapshot.rows.map(({ id, version }, i) => {
        const q = get(id);
        return q?.version === version ? { number: i + 1, ...publicRow(q, true) } : { number: i + 1, changed: true };
      }) };
    }
    if (questionId) {
      const q = get(questionId);
      if (!q) throw Error("Вопрос не найден");
      return publicRow(q, true);
    }
    const at = now();
    const from = startOf(at, period);
    const scope = q => (!objectId || q.objectId === objectId) && (!person ||
      q.person.toLowerCase().includes(person.toLowerCase()));
    const rows = list().filter(scope).map(q => publicRow(q));
    const filters = {
      all: () => true, mine: q => q.mine && !q.deferred, waiting: q => !q.mine && !q.deferred,
      promises: q => q.kind === "promise", late: q => q.late, closed: () => true,
    };
    if (!Object.hasOwn(filters, filter) || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 30) throw Error("Уточни фильтр или страницу вопросов");
    const closed = list(true).filter(scope);
    const selected = filter === "closed" ? closed.map(q => publicRow(q)).sort((a, b) => b.closedAt - a.closedAt)
      : rows.filter(filters[filter]).sort((a, b) => +a.deferred - +b.deferred || +!!b.urgent - +!!a.urgent ||
        +b.late - +a.late || +b.mine - +a.mine || deadline(a.due) - deadline(b.due) || a.createdAt - b.createdAt);
    const info = db.prepare(`SELECT count(*) FILTER (WHERE retry IS NOT NULL) pending,
      count(*) FILTER (WHERE incomplete=1 AND at>=?) incomplete,
      max(at) FILTER (WHERE json_extract(data,'$.out')=0) lastInbound
      FROM pilot_messages WHERE json_extract(data,'$.source') LIKE 'direct:%'`).get(from);
    const counts = {
      open: rows.length, mine: rows.filter(filters.mine).length, waiting: rows.filter(filters.waiting).length,
      deferred: rows.filter(q => q.deferred).length, older: rows.filter(q => at - q.createdAt > 3 * DAY).length,
      late: rows.filter(filters.late).length, closed: closed.filter(q => q.closedAt >= from).length,
      created: [...rows, ...closed].filter(q => q.createdAt >= from).length,
    };
    return {
      counts, total: selected.length, items: selected.slice(offset, offset + limit),
      ...(offset + limit < selected.length && { nextOffset: offset + limit }),
      coverage: { ...info, journal: state("journalHealth"), historyComplete: false },
    };
  }
  function report(period) {
    const at = now();
    const from = startOf(at, period);
    const news = db.prepare(`SELECT at,summary,channel,json_extract(data,'$.objectId') objectId,
      json_extract(data,'$.person') person,json_extract(data,'$.source') source
      FROM pilot_messages WHERE summary!='' AND json_extract(data,'$.source') LIKE 'direct:%' AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 30`).all(from, at);
    const changes = [...list(), ...list(true)].flatMap(q => q.history.filter(e => e.at >= from && e.previousDue && e.due !== e.previousDue)
      .map(e => ({ objectId: q.objectId, person: q.person, title: q.title, from: e.previousDue, to: e.due })));
    return { ...read({ period, limit: 30 }), news, changes, objects: Object.fromEntries(catalog().map(({ card }) => [card.id, card.name])) };
  }
  function attention() {
    const at = now();
    return list().filter(q => q.until && Date.parse(q.until) <= at).map(q => publicRow(q));
  }
  return { current, update, agreement, promise, process, read, report, save, state, attention };
}

function verify(response, m, allowed) {
  if (!Array.isArray(response?.items) || response.items.length > 12) throw Error("Invalid extraction");
  const text = clean(m.text, 16000);
  const items = response.items.filter(item => item.target || !["delivery", "note"].includes(item.kind)).map(item => {
    const quote = clean(item.quote, 320);
    const title = clean(item.title);
    const target = item.target || null;
    const kind = item.kind;
    if (!quote || !text.includes(quote) || (target
      ? !allowed.has(target) || !["move", "delivery", "check", "note"].includes(kind)
      : !Object.hasOwn(categories, kind) || !title)) throw Error("Unverified question");
    const when = clean(item.when);
    const due = when && quote.includes(when) ? dueTime(item.due) : null;
    const doc = Object.hasOwn(documents, item.doc) && documents[item.doc].test(text) ? item.doc : null;
    return {
      title, quote, target, due, doc, urgent: item.urgent === true && !m.group,
      kind: (kind === "promise" && !m.out) || (kind === "decision" && m.out) ? "clarify" : kind,
    };
  });
  return { items, summary: clean(response.summary, 200) };
}
