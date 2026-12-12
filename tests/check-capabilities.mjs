// Offline check of every owner action and read view against fake services.
// Run: node tests/check-capabilities.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pilotChat } from "../voice-pilot/approval-plugin/chat.mjs";
import { intents } from "../voice-pilot/approval-plugin/intents.mjs";
import { localPilot } from "../voice-pilot/approval-plugin/local.mjs";
import { personalMessengers } from "../voice-pilot/approval-plugin/messengers.mjs";
import { remoteActions, remoteReads } from "../voice-pilot/approval-plugin/remote.mjs";

const OWNER = "11";
const START = "2033-04-07T11:05:00+03:00";
const END = "2033-04-07T11:35:00+03:00";
const OLD_START = "2033-04-06T09:00:00+03:00";
const OLD_END = "2033-04-06T09:30:00+03:00";
const ROUTE = { channelId: "3d1bac14-e89b-4a64-b4a2-c32b666af83d", chatType: "telegroup", chatId: "150034" };
const env = {
  SINGULARITY_TOKEN: "singularity-test",
  GOOGLE_ACCESS_TOKEN: "google-test",
  AMOCRM_SUBDOMAIN: "pilot-test",
  AMOCRM_ACCESS_TOKEN: "amo-test",
  AMOCRM_ALLOWED_ROUTES: JSON.stringify([{ pipelineId: 10, statusId: 20 }, { pipelineId: 10, statusId: 21 }]),
  WAZZUP_API_KEY: "wazzup-test",
  WAZZUP_ALLOWED_ROUTES: JSON.stringify([ROUTE]),
};

const pipelines = { _embedded: { pipelines: [{ id: 10, is_archive: false, _embedded: { statuses: [
  { id: 20, pipeline_id: 10, type: 0 }, { id: 21, pipeline_id: 10, type: 0 },
] } }] } };
const lead = { id: 123, name: "Lead", pipeline_id: 10, status_id: 20, is_deleted: false };
const folder = { id: "after", mimeType: "application/vnd.google-apps.folder", trashed: false };
const file = { id: "file1", parents: ["before"], mimeType: "application/pdf", trashed: false };
const task = { id: "T-task", title: "Call", checked: 0, start: OLD_START };

const services = {
  "GET /v2/task": { items: [task] },
  "GET /v3/channels": [{ channelId: ROUTE.channelId, transport: "tgapi", state: "active" }],
  "GET /healthz": { ok: true },
  "POST /v2/task": ({ body }) => ({ id: "T-task", title: body.title, projectId: body.projectId, start: body.start, useTime: true }),
  "GET /v2/task/T-task": task,
  "PATCH /v2/task/T-task": ({ body }) => ({ ...task, ...body }),
  "GET /calendar/v3/calendars/primary/events": { items: [{ id: "meet", summary: "Meet", start: { dateTime: START }, etag: '"etag"' }] },
  "POST /calendar/v3/calendars/primary/events": ({ body }) => ({ ...body, htmlLink: "https://calendar.google.com/event?eid=x" }),
  "GET /calendar/v3/calendars/primary/events/existing_1": {
    id: "existing_1", etag: '"v2"', summary: "Meet", start: { dateTime: OLD_START }, end: { dateTime: OLD_END }, status: "confirmed",
  },
  "PATCH /calendar/v3/calendars/primary/events/existing_1": ({ body }) => ({ ...body, id: "existing_1" }),
  "GET /api/v4/leads/pipelines": pipelines,
  "GET /api/v4/leads": { _embedded: { leads: [lead] } },
  "POST /api/v4/leads": { _embedded: { leads: [{ id: 123 }] } },
  "GET /api/v4/leads/123": lead,
  "PATCH /api/v4/leads/123": { id: 123 },
  "POST /api/v4/leads/123/notes": { _embedded: { notes: [{ id: 456, entity_id: 123 }] } },
  "POST /v3/message": ({ body }) => Response.json({ messageId: "message-1", chatId: body.chatId }, { status: 201 }),
  "GET /gmail/v1/users/me/messages": { messages: [{ id: "mail-1", threadId: "thread-1" }] },
  "POST /gmail/v1/users/me/messages/mail-1/modify": { id: "mail-1", labelIds: ["IMPORTANT"] },
  "GET /drive/v3/files": { files: [file] },
  "GET /drive/v3/files/after": folder,
  "GET /drive/v3/files/file1": () => Response.json(file, { headers: { ETag: '"file-v2"' } }),
  "PATCH /drive/v3/files/file1": { ...file, parents: ["after"], webViewLink: "https://drive.google.com/open?id=file1" },
};

