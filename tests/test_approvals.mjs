import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Approvals } from "../voice-pilot/approval-plugin/approvals.mjs";

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let time = 10;
  const approvals = new Approvals(db, { now: () => time, ttlMs: 100 });
  const task = { title: "Запросить смету", due: "2026-12-15T10:00:00+03:00" };
  const staged = approvals.stage("11", "test.task", task, "Task: Запросить смету");
  const press = (changes = {}) => ({
    owner: "11", id: staged.id, messageId: "42", choice: "approve", ...changes,
  });
  return { approvals, db, task, staged, press, expire: () => { time += 101; } };
}

test("only the owner can approve the action on the delivered preview", async (t) => {
  const { approvals, task, staged, press } = setup(t);
  const calls = [];
  const perform = (...args) => { calls.push(args); return { reference: "TASK-1" }; };
  assert.equal((await approvals.decide(press(), perform)).status, "unpublished");
  assert.equal(approvals.publish(staged.id, "42"), true);
  assert.equal((await approvals.decide(press({ owner: "22" }), perform)).status, "not_found");
  assert.equal((await approvals.decide(press({ messageId: "43" }), perform)).status, "not_found");
  assert.deepEqual(calls, []);
  task.title = "Do not substitute text after preview";
  const result = await approvals.decide(press(), perform);
  assert.equal(result.status, "done");
  assert.equal(result.result.reference, "TASK-1");
  assert.deepEqual(calls, [["test.task", { title: "Запросить смету", due: task.due }, staged.id]]);
});

test("cancel, edit and expired proposals do not execute", async (t) => {
  const { approvals, task, staged, press, expire } = setup(t);
  approvals.publish(staged.id, "42");
  const never = () => assert.fail("provider must not be called");
  assert.equal((await approvals.decide(press({ choice: "edit" }), never)).status, "cancelled");
  assert.equal((await approvals.decide(press(), never)).status, "cancelled");
  const next = approvals.stage("11", "test.task", task, "Task: Запросить смету");
  approvals.publish(next.id, "43");
  expire();
  assert.equal((await approvals.decide(press({ id: next.id, messageId: "43" }), never)).status, "expired");
});

test("a second click cannot execute during the first click or after reopening the store", async (t) => {
  const { approvals, db, task, staged, press } = setup(t);
  assert.equal(approvals.stage("11", "test.task", task, "Task").id, staged.id);
  approvals.publish(staged.id, "42");
  let finish;
  const provider = new Promise((resolve) => { finish = resolve; });
  const first = approvals.decide(press(), () => provider);
  const reopened = new Approvals(db, { now: () => 10 });
  const never = () => assert.fail("provider must not be called twice");
  assert.equal((await reopened.decide(press(), never)).status, "executing");
  finish({ reference: "TASK-2" });
  await first;
  assert.deepEqual(await reopened.decide(press(), never), { status: "done", result: { reference: "TASK-2" } });
});

test("an ambiguous provider failure is not retried", async (t) => {
  const { approvals, task, staged, press } = setup(t);
  approvals.publish(staged.id, "42");
  assert.equal((await approvals.decide(press(), () => { throw Error("timeout"); })).status, "uncertain");
  const repeated = approvals.stage("11", "test.task", task, "Task");
  assert.equal(repeated.status, "uncertain");
  assert.equal(repeated.id, staged.id);
  assert.equal((await approvals.decide(press(), () => assert.fail("no retry"))).status, "uncertain");
});
