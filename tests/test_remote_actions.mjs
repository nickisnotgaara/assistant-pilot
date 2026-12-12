import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { remoteActions, remoteReads } from "../voice-pilot/approval-plugin/remote.mjs";
import { driveZip } from "../voice-pilot/approval-plugin/zip.mjs";
import { overview } from "../voice-pilot/approval-plugin/overview.mjs";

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

test("Gmail reads the configured gog account without enabling Gmail writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-gog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "gog");
  writeFileSync(bin, `#!/bin/sh
test "$*" = "--account=owner@example.test --no-input --readonly --json gmail messages search --max=15 --page= -- in:inbox newer_than:7d" || exit 1
echo '{"messages":[{"id":"msg1","from":"sender@example.test","subject":"Invoice"}],"nextPageToken":"next"}'
`, { mode: 0o700 });
  const env = { PILOT_GOG_BIN: bin, PILOT_GOG_ACCOUNT: "owner@example.test" };
  const reads = remoteReads({ env });
  const result = await reads.gmail({ query: "in:inbox newer_than:7d" });
  assert.equal(result.items[0].subject, "Invoice");
  assert.equal(result.nextPageToken, "next");
  assert.equal(remoteActions({ env })["gmail.archive"].available(), false);
});

test("Drive lists and opens files through gog without enabling file moves", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-gog-drive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "gog");
  const file = { id: "file1", name: "Смета", webViewLink: "https://drive.google.com/open?id=file1" };
  writeFileSync(bin, `#!/bin/sh
case "$*" in
  "--account=owner@example.test --no-input --readonly --json drive ls --all --max=25 --page= --query=trashed = false and 'folder1' in parents and name contains 'Смета' --fields="*)
    echo '${JSON.stringify({ files: [file], nextPageToken: "next" })}';;
  "--account=owner@example.test --no-input --readonly --json drive get --fields="*" -- file1")
    echo '${JSON.stringify({ file })}';;
  *) exit 1;;
esac
`, { mode: 0o700 });
  const env = { PILOT_GOG_BIN: bin, PILOT_GOG_ACCOUNT: "owner@example.test" };
  const reads = remoteReads({ env });
  assert.deepEqual(await reads.drive({ folderId: "folder1", query: "Смета" }), { items: [file], nextPageToken: "next" });
  assert.deepEqual(await reads.drive({ fileId: "file1" }), file);
  assert.equal(remoteActions({ env })["drive.move"].available(), false);
});