function fakeServices() {
  const calls = [];
  let hook = { webhooksUri: "https://old.example.test/webhook", subscriptions: { messagesAndStatuses: true } };
  const fetch = async (url, init = {}) => {
    const key = `${init.method ?? "GET"} ${new URL(url).pathname}`;
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ key, body, headers: new Headers(init.headers) });
    if (key === "PATCH /v3/webhooks") hook = body;
    if (key.endsWith(" /v3/webhooks")) return Response.json(hook);
    const answer = services[key];
    if (answer === undefined) return Response.json({ error: `unexpected ${key}` }, { status: 404 });
    const value = typeof answer === "function" ? answer({ body }) : answer;
    return value instanceof Response ? value : Response.json(value);
  };
  return { fetch, writes: () => calls.filter(({ key }) => !key.startsWith("GET ")) };
}

const workspace = mkdtempSync(join(tmpdir(), "pilot-capabilities-"));
const direct = personalMessengers(workspace);
const recipient = { channelId: "direct:telegram:11", chatType: "telegram", chatId: "42" };
env.PILOT_WAZZUP_DIR = workspace;
writeFileSync(join(workspace, "origin"), "https://pilot-offline.trycloudflare.com");
writeFileSync(join(workspace, "receiver.json"), JSON.stringify({ wazzup: { webhook_secret: "a".repeat(64) } }));
const bin = join(workspace, "gog");
writeFileSync(bin, `#!/bin/sh
case "$*" in
  *"gmail send --to=owner@example.test --subject=Test --body=Hi") echo '{"messageId":"sent-mail"}';;
  *"drive get --fields="*" -- after") echo '{"file":{"id":"after","name":"Test","mimeType":"application/vnd.google-apps.folder","trashed":false}}';;
  *"drive inventory --parent=after --max=200") echo '{"items":[{"id":"file1","name":"Test.txt","parentId":"after","size":2,"mimeType":"text/plain"}],"truncated":false}';;
  *"drive download file1 "*)
    for arg do case "$arg" in --out=*) printf 'Hi' > "\${arg#--out=}";; esac; done
    echo '{"size":2}';;
  *) exit 1;;
esac
`, { mode: 0o700 });
mkdirSync(join(workspace, "ledger"));
writeFileSync(join(workspace, "objects.json"), JSON.stringify({ objects: [{
  id: "alpha", name: "Apartment A", channels: ["telegram:150034"],
  budget: { currency: "RUB", estimate: 2500000, saleKopecks: 910000000, purchaseKopecks: 710000000, otherForecastKopecks: 100000000 },
}] }));
writeFileSync(join(workspace, "ledger", "inbox.jsonl"), JSON.stringify({
  id: "m1", chat_type: "telegram", chat_id: "150034", date: new Date(Date.now() - 5 * 3600_000).toISOString(),
  is_out: false, text: "Закончу в пятницу", source: "wazzup:telegram:150034#m1",
}) + "\n");

