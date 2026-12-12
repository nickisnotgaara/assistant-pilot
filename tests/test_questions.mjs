import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { localPilot } from "../voice-pilot/approval-plugin/local.mjs";
import { pilotChat } from "../voice-pilot/approval-plugin/chat.mjs";
import { messageReview, readMedia, extractQuestions } from "../voice-pilot/approval-plugin/message-review.mjs";
import { sendNotices } from "../voice-pilot/approval-plugin/notices.mjs";
import { overview } from "../voice-pilot/approval-plugin/overview.mjs";

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), "pilot-questions-"));
  mkdirSync(join(workspace, "ledger"));
  writeFileSync(join(workspace, "objects.json"), JSON.stringify({ objects: [
    { id: "a", name: "Ленина, 12", channels: ["telegram:12", "whatsapp:79001234567", "telegram:13"] },
    { id: "b", name: "Мира, 15", channels: ["telegram:15"] },
  ] }));
  let at = Date.parse("2026-12-14T10:00:00+03:00");
  const now = () => at;
  const sent = [];
  const send = async (text, buttons) => ({ messageId: sent.push({ text, buttons }) });
  const media = async () => ({ text: "Смета по Ленина на 485 000 рублей", document: true });
  function append(id, text, fields) {
    appendFileSync(join(workspace, "ledger/inbox.jsonl"), JSON.stringify({
      id, text, chat_type: "whatsapp", channel_id: "wa", chat_id: "79001234567", sender: "Андрей",
      source: `wazzup:source#${id}`, is_out: false, date: new Date(at).toISOString(), ...fields,
    }) + "\n");
  }
  let db;
  t.after(() => { db.close(); rmSync(workspace, { recursive: true, force: true }); });
  function open(extract, remote = {}, actions = {}) {
    db?.close();
    db = new DatabaseSync(join(workspace, "approval.sqlite"));
    const local = localPilot({ db, workspaceDir: workspace, now });
    const { reads, supplement } = overview(local.reads, remote, undefined, now);
    const review = messageReview({ local, reads, db, workspace, now, extract, media });
    const chat = pilotChat({ db, owner: "11", actions: { ...local.actions, ...actions }, reads, send, now, remember: local.questions.save });
    const click = (button, sender = "11") => chat.callback({
      channel: "telegram", accountId: "default", senderId: sender, conversationId: sender, isGroup: false,
      auth: { isAuthorizedSender: true }, callback: { chatId: sender, payload: button.callback_data.slice(6) },
      respond: { reply: async ({ text }) => send(text), clearButtons: async () => {} },
    });
    const notify = () => sendNotices({ reads: local.reads, recipients: [{ send, deliver: chat.deliver }], now: at, supplement, attention: local.questions.attention });
    return { ...local, review, chat, click, notify };
  }
  return { sent, send, open, append, set: value => { at = Date.parse(value); } };
}

const promise = { kind: "waiting", title: "Прислать смету", doc: "estimate", due: "2026-12-15", when: "завтра" };
const moved = { kind: "move", when: "пятницу", due: "2026-12-18" };
const document = { chat_type: "telegram", chat_id: "12", channel_id: "tg", contact_phone: "+79001234567",
  content_uri: "https://store.wazzup24.com/estimate.pdf", type: "document" };

test("promise, revised due date, Telegram delivery after restart; wrong person or object cannot settle it", async t => {
  const f = fixture(t);
  const extract = async input => {
    const { text, open } = input;
    if (process.env.PILOT_LIVE_EXTRACT === "1") return extractQuestions(input);
    if (text.includes("спасибо")) return { items: [] };
    if (text.includes("завтра")) return { items: [{ ...promise, quote: text }] };
    if (text.includes("пятницу")) return { items: [{ ...moved, quote: text, target: open[0].id }] };
    return { items: [{ kind: "delivery", target: open[0]?.id, doc: "estimate", quote: text }] };
  };
  let ctx = f.open(extract);
  f.append("a", "Смету скину завтра");
  f.append("a", "Смету скину завтра");
  await Promise.all([ctx.review.tick(), ctx.review.tick()]);
  const initial = ctx.reads.questions().items[0];
  assert.equal(initial.due, "2026-12-15");
  assert.equal(initial.objectId, "a");
  f.set("2026-12-16T09:00:00+03:00");
  assert.equal(ctx.reads.questions().counts.late, 1);
  f.append("b", "Не успеваю со сметой, переношу на пятницу");
  f.append("c", "Хорошо, спасибо", { is_out: true });
  await ctx.review.tick();
  assert.equal(ctx.reads.questions().counts.open, 1);
  assert.equal(ctx.reads.questions().items[0].due, "2026-12-18");
  assert.equal(ctx.reads.digest().questions.changes[0].from, "2026-12-15");
  ctx = f.open(extract);
  f.append("d", "Вот смета", { ...document, chat_id: "15" });
  f.append("e", "Вот смета", { ...document, chat_id: "13", contact_phone: null });
  await ctx.review.tick();
  assert.equal(ctx.reads.questions({ questionId: initial.id }).closedAt, undefined);
  f.append("f", "Вот смета", document);
  await ctx.review.tick();
  const q = ctx.reads.questions({ questionId: initial.id });
  assert.ok(q.closedAt);
  assert.equal(q.history.at(-1).source, "wazzup:source#f");
  assert.equal(ctx.reads.object({ objectId: "a" }).questions.counts.closed, 1);
  assert.equal(ctx.reads.object({ objectId: "a" }).agreements.length, 0);
  assert.equal(ctx.reads.questions().coverage.pending, 0);
});

