import assert from "node:assert/strict";
import { test } from "node:test";
import { sendNotices } from "../voice-pilot/approval-plugin/notices.mjs";
import { Approvals } from "../voice-pilot/approval-plugin/approvals.mjs";
import { DatabaseSync } from "node:sqlite";

test("an approved reminder and the Moscow digest each notify the owner once", async () => {
  const approvals = new Approvals(new DatabaseSync(":memory:"));
  const replies = [];
  const schedule = { enabled: false, hour: 8, minute: 0 };
  const reads = {
    schedule: () => schedule,
    digest: () => ({
      schedule, period: "morning", soon: [], unanswered: [], payments: [],
      questions: { items: [], counts: { open: 0 }, objects: {}, news: [], changes: [] },
      overdue: [{ kind: "reminder", id: "r", objectId: "test", title: "Запросить акт", due: "2026-12-10T08:00:00+03:00" }],
    }),
  };
  const tick = () => sendNotices({
    reads, now: Date.parse("2026-12-10T05:15:00Z"),
    deliver: (key, send) => approvals.deliverNotice(key, send),
    send: async (message) => ({ messageId: replies.push(message) }),
  });
  await tick();
  assert.deepEqual(replies, ["Напоминание · test\n• Запросить акт · 2026-12-10T08:00:00+03:00"]);
  schedule.enabled = true;
  await tick();
  await tick();
  assert.equal(replies.length, 2);
  assert.match(replies[1], /Недвижимость · 10.12, четверг · Утро · МСК/);
});

test("failed delivery remains due; a successful retry survives concurrent ticks and restart", async () => {
  const db = new DatabaseSync(":memory:");
  const broker = new Approvals(db);
  await assert.rejects(broker.deliverNotice("reminder:a", async () => { throw Error("offline"); }));
  let sent = 0;
  const send = async () => ({ messageId: ++sent });
  await Promise.all([broker.deliverNotice("reminder:a", send), broker.deliverNotice("reminder:a", send)]);
  await new Approvals(db).deliverNotice("reminder:a", send);
  assert.equal(sent, 1);
  db.close();
});