test("Google Calendar, Gmail archive, Drive move, and Drive ZIP work through gog", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-gog-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "gog");
  const event = {
    id: "ev1", summary: "Meet", start: { dateTime: start }, end: { dateTime: end },
    status: "confirmed", etag: '"e1"', htmlLink: "https://calendar.google.com/event?eid=ev1",
  };
  const currentEvent = {
    ...event, id: "existing_1", start: { dateTime: oldStart }, end: { dateTime: "2026-12-17T04:30:00Z" },
  };
  const destFolder = { id: "after", name: "ИИ", mimeType: "application/vnd.google-apps.folder", trashed: false, webViewLink: "https://drive.google.com/drive/folders/after" };
  const beforeFile = { id: "file1", name: "Estimate.pdf", mimeType: "application/pdf", parents: ["before"], trashed: false };
  const movedFile = { ...beforeFile, parents: ["after"], webViewLink: "https://drive.google.com/open?id=file1" };
  writeFileSync(bin, `#!/bin/sh
case "$*" in
  *"--readonly --json api call calendar v3 events.list "*)
    echo '${JSON.stringify({ items: [event] })}';;
  *"--readonly --json api call calendar v3 events.get "*)
    echo '${JSON.stringify(currentEvent)}';;
  *"api call calendar v3 events.insert "*"--allow-write --body="*)
    for arg in "$@"; do case "$arg" in --body=*) echo "\${arg#--body=}";; esac; done;;
  *"api call calendar v3 events.patch "*"--allow-write --body="*)
    echo '${JSON.stringify({ ...event, id: "existing_1" })}';;
  *"api call gmail v1 users.messages.modify "*'--allow-write --body={"removeLabelIds":["INBOX"]}')
    echo '{"id":"msg1","labelIds":["IMPORTANT"]}';;
  *"api call drive v3 files.get "*'"fileId":"after"'*)
    echo '${JSON.stringify(destFolder)}';;
  *"api call drive v3 files.get "*'"fileId":"file1"'*)
    echo '${JSON.stringify(beforeFile)}';;
  *"api call drive v3 files.update "*'"addParents":"after","removeParents":"before"'*)
    echo '${JSON.stringify(movedFile)}';;
  *"drive get --fields="*" -- after")
    echo '${JSON.stringify({ file: destFolder })}';;
  *"drive inventory --parent=after --max=200")
    echo '{"items":[{"id":"file1","name":"Estimate.pdf","parentId":"after","mimeType":"application/pdf","size":9}],"truncated":false}';;
  *"drive download file1 "*)
    out=""
    for arg in "$@"; do
      case "$arg" in --out=*) out="\${arg#--out=}";; esac
    done
    mkdir -p "$(dirname "$out")"
    printf 'hello zip' > "$out"
    echo "{\\"path\\":\\"$out\\",\\"size\\":9}";;
  *)
    echo "unexpected gog call: $*" >&2
    exit 1;;
esac
`, { mode: 0o700 });
  const gogEnv = { PILOT_GOG_BIN: bin, PILOT_GOG_ACCOUNT: "owner@example.test", PILOT_GOOGLE_ACTIONS: "1", PATH: process.env.PATH };
  const sent = [];
  const actions = remoteActions({
    env: gogEnv,
    sendFile: async (zipPath, caption) => {
      assert.equal(existsSync(zipPath), true);
      assert.ok(statSync(zipPath).size > 0);
      sent.push({ name: basename(zipPath), caption });
      return "111";
    },
  });
  const reads = remoteReads({ env: gogEnv });
  assert.equal((await reads.calendar({ calendarId: "staff@example.test", start, end })).items[0].id, "ev1");
  assert.match((await actions["calendar.create"].execute({ calendarId: "staff@example.test", title: "Meet", start, end }, "app-1")).reference, /^[0-9a-f]{64}$/);
  assert.equal((await actions["calendar.update"].execute(move, "app-2")).reference, "existing_1");
  assert.equal((await actions["gmail.archive"].execute({ messageId: "msg1" }, "app-3")).reference, "msg1");
  assert.equal((await actions["drive.move"].execute({ fileId: "file1", fromFolderId: "before", toFolderId: "after" }, "app-4")).reference, "file1");
  const folder = { folderId: "after", title: "ИИ" };
  const { snapshot } = await actions["drive.zip"].prepare(folder);
  const zipped = await actions["drive.zip"].execute({ ...folder, snapshot }, "app-5");
  assert.equal(zipped.reference, "111");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, "ИИ.zip");
  assert.match(sent[0].caption, /1 файл/i);
});

test("Singularity reads and writes work through MCP OAuth store", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-singularity-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "oauth.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE mcp_oauth_stores (store_key TEXT PRIMARY KEY, store_json TEXT NOT NULL, updated_at TEXT)");
  db.prepare("INSERT INTO mcp_oauth_stores VALUES (?, ?, ?)").run(
    "singularity-test",
    JSON.stringify({ tokens: { access_token: "mcp-access-1", refresh_token: "mcp-refresh-1" }, clientInformation: { client_id: "c1" } }),
    "2026-12-11T00:00:00Z",
  );
  db.close();
  const due = "2026-12-17T11:05:00+03:00";
  const activeTask = { id: "T-1", projectId: "P-1", title: "Task 1", start: oldStart, useTime: true, checked: 0 };
  const mcpCalls = [];
  const fetch = async (url, init) => {
    assert.equal(url, "https://mcp.singularity-app.com/mcp");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer mcp-access-1");
    const rpc = JSON.parse(init.body);
    mcpCalls.push(rpc);
    if (rpc.method === "initialize") {
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }, { headers: { "Mcp-Session-Id": "s1" } });
    }
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    const { name, arguments: args } = rpc.params;
    let structuredContent;
    if (name === "task_list") structuredContent = { items: [activeTask] };
    else if (name === "project_list") structuredContent = { items: [{ id: "P-1", title: "Proj" }] };
    else if (name === "task_get") structuredContent = activeTask;
    else if (name === "task_create") structuredContent = { id: "T-new", ...args };
    else if (name === "task_update") structuredContent = { ...activeTask, ...args };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { isError: false, structuredContent } });
  };
  const mcpEnv = { PILOT_SINGULARITY_OAUTH_DB: dbPath };
  const reads = remoteReads({ env: mcpEnv, fetch });
  const actions = remoteActions({ env: mcpEnv, fetch });
  assert.equal((await reads.singularity({ projectId: "P-1" })).items[0].id, "T-1");
  assert.equal((await reads.singularity({ projects: true })).items[0].id, "P-1");
  assert.equal((await actions["singularity.create"].execute({ projectId: "P-1", title: "Task 1", due }, "app-s1")).reference, "T-new");
  assert.equal((await actions["singularity.update"].execute({ taskId: "T-1", title: "Task 1", expectedDue: oldStart, due }, "app-s2")).reference, "T-1");
  assert.equal((await actions["singularity.complete"].execute({ taskId: "T-1", title: "Task 1" }, "app-s3")).reference, "T-1");
});