function setup() {
  const db = new DatabaseSync(":memory:");
  const fake = fakeServices();
  const mail = [];
  const cards = [];
  const local = localPilot({ db, workspaceDir: workspace });
  const google = remoteActions({
    env: { PILOT_GOG_BIN: bin, PILOT_GOG_ACCOUNT: "test@example.test", PILOT_GOOGLE_ACTIONS: "1", PATH: process.env.PATH },
    sendFile: async (_path, caption) => { mail.push(caption); return "123"; },
  });
  const actions = {
    ...local.actions,
    "messenger.send": {
      ...direct.action,
      execute: async (data) => {
        const result = await direct.action.execute(data);
        mail.push(result.reference);
        return result;
      },
    },
    ...remoteActions({ env, fetch: fake.fetch }),
    "drive.zip": google["drive.zip"],
    "gmail.send": {
      ...google["gmail.send"],
      execute: async (details) => {
        const result = await google["gmail.send"].execute(details);
        mail.push(result.reference);
        return result;
      },
    },
    "mailru.send": { available: () => true, execute: async (data) => { mail.push(data); return { reference: "sent-mailru" }; } },
    "mailru.archive": { available: () => true, execute: async (data) => { mail.push(data); return { reference: `mailru:INBOX:42:${data.uid}` }; } },
  };
  const reads = {
    ...local.reads,
    ...direct.reads,
    ...remoteReads({ env, fetch: fake.fetch }),
    mailru: async () => [{ uid: 17, uidValidity: 42, sender: "office@example.test", subject: "Invoice", date: "2033-04-01", snippet: null }],
  };
  const chat = pilotChat({ db, owner: OWNER, actions, reads, send: async (text, buttons) => {
    cards.push({ messageId: 100 + cards.length, buttons });
    return { messageId: 100 + cards.length - 1, chatId: OWNER };
  } });
  const rows = () => db.prepare("SELECT id, kind FROM pilot_local_events ORDER BY seq").all();
  const read = async (view, details) => JSON.parse((await chat.read(view, details)).content[0].text);
  const propose = async (kind, details) => {
    const result = JSON.parse((await chat.propose(kind, details)).content[0].text);
    assert.equal(result.status, "pending");
  };
  const click = async (choice, sender = OWNER) => {
    const card = cards.at(-1);
    const button = card.buttons.flat().find(({ callback_data }) => callback_data.startsWith(`pflip:${choice}:`));
    const replies = [];
    await chat.callback({
      channel: "telegram", accountId: "default", senderId: sender, conversationId: sender, isGroup: false,
      auth: { isAuthorizedSender: true },
      callback: { chatId: sender, messageId: card.messageId, payload: button.callback_data.replace(/^pflip:/, "") },
      respond: { reply: async ({ text }) => replies.push(text), clearButtons: async () => {} },
    });
    return replies.at(-1);
  };
  return { db, chat, rows, read, propose, click, fake, mail, questions: local.reads.questions,
    snapshot: () => JSON.stringify([rows(), fake.writes(), mail]) };
}

async function approve(ctx, kind, details) {
  await ctx.propose(kind, details);
  assert.match(await ctx.click("approve"), /Выполнено/);
}

const one = (ctx, key) => {
  const writes = ctx.fake.writes();
  assert.deepEqual(writes.map(({ key: written }) => written), [key]);
  return writes[0];
};
const record = { objectId: "alpha", who: "Electrician", what: "Send the quote", source: "telegram:11#2" };
const commitment = { objectId: "alpha", amountKopecks: 4500000, category: "materials", state: "committed", date: "2033-04-01", comment: "Tile" };

