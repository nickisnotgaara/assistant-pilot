import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pilotChat } from "../voice-pilot/approval-plugin/chat.mjs";
import { openPairing } from "../voice-pilot/approval-plugin/messengers.mjs";

function fixture(t, sendFailure = false, reads = {}, actions = {}, pair) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const executed = [];
  const replies = [];
  const chat = pilotChat({
    db, owner: "11", pair,
    actions: {
      ...actions,
      "singularity.create": {
        available: () => true,
        execute: async (data) => { executed.push(data); return { reference: "T-receipt" }; },
      },
    },
    reads,
    send: async (text, buttons) => {
      sent.push({ text, buttons });
      if (sendFailure) throw Error("offline");
      return { messageId: "21", chatId: "11" };
    },
  });
  const callback = (data, overrides) => chat.callback({
    channel: "telegram", accountId: "default", senderId: "11", conversationId: "11",
    isGroup: false, auth: { isAuthorizedSender: true },
    callback: { chatId: "11", messageId: 21, payload: data.replace(/^pflip:/, "") },
    respond: { reply: async ({ text }) => replies.push(text), clearButtons: async () => {} },
    ...overrides,
  });
  return { chat, sent, executed, replies, callback };
}

const task = { projectId: "P-test", title: "Ask for the quote", due: "2026-12-11T10:00:00+03:00" };

test("account management only opens from the owner's private menu, never via a model action", async t => {
  const messages = [];
  const pair = () => openPairing("11", { PILOT_PAIRING_ORIGIN: "https://pilot.example.org", TELEGRAM_BOT_TOKEN: "test" },
    async (_, { body }) => {
      messages.push(JSON.parse(body));
      return Response.json({ ok: true, result: { chat: { id: 11 } } });
    });
  const { chat, sent, callback } = fixture(t, false, {}, {}, pair);
  await chat.read("menu");
  const button = sent[0].buttons.flat().find(b => b.text === "Мессенджеры").callback_data;
  await callback(button, { senderId: "22" });
  await callback(button, { isGroup: true });
  await callback(button, { auth: { isAuthorizedSender: false } });
  await assert.rejects(chat.read("accounts"), /Unknown view/);
  assert.equal(messages.length, 0);
  await callback(button);
  assert.equal(messages[0].chat_id, "11");
  assert.equal(messages[0].reply_markup.inline_keyboard[0][0].web_app.url, "https://pilot.example.org/messengers");
  const member = fixture(t);
  await member.chat.read("menu");
  assert.ok(!member.sent[0].buttons.flat().some(b => b.callback_data === button));
  await member.callback(button);
  assert.equal(messages.length, 1);
});

test("preview identifies exact task and only its owner button triggers the provider", async (t) => {
  const { chat, sent, executed, replies, callback } = fixture(t);
  const result = await chat.propose("singularity.create", task);
  assert.match(result.content[0].text, /pending/);
  assert.equal(sent.length, 1);
  for (const value of Object.values(task)) assert.ok(sent[0].text.includes(value));
  const button = sent[0].buttons[0][0].callback_data;
  assert.equal(result.content[0].text.includes(button), false);
  assert.deepEqual(executed, []);
  await callback(button, { senderId: "22" });
  await callback(button, { isGroup: true });
  await callback(button, { auth: { isAuthorizedSender: false } });
  assert.deepEqual(executed, []);
  await callback(button);
  await callback(button);
  assert.deepEqual(executed, [task]);
  assert.match(replies.at(-1), /T-receipt/);
});

test("a preview that failed to deliver never grants permission", async (t) => {
  const { chat, sent, executed, callback } = fixture(t, true);
  await assert.rejects(chat.propose("singularity.create", task), /Nothing changed/);
  await callback(sent[0].buttons[0][0].callback_data);
  assert.deepEqual(executed, []);
});

test("the owner can recover a pending card from the menu without renewing or repeating it", async t => {
  const { chat, sent, executed, callback } = fixture(t);
  await chat.propose("singularity.create", task);
  await chat.read("menu");
  const pending = sent.at(-1).buttons.flat().find(b => b.text === "На подтверждение").callback_data;
  await callback(pending, { senderId: "22" });
  assert.equal(sent.length, 2);
  await callback(pending);
  assert.deepEqual(sent.at(-1), sent[0]);
  assert.equal(executed.length, 0);
  await callback(sent.at(-1).buttons[0][0].callback_data);
  await callback(sent[0].buttons[0][0].callback_data);
  assert.equal(executed.length, 1);
  await callback(pending);
  assert.match(sent.at(-1).text, /нет/i);
});

