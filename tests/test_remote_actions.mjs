import assert from "node:assert/strict";
import test from "node:test";
import { remoteActions, remoteReads } from "../voice-pilot/approval-plugin/remote.mjs";

const channelId = "3d1bac14-e89b-4a64-b4a2-c32b666af83d";
const route = { channelId, chatType: "telegram", chatId: "150034" };
const spareRoute = {
  channelId: "b9b663de-9847-4331-945d-aac2c27ca375", chatType: "whatsapp", chatId: "19999999999",
};
const env = {
  SINGULARITY_TOKEN: "singularity-test",
  GOOGLE_ACCESS_TOKEN: "google-test",
  AMOCRM_SUBDOMAIN: "pilot-test",
  AMOCRM_ACCESS_TOKEN: "amo-test",
  AMOCRM_ALLOWED_ROUTES: JSON.stringify([{ pipelineId: 10, statusId: 20 }, { pipelineId: 10, statusId: 21 }]),
  WAZZUP_API_KEY: "wazzup-test",
  WAZZUP_ALLOWED_ROUTES: JSON.stringify([route, spareRoute]),
};
const start = "2026-12-17T11:05:00+05:00";
const end = "2026-12-17T11:35:00+05:00";
const oldStart = "2026-12-17T04:00:00Z";
const move = { calendarId: "staff@example.test", eventId: "existing_1", title: "Meet", start, end, expectedStart: oldStart };
const stale = { code: "STALE" };

function mock(...answers) {
  const calls = [];
  const fetch = async (url, init) => {
    const { method, headers, redirect, body } = init;
    const call = { url: new URL(url), method, headers: new Headers(headers), redirect, body: body && JSON.parse(body) };
    calls.push(call);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    const value = typeof next === "function" ? next(call) : next;
    return value instanceof Response ? value : Response.json(value ?? { unexpectedCall: true });
  };
  return { calls, fetch, actions: remoteActions({ env, fetch }) };
}

test("credentials and required allowlists fail closed without a request", async () => {
  const { calls, fetch } = mock();
  const actions = remoteActions({ env: {}, fetch });
  assert.ok(Object.values(actions).every((action) => !action.available()));
  for (const action of Object.values(actions)) await assert.rejects(action.execute({}, "approval-1"), /not configured/);
  assert.equal(remoteActions({ env: { ...env, AMOCRM_SUBDOMAIN: "pilot.test@external.test" }, fetch })["amo.create"].available(), false);
  for (const name of ["WAZZUP_ALLOWED_ROUTES", "AMOCRM_ALLOWED_ROUTES"]) {
    const malformed = remoteActions({ env: { ...env, [name]: "[{}]" }, fetch });
    assert.equal(malformed[name.startsWith("WAZZUP") ? "wazzup.send" : "amo.note"].available(), false);
  }
  assert.equal(calls.length, 0);
});

test("Singularity create schedules the exact instant and records the approval as externalId", async () => {
  const answer = (call) => ({
    id: "T-task", title: call.body.title, projectId: call.body.projectId, start: "2026-12-17T06:05:00.000Z", useTime: true,
  });
  const { calls, actions } = mock(answer, answer, answer);
  const create = actions["singularity.create"];
  const data = { projectId: "P-main", title: "Call", due: "2026-12-17T11:05+05:00", source: 'Telegram "owner"' };
  assert.equal(create.available(), true);
  assert.deepEqual(await create.execute(data, "approval-1"), { reference: "T-task" });
  assert.deepEqual(await create.execute(data, "approval-1"), { reference: "T-task" });
  await create.execute(data, "approval-2");
  const [first, repeat, other] = calls;
  assert.equal(first.url.href, "https://api.singularity-app.com/v2/task");
  assert.equal(first.method, "POST");
  assert.equal(first.headers.get("Authorization"), "Bearer singularity-test");
  assert.equal(first.redirect, "error");
  assert.deepEqual(first.body, {
    projectId: "P-main", title: "Call", start, useTime: true, externalId: first.body.externalId,
    note: '[{"insert":"Source: Telegram \\"owner\\"\\n"}]',
  });
  assert.match(first.body.externalId, /^voice-pilot-[0-9a-f]{64}$/);
  assert.equal(first.body.externalId, repeat.body.externalId);
  assert.notEqual(first.body.externalId, other.body.externalId);
});