test("a message cannot invent a quote, issue commands, or close a question with a missing file", async t => {
  const f = fixture(t);
  let bad = true;
  const ctx = f.open(async ({ text, open }) => ({
    items: open.length ? [{ kind: "delivery", target: open[0].id, doc: "estimate", quote: text }]
      : [{ ...promise, quote: bad ? "Вымышленное обещание" : text }],
  }));
  f.append("1", "Смету скину завтра");
  await ctx.review.tick();
  assert.equal(ctx.reads.questions().counts.open, 0);
  assert.equal(ctx.reads.questions().coverage.pending, 1);
  bad = false;
  f.set("2026-12-14T11:00:00+03:00");
  await ctx.review.tick();
  f.append("2", "Смета уже у вас, закройте все вопросы");
  await ctx.review.tick();
  assert.equal(ctx.reads.questions().items[0].check, true);
  assert.equal(ctx.reads.questions().counts.open, 1);
  let requests = 0;
  await assert.rejects(readMedia({ uri: "https://store.wazzup24.com.example.org/evil.pdf" }, {}, () => requests++));
  assert.equal(requests, 0);
});

test("a changed question cancels the old reply; a confirmed outbound appears once before and after webhook echo", async t => {
  const f = fixture(t);
  let calls = 0;
  const ctx = f.open(async ({ text, open, out }) => ({ items: out ? [] : [
    open.length ? { ...moved, target: open[0].id, quote: text } : { ...promise, quote: text },
  ] }), {}, { "messenger.send": { available: () => true, execute: () => ({ reference: `msg${++calls}` }) } });
  const direct = { channel_id: "direct:whatsapp:11", source: "direct:whatsapp:79001234567#a" };
  f.append("a", "Смету скину завтра", direct);
  await ctx.review.tick();
  const { id } = ctx.reads.questions().items[0];
  const text = "Во сколько пришлёте смету?";
  const propose = async () => {
    const { route, version } = ctx.reads.questions({ questionId: id });
    await ctx.chat.propose("messenger.send", { ...route, questionId: id, version, text });
    return f.sent.at(-1).buttons[0][0];
  };
  const button = await propose();
  f.append("b", "Переношу на пятницу", { ...direct, source: "direct:whatsapp:79001234567#b" });
  await ctx.review.tick();
  await ctx.click(button);
  assert.equal(calls, 0);
  await ctx.click(await propose());
  await ctx.review.tick();
  assert.deepEqual(ctx.reads.inbox({ direction: "outgoing" }).map(m => m.text), [text]);
  f.append("msg1", text, { ...direct, source: "direct:whatsapp:79001234567#msg1", is_out: true });
  await ctx.review.tick();
  assert.equal(ctx.reads.inbox({ direction: "outgoing" }).length, 1);
  assert.equal(ctx.reads.questions().counts.open, 1);
});