test("service shortcuts work without a model and one offline inbox does not hide the other", async t => {
  const { chat, sent, callback } = fixture(t, false, {
    gmail: async () => { throw Error("offline"); },
    mailru: async () => ({ items: [{ subject: "Договор от продавца" }] }),
    amo: async () => ({ items: [{ title: "Квартира 17" }] }),
    drive: async () => ({ items: [{ name: "Смета на ремонт" }] }),
    portfolio: () => [{ object: "Объект А", budget: { paidKopecks: 75000, remainingBudgetKopecks: null }, payments: [] }],
  });
  await chat.read("menu");
  for (const [title, expected] of [["Почта", /Gmail.*недоступ.*Договор от продавца/is], ["amoCRM", /Квартира 17/],
    ["Google Диск", /Смета на ремонт/], ["Финансы", /Объект А.*750 ₽/s]]) {
    const button = sent[0].buttons.flat().find(b => b.text === title);
    const result = await callback(button.callback_data);
    assert.equal(result.submitText, undefined);
    assert.match(sent.at(-1).text, expected);
  }
});

test("channel buttons show recent CRM activity without passing through old conversation history", async (t) => {
  const { callback, sent, chat } = fixture(t, false, {
    inbox: async ({ chatType }) => ({
      items: [], addressChanged: true, unavailable: [],
      crmEvents: [{ chatType, date: "2026-12-12T12:54:39Z", contact: "Сергей", url: "https://example.amocrm.ru/leads/detail/12" }],
    }),
  });
  await chat.read("menu");
  const button = sent[0].buttons.flat().find((b) => b.text === "Telegram");
  await callback(button.callback_data, { senderId: "22" });
  assert.equal(sent.length, 1);
  await callback(button.callback_data);
  assert.match(sent[1].text, /Telegram.*12\.12.*15:54.*Сергей/s);
  assert.match(sent[1].text, /без текста/i);
  assert.match(sent[1].text, /https:\/\/example.amocrm.ru\/leads\/detail\/12/);
  assert.doesNotMatch(sent[1].text, /неотвечен|WhatsApp/);
});

test("a fresh message keeps earlier activity visible, without duplicating its own CRM event", async t => {
  const { callback, sent } = fixture(t, false, {
    inbox: async () => ({
      webhookReady: true, unavailable: [],
      items: [{ date: "2026-12-12T15:22:49Z", sender: "Олег", text: "Документы готовы" }],
      crmEvents: [
        { date: "2026-12-12T15:22:49Z", contact: "Олег", matchedInJournal: true },
        { date: "2026-12-12T12:54:39Z", contact: "Андрей", matchedInJournal: false },
      ],
    }),
  });
  await callback("pflip:inbox:telegram");
  assert.equal(sent[0].text.match(/Олег/g).length, 1);
  assert.match(sent[0].text, /Документы готовы.*без текста.*Андрей/s);
});

test("a changed tunnel prompts once per approved connection and never switches by itself", async (t) => {
  let changes = 0;
  const { chat, sent, callback } = fixture(t, false, {
    wazzup: async () => ({ addressChanged: true, receiverReady: true }),
  }, {
    "wazzup.connect": { available: () => true, execute: () => ({ reference: String(++changes) }) },
  });
  await chat.checkReceiver();
  assert.equal(sent.length, 0);
  await chat.propose("wazzup.connect", {});
  await callback(sent[0].buttons[0][0].callback_data);
  await Promise.all([chat.checkReceiver(), chat.checkReceiver()]);
  await chat.checkReceiver();
  assert.equal(changes, 1);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /адрес/i);
  await callback(sent[1].buttons[0][0].callback_data);
  assert.equal(sent[2].buttons[0][0].text, "Подтвердить");
  assert.equal(changes, 1);
});

test("unsupported actions and misleading dates never get a confirmation button", async (t) => {
  const { chat, sent } = fixture(t);
  await assert.rejects(chat.propose("calendar.create", {}), /unavailable/);
  await assert.rejects(chat.propose("singularity.create", { ...task, due: "2026-02-31T10:00:00+03:00" }), /date/);
  assert.deepEqual(sent, []);
});