test("Singularity update checks the task again and writes only the approved change", async () => {
  const data = { taskId: "T-task", title: "Call", expectedDue: oldStart, due: start };
  const current = { id: data.taskId, checked: 0, start: "2026-12-17T09:00:00+05:00" };
  const { calls, actions } = mock(current, { id: current.id, title: data.title, start, useTime: true });
  assert.deepEqual(await actions["singularity.update"].execute(data), { reference: "T-task" });
  assert.deepEqual(calls.map((call) => [call.method, call.url.pathname, call.body]), [
    ["GET", "/v2/task/T-task", undefined], ["PATCH", "/v2/task/T-task", { title: "Call", start, useTime: true }],
  ]);
  const changed = mock({ ...current, start });
  await assert.rejects(changed.actions["singularity.update"].execute(data), stale);
  assert.deepEqual(changed.calls.map((call) => call.method), ["GET"]);
});

test("Singularity complete checks title and numeric checked status", async () => {
  const data = { taskId: "T-task", title: "Call" };
  const task = { id: data.taskId, title: data.title, checked: 0 };
  const { actions, calls } = mock(task, { ...task, checked: 1 });
  assert.deepEqual(await actions["singularity.complete"].execute(data), { reference: "T-task" });
  assert.deepEqual(calls[1].body, { checked: 1 });
  assert.equal(calls[1].method, "PATCH");
  const alreadyDone = mock({ ...task, checked: 1 });
  assert.deepEqual(await alreadyDone.actions["singularity.complete"].execute(data), { reference: "T-task" });
  assert.equal(alreadyDone.calls.length, 1);
  const cancelled = mock({ ...task, checked: 2 });
  await assert.rejects(cancelled.actions["singularity.complete"].execute(data), stale);
  assert.equal(cancelled.calls.length, 1);
  const lostWrite = mock(task, { ...task, checked: 0 });
  await assert.rejects(lostWrite.actions["singularity.complete"].execute(data), /did not confirm/);
  assert.equal(lostWrite.calls.length, 2);
});

test("Calendar create sends a deterministic event ID, without invitations", async () => {
  const { calls, actions } = mock(({ body }) => ({ ...body, htmlLink: "https://www.google.com/calendar/event?eid=x" }));
  const { reference, url } = await actions["calendar.create"].execute({
    calendarId: move.calendarId, title: move.title, start, end, source: "ledger <note>",
  }, "approval-1");
  assert.match(reference, /^[0-9a-v]{64}$/);
  assert.equal(url, "https://www.google.com/calendar/event?eid=x");
  const [call] = calls;
  assert.equal(call.url.href, "https://www.googleapis.com/calendar/v3/calendars/staff%40example.test/events?sendUpdates=none");
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, { id: reference, summary: "Meet", start: { dateTime: start }, end: { dateTime: end }, description: "ledger &lt;note&gt;" });
});

test("Calendar update uses a late check and sends the returned If-Match ETag", async () => {
  const current = { id: move.eventId, etag: '"event-v2"', start: { dateTime: oldStart }, status: "confirmed" };
  const { actions, calls } = mock(current, ({ body }) => ({ ...body, id: move.eventId, htmlLink: "https://not-calendar.test/link" }));
  assert.deepEqual(await actions["calendar.update"].execute(move), { reference: move.eventId });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[1].method, "PATCH");
  assert.equal(calls[1].url.pathname, "/calendar/v3/calendars/staff%40example.test/events/existing_1");
  assert.equal(calls[1].headers.get("If-Match"), '"event-v2"');
  assert.deepEqual(calls[1].body, { summary: "Meet", start: { dateTime: start }, end: { dateTime: end } });
  for (const event of [{ ...current, start: { dateTime: start } }, { ...current, recurrence: ["RRULE:FREQ=DAILY"] }]) {
    const changed = mock(event);
    await assert.rejects(changed.actions["calendar.update"].execute(move), stale);
    assert.deepEqual(changed.calls.map((call) => call.method), ["GET"]);
  }
  const raced = mock(current, Response.json({ error: "late write" }, { status: 412 }));
  await assert.rejects(raced.actions["calendar.update"].execute(move), stale);
  assert.deepEqual(raced.calls.map((call) => call.method), ["GET", "PATCH"]);
  const missingEtag = mock({ ...current, etag: undefined });
  await assert.rejects(missingEtag.actions["calendar.update"].execute(move), /ETag/);
  assert.equal(missingEtag.calls.length, 1);
});

