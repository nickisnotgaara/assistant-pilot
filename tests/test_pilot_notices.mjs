import assert from "node:assert/strict";
import { test } from "node:test";
import { sendNotices } from "../voice-pilot/approval-plugin/notices.mjs";

test("an approved reminder and the Moscow digest each notify the owner once", async () => {
  const receipts = new Set();
  const replies = [];
  const schedule = { enabled: false, hour: 8, minute: 0 };
  const reads = {
    digest: () => ({
      schedule, soon: [], unanswered: [],
      overdue: [{ kind: "reminder", id: "r", objectId: "test", title: "Запросить акт", due: "2026-12-10T08:00:00+03:00" }],
    }),
  };
  const tick = () => sendNotices({
    reads, now: Date.parse("2026-12-10T05:15:00Z"),
    claim: (key) => !receipts.has(key) && Boolean(receipts.add(key)),
    send: async (message) => replies.push(message),
  });
  await tick();
  assert.deepEqual(replies, ["Напоминание · test\n• Запросить акт · 2026-12-10T08:00:00+03:00"]);
  schedule.enabled = true;
  await tick();
  await tick();
  assert.equal(replies.length, 2);
  assert.match(replies[1], /Сводка за 2026-12-10/);
});