const actions = {
  "singularity.create": {
    details: { projectId: "P-main", title: "Call", due: START, source: "telegram:11#1" },
    how: "задача в Singularity: POST /v2/task",
    check: (ctx) => assert.equal(one(ctx, "POST /v2/task").body.title, "Call"),
  },
  "singularity.update": {
    details: { taskId: "T-task", title: "Call", expectedDue: OLD_START, due: START },
    how: "перенос задачи: PATCH /v2/task/T-task",
    check: (ctx) => assert.equal(one(ctx, "PATCH /v2/task/T-task").body.start, START),
  },
  "singularity.complete": {
    details: { taskId: "T-task", title: "Call" },
    how: "закрытие задачи: PATCH /v2/task/T-task",
    check: (ctx) => assert.deepEqual(one(ctx, "PATCH /v2/task/T-task").body, { checked: 1 }),
  },
  "calendar.create": {
    details: { calendarId: "primary", title: "Meet", start: START, end: END, source: "ledger" },
    how: "событие: POST .../calendars/primary/events",
    check: (ctx) => assert.equal(one(ctx, "POST /calendar/v3/calendars/primary/events").body.summary, "Meet"),
  },
  "calendar.update": {
    details: {
      calendarId: "primary", eventId: "existing_1", title: "Meet", expectedStart: OLD_START,
      expectedEnd: OLD_END, expectedTitle: "Meet", start: START, end: END,
    },
    how: "перенос события: PATCH .../events/existing_1",
    check: (ctx) => assert.equal(one(ctx, "PATCH /calendar/v3/calendars/primary/events/existing_1").headers.get("If-Match"), '"v2"'),
  },
  "amo.create": {
    details: { title: "Lead", pipelineId: 10, statusId: 20 },
    how: "сделка: POST /api/v4/leads",
    check: (ctx) => assert.deepEqual(one(ctx, "POST /api/v4/leads").body, [{ name: "Lead", pipeline_id: 10, status_id: 20 }]),
  },
  "amo.move": {
    details: { leadId: 123, expectedPipelineId: 10, expectedStatusId: 20, pipelineId: 10, statusId: 21 },
    how: "перенос сделки: PATCH /api/v4/leads/123",
    check: (ctx) => assert.deepEqual(one(ctx, "PATCH /api/v4/leads/123").body, { pipeline_id: 10, status_id: 21 }),
  },
  "amo.note": {
    details: { leadId: 123, text: "Call tomorrow." },
    how: "примечание: POST /api/v4/leads/123/notes",
    check: (ctx) => assert.deepEqual(one(ctx, "POST /api/v4/leads/123/notes").body, [{ note_type: "common", params: { text: "Call tomorrow." } }]),
  },
  "messenger.send": {
    details: { ...recipient, text: "Привет!" },
    how: "личный контакт без входящих, только после подтверждения",
    check: (ctx) => assert.deepEqual(ctx.mail, ["telegram-42-Привет!"]),
  },
  "wazzup.send": {
    details: { ...ROUTE, text: "On my way" },
    how: "сообщение контрагенту: POST /v3/message",
    check: (ctx) => {
      const call = one(ctx, "POST /v3/message");
      assert.equal(call.body.chatId, ROUTE.chatId);
      assert.equal(call.body.text, "On my way");
    },
  },
  "wazzup.connect": {
    details: {}, how: "переключение приёмника сохраняет подписки",
    check: (ctx) => assert.deepEqual(one(ctx, "PATCH /v3/webhooks").body.subscriptions, { messagesAndStatuses: true }),
  },
  "gmail.send": {
    details: { to: "owner@example.test", subject: "Test", text: "Hi" }, how: "письмо Gmail с подтверждением провайдера",
    check: (ctx) => assert.deepEqual(ctx.mail, ["sent-mail"]),
  },
  "mailru.send": {
    details: { to: "owner@example.test", subject: "Test", text: "Hi" }, how: "письмо Mail.ru с проверенным адресатом",
    check: (ctx) => assert.deepEqual(ctx.mail, [{ to: "owner@example.test", subject: "Test", text: "Hi" }]),
  },
  "drive.zip": {
    details: { folderId: "after", title: "Test" }, how: "архив целиком доставлен один раз",
    check: (ctx) => assert.deepEqual(ctx.mail, ["Test · 1 файлов"]),
  },
  "object.create": {
    details: { title: "B", address: "Street 2", stage: "Осмотр" },
    how: "новая карточка открывается по адресу",
    check: async (ctx) => assert.equal((await ctx.read("objects")).at(-1).address, "Street 2"),
  },
  "object.link": {
    details: { objectId: "alpha", service: "amo", recordId: "123" },
    how: "к объекту привязана сделка",
    check: async (ctx) => assert.equal((await ctx.read("object", { objectId: "alpha" })).links.amo, "123"),
  },
  "budget.plan": {
    details: { objectId: "alpha", purchaseKopecks: 100000000, saleKopecks: 150000000,
      estimateKopecks: 30000000, otherForecastKopecks: 5000000 },
    how: "прогноз прибыли из подтверждённого плана",
    check: async (ctx) => assert.equal((await ctx.read("portfolio"))[0].budget.expectedProfitKopecks, 15000000),
  },
  "gmail.archive": {
    details: { messageId: "mail-1" },
    how: "письмо убрано из Входящих: POST .../messages/mail-1/modify",
    check: (ctx) => assert.deepEqual(one(ctx, "POST /gmail/v1/users/me/messages/mail-1/modify").body, { removeLabelIds: ["INBOX"] }),
  },
  "mailru.archive": {
    details: { uid: 17, uidValidity: 42 },
    how: "письмо перемещено в архив: 1 вызов архива",
    check: (ctx) => assert.deepEqual(ctx.mail, [{ uid: 17, uidValidity: 42 }]),
  },
  "drive.move": {
    details: { fileId: "file1", fromFolderId: "before", toFolderId: "after" },
    how: "файл перемещён: PATCH /drive/v3/files/file1",
    check: (ctx) => assert.equal(one(ctx, "PATCH /drive/v3/files/file1").headers.get("If-Match"), '"file-v2"'),
  },
  "agreement.record": {
    details: { ...record, due: "2033-04-08" },
    how: "1 договорённость в реестре",
    check: (ctx) => assert.deepEqual(ctx.rows().map(({ kind }) => kind), ["agreement.record"]),
  },
  "agreement.resolve": {
    needs: [["agreement.record", record]],
    details: (ctx) => ({ objectId: "alpha", agreementId: ctx.rows()[0].id, what: record.what }),
    how: "договорённость закрыта",
    check: (ctx) => assert.deepEqual(ctx.rows().map(({ kind }) => kind), ["agreement.record", "agreement.resolve"]),
  },
  "expense.record": {
    details: { ...commitment, state: "paid" },
    how: "1 расход в реестре",
    check: (ctx) => assert.deepEqual(ctx.rows().map(({ kind }) => kind), ["expense.record"]),
  },
  "expense.settle": {
    needs: [["expense.record", commitment]],
    details: (ctx) => ({ objectId: "alpha", expenseId: ctx.rows()[0].id, amountKopecks: 4500000, date: "2033-04-02", source: "receipt" }),
    how: "согласованный расход стал оплаченным",
    check: async (ctx) => {
      const { expenses, budget } = await ctx.read("object", { objectId: "alpha" });
      assert.deepEqual(expenses.map(({ state }) => state), ["paid"]);
      assert.equal(budget.paidKopecks, 4500000);
      assert.equal(budget.committedKopecks, 0);
    },
  },
  "reminder.create": {
    details: { objectId: "alpha", title: "Ask for the invoice", due: START },
    how: "1 напоминание в реестре",
    check: (ctx) => assert.deepEqual(ctx.rows().map(({ kind }) => kind), ["reminder.create"]),
  },
  "digest.schedule": {
    details: { hour: 8, minute: 15 },
    how: "сводка в 08:15 МСК",
    check: async (ctx) => assert.deepEqual(await ctx.read("schedule"), { hour: 8, minute: 15, enabled: true, timeZone: "Europe/Moscow" }),
  },
  "question.update": {
    needs: [["agreement.record", record]],
    details: ctx => {
      const { id, version } = ctx.questions().items[0];
      return { questionId: id, version, operation: "snooze", reason: "Проверю позже", until: START };
    },
    how: "отложить вопрос без переноса обязательства",
    check: ctx => assert.equal(ctx.questions().counts.deferred, 1),
  },
  "digest.pause": {
    needs: [["digest.schedule", { hour: 8, minute: 15 }]],
    details: {},
    how: "сводка выключена",
    check: async (ctx) => assert.equal((await ctx.read("schedule")).enabled, false),
  },
};