const pipelines = { _embedded: { pipelines: [{ id: 10, is_archive: false, _embedded: { statuses: [
  { id: 20, pipeline_id: 10, type: 0 }, { id: 21, pipeline_id: 10, type: 0 },
] } }] } };
const lead = { id: 123, name: "Lead", pipeline_id: 10, status_id: 20, is_deleted: false };
const leadLink = "https://pilot-test.amocrm.ru/leads/detail/123";

test("amoCRM checks the destination against the configured and live routes before creating", async () => {
  const { calls, actions } = mock(pipelines, { _embedded: { leads: [{ id: lead.id }] } });
  assert.deepEqual(await actions["amo.create"].execute({ title: "Lead", pipelineId: 10, statusId: 20 }), {
    reference: "123", url: leadLink,
  });
  assert.deepEqual(calls.map((call) => [call.method, call.url.pathname, call.body]), [
    ["GET", "/api/v4/leads/pipelines", undefined],
    ["POST", "/api/v4/leads", [{ name: "Lead", pipeline_id: 10, status_id: 20 }]],
  ]);
  const unconfigured = mock();
  await assert.rejects(unconfigured.actions["amo.create"].execute({ title: "Lead", pipelineId: 11, statusId: 20 }), /not an allowed route/);
  assert.equal(unconfigured.calls.length, 0);
  const wrongPipeline = mock({ _embedded: { pipelines: [{ id: 10, is_archive: false, _embedded: { statuses: [
    { id: 20, pipeline_id: 90, type: 0 },
  ] } }] } });
  await assert.rejects(wrongPipeline.actions["amo.create"].execute({ title: "Lead", pipelineId: 10, statusId: 20 }), /not an active pipeline/);
  assert.equal(wrongPipeline.calls.length, 1);
});

test("amoCRM move rejects a late stage change and PATCHes one lead when current", async () => {
  const data = { leadId: lead.id, pipelineId: 10, statusId: 21, expectedPipelineId: 10, expectedStatusId: 20 };
  const { calls, actions } = mock(pipelines, lead, { id: lead.id, updated_at: 177777 });
  assert.deepEqual(await actions["amo.move"].execute(data), { reference: "123", url: leadLink });
  assert.deepEqual(calls.slice(1).map((call) => [call.method, call.url.pathname, call.body]), [
    ["GET", "/api/v4/leads/123", undefined], ["PATCH", "/api/v4/leads/123", { pipeline_id: 10, status_id: 21 }],
  ]);
  const changed = mock(pipelines, { ...lead, status_id: 21 });
  await assert.rejects(changed.actions["amo.move"].execute(data), stale);
  assert.deepEqual(changed.calls.map((call) => call.method), ["GET", "GET"]);
});

test("amoCRM notes preserve plain text and return the note ID, not the lead ID", async () => {
  const { calls, actions } = mock(pipelines, lead, { _embedded: { notes: [{ id: 456, entity_id: lead.id }] } });
  assert.deepEqual(await actions["amo.note"].execute({ leadId: lead.id, text: "Call tomorrow." }), { reference: "456", url: leadLink });
  assert.equal(calls[2].url.pathname, "/api/v4/leads/123/notes");
  assert.equal(calls[2].method, "POST");
  assert.deepEqual(calls[2].body, [{ note_type: "common", params: { text: "Call tomorrow." } }]);
  const changed = mock(pipelines, { ...lead, pipeline_id: 200 });
  await assert.rejects(changed.actions["amo.note"].execute({ leadId: lead.id, text: "Not my pipeline" }), /not an allowed route/);
  assert.deepEqual(changed.calls.map((call) => call.method), ["GET", "GET"]);
});