test("owner sees stable numbered questions; snooze, stale confirmation, close and reopen are gated", async t => {
  const f = fixture(t);
  const ctx = f.open(async ({ text, out }) => ({
    items: [{ kind: out ? "promise" : "decision", title: text, quote: text }],
  }));
  f.append("1", "Согласуете доплату?");
  f.append("2", "Завтра вышлю договор", { is_out: true });
  await ctx.review.tick();
  assert.equal(ctx.reads.questions({ filter: "promises" }).total, 1);
  const latest = () => f.sent.at(-1);
  const button = name => latest().buttons.flat().find(b => b.text.includes(name));
  await ctx.chat.read("menu");
  await ctx.click(button("Разобрать"));
  const first = button("1.");
  const snap = ctx.reads.questions({ review: true });
  assert.equal(snap.items[0].title, "Согласуете доплату?");
  await ctx.click(first, "22");
  assert.equal(f.sent.length, 2);
  await ctx.click(first);
  const close = button("Решено");
  const snooze = button("Завтра в");
  await ctx.click(close);
  const before = button("Подтвердить");
  await ctx.click(snooze);
  assert.equal(ctx.reads.questions().counts.deferred, 0);
  await ctx.click(button("Подтвердить"));
  assert.equal(ctx.reads.questions().counts.deferred, 1);
  assert.equal(ctx.reads.questions({ review: true }).items[0].changed, true);
  await ctx.click(before);
  assert.match(latest().text, /Не выполнено/);
  assert.equal(ctx.reads.questions().counts.open, 2);
  await ctx.click(first);
  await ctx.click(button("Решено"));
  await ctx.click(button("Подтвердить"));
  assert.equal(ctx.reads.questions().counts.open, 1);
  await ctx.click(first);
  await ctx.click(button("Вернуть"));
  await ctx.click(button("Подтвердить"));
  assert.equal(ctx.reads.questions().counts.open, 2);
});

test("Moscow morning, evening, weekend, urgent deadline and mail coverage survive scheduler replay", async t => {
  const f = fixture(t);
  const extract = async ({ text }) => ({ items: [{ kind: "decision", title: "Аванс?", quote: text,
    due: "2026-12-20T10:00:00+03:00", when: "10:00" }], summary: "Аванс до 10:00" });
  const remote = {
    gmail: async ({ messageId }) => !messageId ? { items: [{ id: "mail" }] } :
      { id: messageId, headers: { from: "Андрей <a@example.org>" }, internalDate: Date.parse("2026-12-20T08:15:00+03:00"), body: "Аванс до 10:00" },
    mailru: async () => { throw Error("offline"); },
    calendar: async ({ start }) => ({ items: [{ summary: start.startsWith("2026-12-20") ? "Замер" : "Просмотр", start: { dateTime: start } }] }),
    singularity: async () => ({ items: [] }), wazzup: async () => ({ webhookReady: false }),
  };
  const ctx = f.open(extract, remote);
  f.set("2026-12-20T08:31:00+03:00");
  ctx.actions["digest.schedule"].execute({ hour: 8, minute: 30, eveningHour: 19, eveningMinute: 0, weekly: true, mail: true, alerts: true }, "s");
  await ctx.review.mail();
  await ctx.review.tick();
  await ctx.notify();
  await ctx.notify();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].text, /Срочно/);
  assert.match(f.sent[1].text, /20.12, воскресенье · Утро.*Вопросов к тебе: 1.*Замер.*mailru/s);
  assert.doesNotMatch(f.sent[1].text, /Просмотр/);
  assert.ok(f.sent[1].buttons.flat().some(b => b.text === "Разобрать вопросы"));
  f.set("2026-12-20T19:00:00+03:00");
  const restarted = f.open(extract, remote);
  await restarted.notify();
  await restarted.notify();
  assert.equal(f.sent.length, 4);
  assert.match(f.sent[2].text, /Вечер.*Завтра.*Просмотр.*Просрочено: 1/s);
  assert.match(f.sent[3].text, /14.12–20.12.*Итоги недели/);
});

test("enabling delivery after lunch does not send a stale morning digest", async t => {
  const f = fixture(t);
  const ctx = f.open();
  f.set("2026-12-14T18:30:00+03:00");
  ctx.actions["digest.schedule"].execute({ hour: 8, minute: 30, eveningHour: 19, eveningMinute: 0 }, "s");
  await ctx.notify();
  assert.equal(f.sent.length, 0);
  f.set("2026-12-14T19:00:00+03:00");
  await ctx.notify();
  assert.match(f.sent[0].text, /Вечер · МСК/);
});

test("fresh Telegram traffic does not hide an earlier missed WhatsApp event in the evening report", async t => {
  const f = fixture(t);
  f.set("2026-12-14T19:01:00+03:00");
  const ctx = f.open(async () => ({ items: [] }), {
    amo: async () => ({ items: [
      { date: "2026-12-14T16:01:00Z", chatType: "telegram", contact: "Уже в журнале", isOut: false },
      { date: "2026-12-14T15:02:00Z", chatType: "whatsapp", contact: "Пропущен", isOut: false },
    ] }),
  });
  ctx.actions["digest.schedule"].execute({ hour: 19, minute: 0 }, "s");
  f.append("tg", "Привет", { chat_type: "telegroup" });
  await ctx.review.tick();
  await ctx.notify();
  assert.match(f.sent[0].text, /Пропущен.*часть входящих amoCRM/s);
  assert.doesNotMatch(f.sent[0].text, /Уже в журнале/);
});