const views = {
  contacts: {
    how: "имя из адресной книги с эмодзи и разным регистром",
    details: { chatType: "telegram", query: "душа   МОЯ" },
    check: v => assert.deepEqual(v.items, [{ ...recipient, label: "Душа моя ❤️", exact: true }]),
  },
  messengers: {
    how: "три независимых подключения",
    check: v => assert.deepEqual(v.filter(m => m.online).map(m => m.chatType), ["telegram", "whatsapp", "max"]),
  },
  capabilities: { how: "все действия доступны", check: (v) => assert.deepEqual(v.filter(({ enabled }) => !enabled), []) },
  menu: { how: "подсказка с кнопками отправлена", check: (v) => assert.equal(v.sent, true) },
  pending: {
    how: "1 предложение ждёт подтверждения",
    prepare: (ctx) => ctx.propose("reminder.create", { objectId: "alpha", title: "Ask for the invoice", due: START }),
    check: (v) => assert.equal(v.length, 1),
  },
  objects: { how: "1 карточка объекта", check: (v) => assert.deepEqual(v.map(({ id }) => id), ["alpha"]) },
  portfolio: { how: "сроки платежей по объектам", check: (v) => assert.equal(v[0].object, "Apartment A") },
  scenario: {
    details: { purchase: 11800000, sale: 15600000, renovation: 1800000, other: 300000,
      dailyCost: 2000, days: 100, targetProfit: 2000000, delayDays: 60, discount: 500000 },
    how: "торг и прибыль с задержкой и скидкой",
    check: (v) => {
      assert.equal(v.profit, 880000);
      assert.equal(v.costOfDelay, 120000);
      assert.equal(v.maxPurchase, 10680000);
    },
  },
  object: {
    details: { objectId: "alpha" },
    how: "карточка, бюджет и чат объекта",
    check: (v) => {
      assert.equal(v.budget.remainingBudgetKopecks, 250000000);
      assert.equal(v.budget.expectedProfitKopecks, -150000000);
      assert.equal(v.inbox.length, 1);
    },
  },
  inbox: { how: "сообщения с пометкой untrusted", check: (v) => assert.ok(v.length === 1 && v.every(({ untrusted }) => untrusted)) },
  questions: {
    how: "открытые вопросы с источником",
    prepare: ctx => approve(ctx, "agreement.record", record),
    check: value => assert.equal(value.items[0].last.source, record.source),
  },
  digest: {
    how: "просрочено, ближайшее, без ответа",
    prepare: (ctx) => approve(ctx, "digest.schedule", { hour: 8, minute: 15 }),
    check: (v) => {
      assert.equal(v.questions.counts.open, 0);
      assert.equal(v.unanswered.length, 1);
    },
  },
  schedule: {
    how: "расписание сводки",
    prepare: (ctx) => approve(ctx, "digest.schedule", { hour: 8, minute: 15 }),
    check: (v) => assert.equal(v.enabled, true),
  },
  calendar: { details: { start: START, end: END }, how: "события календаря", check: (v) => assert.equal(v.items[0].id, "meet") },
  singularity: { how: "список задач", check: (v) => assert.equal(v.items[0].id, task.id) },
  wazzup: { how: "статус каналов и получателя", check: (v) => assert.equal(v.webhookReady, false) },
  gmail: { details: { query: "invoice" }, how: "письма Gmail", check: (v) => assert.equal(v.items[0].id, "mail-1") },
  mailru: { how: "письма Mail.ru", check: (v) => assert.equal(v[0].uid, 17) },
  drive: { details: { folderId: "before", query: "quote" }, how: "файлы Drive", check: (v) => assert.equal(v.items[0].id, "file1") },
  amo: { details: { query: "Lead" }, how: "сделки amoCRM", check: (v) => assert.equal(v.items[0].id, 123) },
};