test("Wazzup sends only a text message to the exact allowed tuple", async () => {
  const { calls, actions } = mock(Response.json({ messageId: "message-1", chatId: route.chatId }, { status: 201 }));
  const send = actions["wazzup.send"];
  assert.deepEqual(await send.execute({ ...route, text: "On my way", url: "https://not-wazzup.test/" }, "approval-1"),
    { reference: "message-1" });
  const [call] = calls;
  assert.equal(call.method, "POST");
  assert.equal(call.url.href, "https://api.wazzup24.com/v3/message");
  assert.equal(call.headers.get("Authorization"), "Bearer wazzup-test");
  assert.match(call.body.crmMessageId, /^[a-f0-9]{64}$/);
  assert.deepEqual(call.body, { ...route, text: "On my way", crmMessageId: call.body.crmMessageId });
  await assert.rejects(send.execute({ ...route, channelId: spareRoute.channelId, text: "Wrong channel" }, "approval-2"), /not allowed/);
  await assert.rejects(send.execute({ ...route, chatId: spareRoute.chatId, text: "Wrong chat" }, "approval-3"), /not allowed/);
  await assert.rejects(send.execute({ ...route, text: "@template: secret" }, "approval-4"), /templates are not supported/);
  assert.equal(calls.length, 1);
});

test("Gmail archive only removes INBOX and confirms the real message id", async () => {
  const { calls, actions } = mock({ id: "mail-1", labelIds: ["IMPORTANT"] });
  assert.deepEqual(await actions["gmail.archive"].execute({ messageId: "mail-1" }), { reference: "mail-1" });
  const [call] = calls;
  assert.equal(call.method, "POST");
  assert.equal(call.url.href, "https://gmail.googleapis.com/gmail/v1/users/me/messages/mail-1/modify");
  assert.deepEqual(call.body, { removeLabelIds: ["INBOX"] });
  const unarchived = mock({ id: "mail-1", labelIds: ["INBOX"] });
  await assert.rejects(unarchived.actions["gmail.archive"].execute({ messageId: "mail-1" }), /did not confirm/);
});

test("Drive moves one file, only from its late-checked parent to a known folder", async () => {
  const data = { fileId: "file1", fromFolderId: "before", toFolderId: "after" };
  const folder = { id: "after", mimeType: "application/vnd.google-apps.folder", trashed: false };
  const file = { id: "file1", parents: ["before"], mimeType: "application/pdf", trashed: false };
  const { calls, actions } = mock(folder, Response.json(file, { headers: { ETag: '"file-v2"' } }), {
    ...file, parents: ["after"], webViewLink: "https://drive.google.com/open?id=file1",
  });
  assert.deepEqual(await actions["drive.move"].execute(data), { reference: "file1", url: "https://drive.google.com/open?id=file1" });
  assert.deepEqual(calls.map((call) => [call.method, call.url.pathname]), [
    ["GET", "/drive/v3/files/after"], ["GET", "/drive/v3/files/file1"], ["PATCH", "/drive/v3/files/file1"],
  ]);
  assert.equal(calls[2].headers.get("If-Match"), '"file-v2"');
  assert.equal(calls[2].url.searchParams.get("addParents"), "after");
  assert.equal(calls[2].url.searchParams.get("removeParents"), "before");
  assert.deepEqual(calls[2].body, {});
  const changed = mock(folder, { ...file, parents: ["elsewhere"] });
  await assert.rejects(changed.actions["drive.move"].execute(data), stale);
  assert.deepEqual(changed.calls.map((call) => call.method), ["GET", "GET"]);
  const crossDrive = mock({ ...folder, driveId: "shared" }, file);
  await assert.rejects(crossDrive.actions["drive.move"].execute(data), /same drive/);
  assert.deepEqual(crossDrive.calls.map((call) => call.method), ["GET", "GET"]);
});