test("parallel Singularity reads rotate expired OAuth once and accept SSE replies", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-rotate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE mcp_oauth_stores(store_key TEXT,store_json TEXT,updated_at INTEGER)");
  db.prepare("INSERT INTO mcp_oauth_stores VALUES ('singularity-fixture',?,1)").run(JSON.stringify({
    tokens: { access_token: "expired", refresh_token: "previous" }, clientInformation: { client_id: "client" },
  }));
  let renewals = 0;
  const fetch = async (url, { headers, body }) => {
    if (url === "https://me.singularity-app.com/oauth/token") {
      assert.equal(body.get("refresh_token"), "previous");
      renewals++;
      return Response.json({ access_token: "fresh", refresh_token: "rotated" });
    }
    if (headers.Authorization === "Bearer expired") return new Response(null, { status: 401 });
    assert.equal(headers.Authorization, "Bearer fresh");
    const { method, id } = JSON.parse(body);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: "2025-03-26" } :
      { structuredContent: { items: [{ id: "T-1", title: "Call" }] } };
    return new Response(`event: message\ndata: ${JSON.stringify({ id, result })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const read = remoteReads({ fetch, env: { PILOT_SINGULARITY_OAUTH_DB: path } }).singularity;
  const results = await Promise.all([read(), read()]);
  assert.equal(renewals, 1);
  assert.ok(results.every((page) => page.items[0].title === "Call"));
  assert.equal(JSON.parse(db.prepare("SELECT store_json FROM mcp_oauth_stores").get().store_json).tokens.refresh_token, "rotated");
  db.close();
});

test("Drive rejects incomplete inventories, unsafe paths and changed contents before any download", async () => {
  const item = { id: "f", parentId: "root", name: "note.txt", size: 4, mimeType: "text/plain" };
  let list = { items: [item], truncated: false };
  const zip = driveZip({
    enabled: true, sendFile: () => assert.fail("incomplete ZIP"),
    run: async ([op]) => {
      if (op === "get") return { file: { id: "root", name: "Docs", mimeType: "application/vnd.google-apps.folder", trashed: false } };
      assert.equal(op, "inventory");
      return list;
    },
  });
  const data = { title: "Docs", folderId: "root" };
  const { snapshot } = await zip.prepare(data);
  list = { ...list, truncated: true };
  await assert.rejects(zip.prepare(data), /подпапку/);
  for (const changes of [{ size: 200_000_000 }, { name: "../escape" }, { mimeType: "application/vnd.google-apps.shortcut" }]) {
    list = { items: [{ ...item, ...changes }], truncated: false };
    await assert.rejects(zip.prepare(data));
  }
  list = { items: [{ ...item, modifiedTime: "newer" }], truncated: false };
  await assert.rejects(zip.execute({ ...data, snapshot }), stale);
});

test("digest preserves good sources and marks unavailable and incomplete pages", async () => {
  const local = { digest: () => ({ overdue: [], unanswered: [] }) };
  const remote = {
    gmail: async () => { throw Error("offline"); },
    mailru: async () => ({ items: [{ subject: "Invoice" }], nextBeforeUid: 10 }),
    calendar: async () => ({ items: [] }), wazzup: async () => ({ webhookReady: false, items: [] }),
    singularity: async ({ offset }) => offset ? { items: [{ title: "Call", checked: 0, deadline: "2026-01-10" }] }
      : { items: [], nextOffset: 100 },
  };
  const digest = await overview(local, remote, undefined, () => Date.parse("2026-02-01")).reads.digest();
  assert.deepEqual(digest.unavailable, ["gmail"]);
  assert.deepEqual(digest.partial, ["mailru"]);
  assert.equal(digest.sources.mailru.items[0].subject, "Invoice");
  assert.equal(digest.sources.singularity.items[0].title, "Call");
});

test("a healthy but rotated tunnel is not treated as delivery or silently reconnected", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-tunnel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = "a".repeat(64);
  const origin = "https://new.trycloudflare.com";
  writeFileSync(join(dir, "origin"), origin);
  writeFileSync(join(dir, "receiver.json"), JSON.stringify({ wazzup: { webhook_secret: key } }));
  const hook = (host) => ({ webhooksUri: `${host}/hooks/wazzup/${key}`, subscriptions: { messagesAndStatuses: true } });
  const { calls, fetch } = mock([], hook("https://old.trycloudflare.com"), [], hook(origin), { ok: true });
  const reads = remoteReads({ env: { ...env, PILOT_WAZZUP_DIR: dir }, fetch });
  const previous = await reads.wazzup();
  assert.equal(previous.addressChanged, true);
  assert.equal(previous.webhookReady, false);
  assert.ok(!JSON.stringify(previous).includes(key));
  const current = await reads.wazzup();
  assert.equal(current.addressChanged, false);
  assert.equal(current.webhookReady, true);
  assert.ok(calls.every(({ method = "GET" }) => method === "GET"));
  assert.equal(calls.at(-1).url.href, `${origin}/healthz`);
  assert.equal(calls.at(-1).headers.has("Authorization"), false);
  const fixed = "https://inbox.example.com";
  const hosted = mock([], hook(fixed), { ok: true });
  const pinned = remoteReads({ env: { ...env, PILOT_WAZZUP_DIR: dir, PILOT_WAZZUP_ORIGIN: fixed }, fetch: hosted.fetch });
  assert.equal((await pinned.wazzup()).webhookReady, true);
  assert.equal(hosted.calls.at(-1).url.href, `${fixed}/healthz`);
});

test("an empty journal still finds recent Telegram activity in amoCRM, without inventing text or a send route", async () => {
  const now = Date.parse("2026-12-12T15:00:00Z");
  const latest = "2026-12-12T12:54:39Z";
  const event = (id, origin, date = latest, type = "incoming_chat_message") => ({
    id, type, entity_id: 81, entity_type: "lead", created_at: Date.parse(date) / 1000,
    value_after: [{ message: { id, origin, talk_id: 123 } }],
    _embedded: { entity: { linked_talk_contact_id: 52 } },
  });
  const { calls, fetch } = mock(
    { _embedded: { events: [event("other", "com.wazzup24.wz"), event("max", "com.wazzup24.max"),
      event("old", "com.wazzup24-1", "2026-11-27T16:00:00Z")] }, _links: { next: { href: "https://invalid.test" } } },
    { _embedded: { events: [event("a", "com.wazzup24-1"), event("a", "com.wazzup24-1"),
      event("b", "com.wazzup24-1", latest, "outgoing_chat_message"), event("foreign", "other")] } },
    { _embedded: { contacts: [{ id: 52, name: "Сергей" }] } },
  );
  const remote = remoteReads({ env, fetch });
  remote.wazzup = async () => { throw Error("offline"); };
  const { reads } = overview({ inbox: () => [] }, remote, undefined, () => now);
  const result = await reads.inbox({ chatType: "telegram", days: 7 });
  assert.deepEqual(result.unavailable, ["wazzup"]);
  assert.equal(result.historyComplete, false);
  assert.deepEqual(result.items, []);
  assert.equal(result.crmEvents.length, 1);
  const [row] = result.crmEvents;
  assert.equal(row.contact, "Сергей");
  assert.equal(row.chatType, "telegram");
  assert.equal(row.isOut, false);
  assert.equal(Date.parse(row.date), Date.parse(latest));
  assert.equal(row.url, "https://pilot-test.amocrm.ru/leads/detail/81");
  assert.equal(row.untrusted, true);
  assert.ok(!row.text && !row.chatId && !row.channelId);
  assert.equal(calls[0].url.searchParams.get("filter[created_at][from]"), String(now / 1000 - 604800));
  assert.equal(calls[1].url.searchParams.get("page"), "2");
  assert.ok(calls.every(({ method, url }) => method === "GET" && url.hostname === "pilot-test.amocrm.ru"));
  const single = await reads.inbox({ chatType: "telegram", chatId: "52" });
  assert.equal(single.crmEvents.length, 0);
  assert.equal(calls.length, 3);
});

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
  const current = { id: data.taskId, title: data.title, checked: 0, start: "2026-12-17T09:00:00+05:00" };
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