async function prepare(testCase) {
  const ctx = setup();
  for (const [kind, details] of testCase.needs ?? []) await approve(ctx, kind, details);
  return ctx;
}

async function checkAction(kind, testCase) {
  for (const choice of ["skip", "approve"]) {
    const ctx = await prepare(testCase);
    const before = ctx.snapshot();
    await ctx.propose(kind, typeof testCase.details === "function" ? testCase.details(ctx) : testCase.details);
    const reply = await ctx.click(choice, choice === "approve" ? "22" : OWNER);
    assert.equal(ctx.snapshot(), before);
    assert.equal(reply, choice === "skip" ? "Пропущено. Ничего не изменилось." : undefined);
    ctx.db.close();
  }
  const ctx = await prepare(testCase);
  const before = ctx.snapshot();
  await ctx.propose(kind, typeof testCase.details === "function" ? testCase.details(ctx) : testCase.details);
  assert.match(await ctx.click("approve"), /Выполнено/);
  await testCase.check(ctx);
  const after = ctx.snapshot();
  assert.notEqual(after, before);
  assert.match(await ctx.click("approve"), /Выполнено/);
  assert.equal(ctx.snapshot(), after);
  ctx.db.close();
}

async function checkView(view, testCase) {
  const ctx = setup();
  await testCase.prepare?.(ctx);
  await testCase.check(await ctx.read(view, testCase.details));
  ctx.db.close();
}