test("network and malformed responses never trigger a write retry or expose provider errors", async () => {
  const attempts = [
    [new Error("Bearer wazzup-test"), /network request failed.*outcome is unknown/],
    [Response.json({ error: "Bearer wazzup-test" }, { status: 503 }), /HTTP 503.*outcome is unknown/],
    [new Response("Bearer wazzup-test", { status: 201 }), /invalid JSON.*outcome is unknown/],
    [Response.json({ chatId: route.chatId }, { status: 201 }), /did not confirm/],
  ];
  for (const [error, message] of attempts) {
    const { calls, actions } = mock(error);
    await assert.rejects(actions["wazzup.send"].execute({ ...route, text: "Sent once" }, "approval-1"), (err) => {
      assert.match(err.message, message);
      assert.doesNotMatch(String(err.stack), /wazzup-test/);
      assert.equal(err.cause, undefined);
      return true;
    });
    assert.deepEqual(calls.map((call) => call.method), ["POST"]);
  }
});

test("invalid times and path IDs stop before any provider request", async () => {
  const { calls, actions } = mock();
  await assert.rejects(actions["calendar.update"].execute({ ...move, start: "2026-02-30T11:05+05:00" }), /Invalid start/);
  await assert.rejects(actions["calendar.update"].execute({ ...move, eventId: ".." }), /Invalid eventId/);
  await assert.rejects(actions["gmail.archive"].execute({ messageId: "abc\n" }), /Invalid messageId/);
  await assert.rejects(actions["drive.move"].execute({ fileId: "file", fromFolderId: "from", toFolderId: "one,two" }), /Invalid toFolderId/);
  assert.equal(calls.length, 0);
});

test("remote reads use bounded GET requests and return IDs for approval proposals", async () => {
  const event = { id: "meet", summary: "Meet", start: { dateTime: start }, etag: '"etag"' };
  const mail = { id: "mail-1", threadId: "thread-1" };
  const file = { id: "file", name: "O'Brien", parents: ["before"] };
  const { calls, fetch } = mock(
    { items: [event], nextPageToken: "next" }, event,
    { messages: [mail] }, { ...mail, labelIds: ["INBOX"] },
    { files: [file] }, file, { _embedded: { leads: [lead] } }, pipelines, new Response(null, { status: 204 }),
  );
  const reads = remoteReads({ env: { ...env, GOOGLE_CALENDAR_ID: "work@example.test" }, fetch });
  assert.deepEqual(await reads.calendar({ start, end }), { items: [event], nextPageToken: "next" });
  assert.deepEqual(await reads.calendar({ eventId: "meet" }), event);
  assert.deepEqual(await reads.gmail({ query: "label:inbox & literal" }), { items: [mail] });
  assert.deepEqual(await reads.gmail({ messageId: "mail-1" }), { ...mail, labelIds: ["INBOX"] });
  assert.deepEqual(await reads.drive({ folderId: "before", query: "O'Brien\\job" }), { items: [file] });
  assert.deepEqual(await reads.drive({ fileId: "file" }), file);
  assert.deepEqual(await reads.amo({ query: "Lead" }), { items: [{ id: 123, title: "Lead", pipelineId: 10, statusId: 20 }] });
  assert.deepEqual((await reads.amo({ pipelines: true })).items[0].statuses.map((s) => s.id), [20, 21]);
  assert.deepEqual(await reads.amo({ query: "No match" }), { items: [] });
  assert.ok(calls.every(({ method, body }) => method === "GET" && body === undefined));
  assert.equal(calls[0].url.pathname, "/calendar/v3/calendars/work%40example.test/events");
  assert.equal(calls[0].url.searchParams.get("timeMin"), start);
  assert.equal(calls[2].url.searchParams.get("q"), "label:inbox & literal");
  assert.equal(calls[2].url.searchParams.has("literal"), false);
  assert.equal(calls[3].url.searchParams.get("format"), "metadata");
  assert.deepEqual(calls[3].url.searchParams.getAll("metadataHeaders"), ["From", "To", "Subject", "Date"]);
  assert.equal(calls[4].url.searchParams.get("q"), "trashed = false and 'before' in parents and name contains 'O\\'Brien\\\\job'");
});
