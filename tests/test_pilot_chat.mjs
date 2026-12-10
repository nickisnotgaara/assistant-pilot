import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pilotChat } from "../voice-pilot/approval-plugin/chat.mjs";

function fixture(t, sendFailure = false) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const executed = [];
  const replies = [];
  const chat = pilotChat({
    db, owner: "11",
    actions: {
      "singularity.create": {
        available: () => true,
        execute: async (data) => { executed.push(data); return { reference: "T-receipt" }; },
      },
    },
    reads: {},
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

test("unsupported actions and misleading dates never get a confirmation button", async (t) => {
  const { chat, sent } = fixture(t);
  await assert.rejects(chat.propose("calendar.create", {}), /unavailable/);
  await assert.rejects(chat.propose("singularity.create", { ...task, due: "2026-02-31T10:00:00+03:00" }), /date/);
  assert.deepEqual(sent, []);
});