const results = [];
async function report(section, name, how, run) {
  try {
    await run();
    results.push({ section, name, how, ok: true });
  } catch (error) {
    results.push({ section, name, how, ok: false, error: error.message });
  }
}

const bridge = spawn("python3", ["tests/personal_contacts.py", workspace], { stdio: ["ignore", "pipe", "inherit"] });
try {
  const ready = await Promise.race([once(bridge.stdout, "data"), once(bridge, "exit")]);
  assert.equal(String(ready[0]).trim(), "ready");
  const sample = setup();
  const availableViews = ["capabilities", "menu", "pending", ...Object.keys(localPilot({ db: sample.db, workspaceDir: workspace }).reads),
    ...Object.keys(remoteReads({ env, fetch: sample.fake.fetch })), ...Object.keys(direct.reads), "mailru"];
  for (const chatType of ["telegram", "whatsapp", "max"]) {
    const { items } = await sample.read("contacts", { chatType, query: "Саша" });
    assert.equal(items.length, 2);
    assert.ok(items.every(m => m.chatType === chatType && m.channelId === `direct:${chatType}:11`));
  }
  await assert.rejects(sample.propose("messenger.send", { ...recipient, chatType: "max", text: "Нет" }), /изменился/);
  await sample.propose("messenger.send", { ...recipient, text: "Проверка смены контакта" });
  writeFileSync(join(workspace, "renamed"), "");
  assert.match(await sample.click("approve"), /Не выполнено/);
  assert.deepEqual(sample.mail, []);
  rmSync(join(workspace, "renamed"));
  sample.db.close();
  assert.deepEqual(Object.keys(actions).sort(), Object.keys(intents).sort(), "Каждое действие должно иметь сценарий");
  assert.deepEqual(Object.keys(views).sort(), availableViews.sort(), "Каждое чтение должно иметь сценарий");

  for (const [kind, testCase] of Object.entries(actions)) {
    await report("ДЕЙСТВИЯ", kind, testCase.how, () => checkAction(kind, testCase));
  }
  for (const [view, testCase] of Object.entries(views)) {
    await report("ЧТЕНИЯ", view, testCase.how, () => checkView(view, testCase));
  }
} finally {
  bridge.kill();
  rmSync(workspace, { recursive: true, force: true });
}

let section = "";
for (const { section: current, name, how, ok, error } of results) {
  if (current !== section) {
    section = current;
    console.log(section === "ДЕЙСТВИЯ"
      ? "\nДЕЙСТВИЯ: карточка → Подтвердить → эффект. Повторный клик, «Пропустить» и клик чужого дают 0."
      : "\nЧТЕНИЯ: один вызов pilot_read, ответ содержит ожидаемые поля.");
  }
  console.log(`${ok ? "OK  " : "FAIL"} ${name.padEnd(20)} ${how}${ok ? "" : `\n     ${error}`}`);
}
const failed = results.filter(({ ok }) => !ok).length;
console.log(`\n${results.length - failed} из ${results.length} проверок пройдено.`);
process.exitCode = failed ? 1 : 0;
