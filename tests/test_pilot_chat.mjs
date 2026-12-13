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
  assert.equal(sent[0].buttons.is_persistent, true);
  await chat.command("Все разделы");
  const button = sent.at(-1).buttons.flat().find(b => b.text === "Мессенджеры").callback_data;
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
  assert.ok(!member.sent[0].buttons.keyboard.flat().includes("Мессенджеры"));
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
  await chat.command("Все разделы");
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
  await chat.command("Все разделы");
  for (const [title, expected] of [["Почта", /Gmail.*недоступ.*Договор от продавца/is], ["amoCRM", /Квартира 17/],
    ["Google Диск", /Смета на ремонт/], ["Финансы", /Объект А.*750 ₽/s]]) {
    const button = sent[0].buttons.flat().find(b => b.text === title);
    const result = await callback(button.callback_data);
    assert.equal(result.submitText, undefined);
    assert.match(sent.at(-1).text, expected);
  }
});

test("keyboard routes channel names directly, without treating free text as a command", async t => {
  const { sent, chat } = fixture(t, false, {
    inbox: async ({ chatType }) => ({ direct: true, items: [
      { sender: "Сергей", text: chatType, date: "2026-12-12T12:54:39Z" },
    ], unavailable: [] }),
  });
  assert.equal(await chat.command("Прочитай Telegram"), false);
  for (const name of ["Telegram", "MAX", "WhatsApp"]) {
    assert.equal(await chat.command(name), true);
    assert.ok(sent.at(-1).text.endsWith("Сергей: " + name.toLowerCase()));
  }
});

test("Drive button proposes only the selected file and delivers it once to the requester", async t => {
  const delivered = [];
  const file = { id: "one", name: "Счета.pdf", mimeType: "application/pdf" };
  const { sent, chat, callback } = fixture(t, false, {
    drive: async () => ({ items: [file, { id: "two", name: "Фото", mimeType: "application/vnd.google-apps.folder" }] }),
  }, { "drive.file": {
    available: () => true,
    prepare: () => ({ label: file.name }),
    execute: async ({ fileId }, _id, recipient) => {
      delivered.push({ fileId, recipient });
      return { reference: "123" };
    },
  } });
  await chat.command("Google Диск");
  const buttons = sent[0].buttons.flat().filter(b => b.text.startsWith("Скачать"));
  assert.equal(buttons.length, 1);
  await callback(buttons[0].callback_data);
  assert.match(sent.at(-1).text, /Счета.pdf/);
  const approve = sent.at(-1).buttons[0][0].callback_data;
  await callback(approve, { senderId: "22" });
  assert.equal(delivered.length, 0);
  await callback(approve);
  await callback(approve);
  assert.deepEqual(delivered, [{ fileId: "one", recipient: "11" }]);
});

test("unsupported actions and misleading dates never get a confirmation button", async (t) => {
  const { chat, sent } = fixture(t);
  await assert.rejects(chat.propose("calendar.create", {}), /unavailable/);
  await assert.rejects(chat.propose("singularity.create", { ...task, due: "2026-02-31T10:00:00+03:00" }), /date/);
  assert.deepEqual(sent, []);
});
