import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { singularityMcp } from "./singularity.mjs";
import { driveZip } from "./zip.mjs";

const CALENDAR = "https://www.googleapis.com/calendar/v3";
const DRIVE = "https://www.googleapis.com/drive/v3";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const SINGULARITY = "https://api.singularity-app.com/v2";
const WAZZUP = "https://api.wazzup24.com/v3";
const FOLDER = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,parents,trashed,driveId,webViewLink,size,modifiedTime";
const EVENT_FIELDS = "id,summary,start,end,status,etag,htmlLink";

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function requireCurrent(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: "STALE" });
}

function isText(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function text(value, field, max) {
  requireThat(isText(value, max), `Invalid ${field}`);
  return value;
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function segment(value, field, pattern = /^[A-Za-z0-9_@.+-]{1,1024}$/u) {
  requireThat(matches(value, pattern) && value !== "." && value !== "..", `Invalid ${field}`);
  return encodeURIComponent(value);
}

function instant(value) {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u)) {
    return NaN;
  }
  const date = value.slice(0, 10);
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === date
    ? Date.parse(value) : NaN;
}

function checkedTime(value, field) {
  requireThat(Number.isFinite(instant(value)), `Invalid ${field}: use a datetime with a UTC offset`);
  return value.replace(/^(.*T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/u, "$1:00$2");
}

function eventTimes(start, end) {
  const from = checkedTime(start, "start");
  const until = checkedTime(end, "end");
  requireThat(instant(from) < instant(until), "Event end must follow start");
  return { start: { dateTime: from }, end: { dateTime: until } };
}

function numericId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function amoId(value, field) {
  const id = matches(value, /^[1-9]\d*$/u) ? Number(value) : value;
  requireThat(numericId(id), `Invalid ${field}`);
  return id;
}

function approvalKey(id) {
  return createHash("sha256").update(`voice-pilot:${text(id, "approval id", 256)}`).digest("hex");
}

function receipt(id, url) {
  requireThat(numericId(id) || matches(id, /^[A-Za-z0-9_.:@+-]{1,1024}$/u), "Provider did not return a receipt ID");
  return { reference: String(id), ...(url && { url }) };
}

function providerLink(value, allowed) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && allowed(url)
      ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function client(fetchImpl, provider, base, token) {
  const available = () => Boolean(base && matches(token, /^[\x21-\x7E]+$/u) && typeof fetchImpl === "function");
  async function request(path, { method = "GET", query = {}, body, etag, allowEmpty = false, array = false } = {}) {
    requireThat(available(), `${provider} is not configured`);
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) url.searchParams.append(key, item);
      }
    }
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (etag !== undefined) headers["If-Match"] = etag;
    const writing = method !== "GET";
    const uncertain = writing ? "; remote outcome is unknown, do not retry automatically" : "";
    let response;
    try {
      response = await fetchImpl(url.href, {
        method, headers, redirect: "error", signal: AbortSignal.timeout(10_000),
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(`${provider} network request failed${uncertain}`);
    }
    if (!response.ok) {
      const status = Number.isInteger(response.status) ? response.status : "unknown";
      if (status === 412) requireCurrent(false, `${provider} record changed before the write (HTTP 412)`);
      throw new Error(`${provider} HTTP ${status}${status >= 500 ? uncertain : ""}`);
    }
    if (allowEmpty && (response.status === 204 || writing)) return { data: null };
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`${provider} returned invalid JSON${uncertain}`);
    }
    requireThat(data && typeof data === "object" && Array.isArray(data) === array && !data.error,
      `${provider} returned an invalid response${uncertain}`);
    return { data, etag: response.headers?.get?.("etag") };
  }
  return { available, request };
}

function clients(env, fetchImpl) {
  const subdomain = env.AMOCRM_SUBDOMAIN;
  const amoOrigin = matches(subdomain, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu)
    ? `https://${subdomain.toLowerCase()}.amocrm.ru` : undefined;
  const google = (service, base) => !env.GOOGLE_ACCESS_TOKEN && env.PILOT_GOG_BIN
    ? gogClient(env, service) : client(fetchImpl, service, base, env.GOOGLE_ACCESS_TOKEN);
  return {
    singularity: env.PILOT_SINGULARITY_OAUTH_DB
      ? singularityMcp(env.PILOT_SINGULARITY_OAUTH_DB, fetchImpl)
      : client(fetchImpl, "Singularity", SINGULARITY, env.SINGULARITY_TOKEN),
    calendar: google("Calendar", CALENDAR),
    gmail: google("Gmail", GMAIL),
    drive: google("Drive", DRIVE),
    amo: client(fetchImpl, "amoCRM", amoOrigin && `${amoOrigin}/api/v4`, env.AMOCRM_ACCESS_TOKEN),
    wazzup: client(fetchImpl, "Wazzup", WAZZUP, env.WAZZUP_API_KEY),
    amoOrigin,
  };
}

function action(service, execute, configured = true) {
  const available = () => configured && service.available();
  return {
    available,
    async execute(data, id) {
      requireThat(available(), "Remote action is not configured");
      return execute(data, id);
    },
  };
}

function taskPath(id) {
  return `/task/${segment(id, "taskId", /^T-[A-Za-z0-9_-]{1,128}$/u)}`;
}

async function openTask(service, path, taskId) {
  const { data } = await service.request(path);
  requireCurrent(data.id === taskId && !data.isNote && !data.deleteDate && !data.journalDate && !data.removed,
    "Singularity task is not active");
  return data;
}

function verifyTaskTime(data, due, title) {
  requireThat(instant(data.start) === instant(due) && data.useTime === true && data.title === title,
    "Singularity did not confirm the requested title and timed start");
}

function singularityActions(service) {
  return {
    "singularity.create": action(service, async ({ projectId, title, due, source }, id) => {
      segment(projectId, "projectId", /^P-[A-Za-z0-9_-]{1,128}$/u);
      const body = {
        projectId, title: text(title, "title", 1024), start: checkedTime(due, "due"), useTime: true,
        externalId: `voice-pilot-${approvalKey(id)}`,
      };
      if (source !== undefined) body.note = JSON.stringify([{ insert: `Source: ${text(source, "source", 2048)}\n` }]);
      const { data } = await service.request("/task", { method: "POST", body });
      requireThat(data.projectId === projectId, "Singularity did not confirm the task project");
      verifyTaskTime(data, due, title);
      return receipt(data.id);
    }),
    "singularity.update": action(service, async ({ taskId, title, due, expectedDue, expectedTitle }) => {
      const path = taskPath(taskId);
      const body = { title: text(title, "title", 1024), start: checkedTime(due, "due"), useTime: true };
      if (expectedDue !== null) checkedTime(expectedDue, "expectedDue");
      const current = await openTask(service, path, taskId);
      const matchingDue = expectedDue === null ? current.start == null : instant(current.start) === instant(expectedDue);
      requireCurrent(current.checked === 0 && matchingDue && current.title === (expectedTitle ?? title),
        "Singularity task changed since it was proposed");
      const { data } = await service.request(path, { method: "PATCH", body });
      requireThat(data.id === taskId, "Singularity returned a different task");
      verifyTaskTime(data, due, title);
      return receipt(data.id);
    }),
    "singularity.complete": action(service, async ({ taskId, title }) => {
      const path = taskPath(taskId);
      text(title, "title", 1024);
      const current = await openTask(service, path, taskId);
      requireCurrent(current.title === title && (current.checked === 0 || current.checked === 1),
        "Singularity task changed since it was proposed");
      if (current.checked === 1) return receipt(current.id);
      const { data } = await service.request(path, { method: "PATCH", body: { checked: 1 } });
      requireThat(data.id === taskId && data.checked === 1, "Singularity did not confirm the task was checked");
      return receipt(data.id);
    }),
  };
}

function eventsPath(calendarId) {
  return `/calendars/${segment(calendarId, "calendarId")}/events`;
}

function calendarReceipt(event, id, title, start, end) {
  requireThat(event.id === id && event.summary === title
      && instant(event.start?.dateTime) === instant(start) && instant(event.end?.dateTime) === instant(end),
    "Calendar did not confirm the requested event");
  const url = providerLink(event.htmlLink, ({ hostname, pathname }) =>
    hostname === "calendar.google.com" || (hostname === "www.google.com" && pathname.startsWith("/calendar/")));
  return receipt(event.id, url);
}

function strongEtag(value) {
  return matches(value, /^"[\x21\x23-\x7E]+"$/u);
}

function calendarActions(service) {
  const query = { sendUpdates: "none" };
  return {
    "calendar.create": action(service, async ({ calendarId, title, start, end, source }, id) => {
      const path = eventsPath(calendarId);
      const body = { id: approvalKey(id), summary: text(title, "title", 1024), ...eventTimes(start, end) };
      if (source !== undefined) {
        body.description = text(source, "source", 2048).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      }
      const { data } = await service.request(path, { method: "POST", query, body });
      return calendarReceipt(data, body.id, title, start, end);
    }),
    "calendar.update": action(service, async ({
      calendarId, eventId, title, start, end, expectedStart, expectedEnd, expectedTitle, expectedEtag,
    }) => {
      const path = `${eventsPath(calendarId)}/${segment(eventId, "eventId")}`;
      const body = { summary: text(title, "title", 1024), ...eventTimes(start, end) };
      checkedTime(expectedStart, "expectedStart");
      if (expectedEnd !== undefined) checkedTime(expectedEnd, "expectedEnd");
      const { data: current } = await service.request(path);
      requireCurrent(current.id === eventId && current.status !== "cancelled" && !current.recurrence?.length
          && (current.eventType === undefined || current.eventType === "default")
          && instant(current.start?.dateTime) === instant(expectedStart)
          && (expectedEnd === undefined || instant(current.end?.dateTime) === instant(expectedEnd))
          && (expectedTitle === undefined || current.summary === expectedTitle)
          && (expectedEtag === undefined || current.etag === expectedEtag),
        "Calendar event changed since it was proposed or is not a supported timed event");
      requireThat(strongEtag(current.etag), "Calendar did not return an event ETag");
      const { data } = await service.request(path, { method: "PATCH", query, body, etag: current.etag });
      return calendarReceipt(data, eventId, title, start, end);
    }),
  };
}

function configuredRoutes(value, isRoute, key) {
  if (typeof value !== "string") return new Set();
  try {
    const routes = JSON.parse(value);
    if (Array.isArray(routes) && routes.every(isRoute)) return new Set(routes.map(key));
  } catch {
    // A malformed allowlist disables the action.
  }
  return new Set();
}

function singleEmbedded(data, name) {
  const values = data._embedded?.[name];
  requireThat(Array.isArray(values) && values.length === 1 && values[0] && typeof values[0] === "object",
    "amoCRM did not return exactly one receipt");
  return values[0];
}

function pipelineList(data) {
  const pipelines = data._embedded?.pipelines;
  requireThat(Array.isArray(pipelines), "amoCRM returned invalid pipelines");
  return pipelines;
}

function amoActions(service, origin, routes) {
  const key = ({ pipelineId, statusId }) => `${pipelineId}:${statusId}`;
  const allowed = configuredRoutes(routes, (r) => numericId(r?.pipelineId) && numericId(r?.statusId), key);
  const verifyAllowed = (pipelineId, statusId) => requireThat(allowed.has(key({ pipelineId, statusId })),
    "amoCRM pipeline and status are not an allowed route");
  const enabled = allowed.size > 0;
  function verifyLiveRoute(pipelines, pipelineId, statusId) {
    const pipeline = pipelines.find((item) => item?.id === pipelineId);
    const statuses = pipeline?._embedded?.statuses;
    requireThat(pipeline?.is_archive === false && Array.isArray(statuses)
        && statuses.some((s) => s?.id === statusId && s.pipeline_id === pipelineId && s.type === 0),
      "amoCRM route is not an active pipeline and lead status");
  }
  async function pipelines() {
    const { data } = await service.request("/leads/pipelines");
    return pipelineList(data);
  }
  async function verifyDestination(pipelineId, statusId) {
    verifyAllowed(pipelineId, statusId);
    verifyLiveRoute(await pipelines(), pipelineId, statusId);
  }
  async function activeLead(lead) {
    const { data } = await service.request(`/leads/${lead}`, { allowEmpty: true });
    requireCurrent(data?.id === lead && data.is_deleted === false, "amoCRM lead is not active");
    return data;
  }
  const leadLink = (lead) => `${origin}/leads/detail/${lead}`;
  return {
    "amo.create": action(service, async ({ title, pipelineId, statusId }) => {
      const pipeline_id = amoId(pipelineId, "pipelineId");
      const status_id = amoId(statusId, "statusId");
      const name = text(title, "title", 1024);
      await verifyDestination(pipeline_id, status_id);
      const { data } = await service.request("/leads", { method: "POST", body: [{ name, pipeline_id, status_id }] });
      const { id } = singleEmbedded(data, "leads");
      requireThat(numericId(id), "amoCRM did not return a lead ID");
      return receipt(id, leadLink(id));
    }, enabled),
    "amo.move": action(service, async ({ leadId, pipelineId, statusId, expectedPipelineId, expectedStatusId }) => {
      const lead = amoId(leadId, "leadId");
      const pipeline_id = amoId(pipelineId, "pipelineId");
      const status_id = amoId(statusId, "statusId");
      const fromPipeline = amoId(expectedPipelineId, "expectedPipelineId");
      const fromStatus = amoId(expectedStatusId, "expectedStatusId");
      verifyAllowed(fromPipeline, fromStatus);
      await verifyDestination(pipeline_id, status_id);
      const current = await activeLead(lead);
      requireCurrent(current.pipeline_id === fromPipeline && current.status_id === fromStatus,
        "amoCRM lead changed stage since it was proposed");
      if (fromPipeline === pipeline_id && fromStatus === status_id) return receipt(current.id, leadLink(current.id));
      const { data } = await service.request(`/leads/${lead}`, { method: "PATCH", body: { pipeline_id, status_id } });
      const updated = data._embedded ? singleEmbedded(data, "leads") : data;
      requireThat(updated.id === lead, "amoCRM returned a different lead");
      return receipt(updated.id, leadLink(updated.id));
    }, enabled),
    "amo.note": action(service, async ({ leadId, text: note }) => {
      const lead = amoId(leadId, "leadId");
      text(note, "text", 10_000);
      const knownRoutes = await pipelines();
      const current = await activeLead(lead);
      verifyAllowed(current.pipeline_id, current.status_id);
      verifyLiveRoute(knownRoutes, current.pipeline_id, current.status_id);
      const { data } = await service.request(`/leads/${lead}/notes`, {
        method: "POST", body: [{ note_type: "common", params: { text: note } }],
      });
      const { id, entity_id } = singleEmbedded(data, "notes");
      requireThat(numericId(id) && entity_id === lead, "amoCRM did not confirm a note on the approved lead");
      return receipt(id, leadLink(lead));
    }, enabled),
  };
}

function wazzupAction(service, routes, knownContact) {
  const chatTypes = new Set(["whatsapp", "whatsgroup", "viber", "instagram", "telegram", "telegroup", "vk", "avito", "max", "maxgroup"]);
  const key = ({ channelId, chatType, chatId }) => JSON.stringify([channelId, chatType, chatId]);
  const allowed = configuredRoutes(routes, (r) =>
    matches(r?.channelId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu)
      && chatTypes.has(r.chatType) && matches(r.chatId, /^[A-Za-z0-9_.:@+-]{1,256}$/u)
      && (!["whatsapp", "viber"].includes(r.chatType) || /^\d+$/u.test(r.chatId))
      && (r.chatType !== "instagram" || !r.chatId.startsWith("@")), key);
  function verify(route) {
    const contact = knownContact?.(route);
    requireThat(contact || (!knownContact && allowed.has(key(route))), "Wazzup recipient route is not allowed");
    return contact;
  }
  const send = action(service, async ({ channelId, chatType, chatId, text: message }, id) => {
    verify({ channelId, chatType, chatId });
    text(message, "text", 10_000);
    requireThat(!/^\s*@template:/iu.test(message), "Wazzup message templates are not supported");
    const { data } = await service.request("/message", {
      method: "POST", body: { channelId, chatType, chatId, text: message, crmMessageId: approvalKey(id) },
    });
    requireThat(data.chatId === chatId && typeof data.messageId === "string", "Wazzup did not confirm the approved recipient");
    return receipt(data.messageId);
  }, allowed.size > 0 || Boolean(knownContact));
  send.prepare = (data) => ({ label: verify(data)?.chat });
  return send;
}

function receiver(env) {
  try {
    const dir = env.PILOT_WAZZUP_DIR;
    const pinned = env.PILOT_WAZZUP_ORIGIN;
    const origin = pinned || readFileSync(join(dir, "origin"), "utf8").trim();
    const { wazzup } = JSON.parse(readFileSync(join(dir, "receiver.json"), "utf8"));
    const allowed = pinned ? /^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin)
      : /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(origin);
    if (allowed && /^[\da-f]{64}$/.test(wazzup.webhook_secret)) {
      return { origin, url: `${origin}/hooks/wazzup/${wazzup.webhook_secret}` };
    }
  } catch {}
  return null;
}

function connectInbox(service, env, fetchImpl) {
  async function inspect() {
    const target = receiver(env);
    requireCurrent(target, "Приёмник Wazzup пока недоступен");
    const { data } = await service.request("/webhooks");
    const current = data.webhooksUri ? new URL(data.webhooksUri).hostname : "не подключён";
    requireCurrent(data.subscriptions?.messagesAndStatuses === true, "В Wazzup отключена подписка на сообщения");
    const health = await fetchImpl(`${target.origin}/healthz`, { redirect: "error", signal: AbortSignal.timeout(8000) });
    requireCurrent(health.ok && (await health.json()).ok, "Приёмник не ответил");
    return {
      target, data, label: `${current} → ${new URL(target.origin).hostname}`,
      snapshot: createHash("sha256").update(JSON.stringify([data.webhooksUri, data.subscriptions, target.url])).digest("hex"),
    };
  }
  const connect = action(service, async ({ snapshot }) => {
    const current = await inspect();
    requireCurrent(snapshot === current.snapshot, "Адрес приёмника изменился");
    await service.request("/webhooks", { method: "PATCH", body: {
      webhooksUri: current.target.url, subscriptions: current.data.subscriptions,
    }, allowEmpty: true });
    const { data } = await service.request("/webhooks");
    requireThat(data.webhooksUri === current.target.url && data.subscriptions?.messagesAndStatuses, "Wazzup не подтвердил адрес");
    return receipt("wazzup-inbox");
  }, Boolean(env.PILOT_WAZZUP_DIR));
  connect.prepare = async () => {
    const { label, snapshot } = await inspect();
    return { label, snapshot };
  };
  return connect;
}

function gmailPath(messageId) {
  return `/messages/${segment(messageId, "messageId", /^[A-Za-z0-9_-]{1,256}$/u)}`;
}

function gmailArchive(service) {
  return action(service, async ({ messageId }) => {
    const { data } = await service.request(`${gmailPath(messageId)}/modify`, {
      method: "POST", body: { removeLabelIds: ["INBOX"] },
    });
    const labels = data.labelIds ?? [];
    requireThat(data.id === messageId && Array.isArray(labels) && !labels.includes("INBOX"),
      "Gmail did not confirm the message was archived");
    return receipt(data.id);
  });
}

function drivePath(fileId, field = "fileId") {
  return `/files/${segment(fileId, field, /^[A-Za-z0-9_-]{1,256}$/u)}`;
}

const driveFileQuery = { supportsAllDrives: true, fields: FILE_FIELDS };

function driveMove(service) {
  return action(service, async ({ fileId, fromFolderId, toFolderId }) => {
    const path = drivePath(fileId);
    drivePath(fromFolderId, "fromFolderId");
    const folderPath = drivePath(toFolderId, "toFolderId");
    requireThat(new Set([fileId, fromFolderId, toFolderId]).size === 3, "Drive move requires distinct file and folder IDs");
    const { data: folder } = await service.request(folderPath, { query: driveFileQuery });
    requireCurrent(folder.id === toFolderId && folder.mimeType === FOLDER && folder.trashed === false,
      "Drive destination is not an active folder");
    const { data: file, etag } = await service.request(path, { query: driveFileQuery });
    requireCurrent(file.id === fileId && file.trashed === false && isText(file.mimeType, 256) && file.mimeType !== FOLDER
        && Array.isArray(file.parents) && file.parents.length === 1 && file.parents[0] === fromFolderId,
      "Drive file is not in the approved source folder");
    requireThat((file.driveId ?? null) === (folder.driveId ?? null), "Drive moves must stay within the same drive");
    const { data } = await service.request(path, {
      method: "PATCH", body: {}, query: { ...driveFileQuery, addParents: toFolderId, removeParents: fromFolderId },
      etag: strongEtag(etag) ? etag : undefined,
    });
    requireThat(data.id === fileId && Array.isArray(data.parents) && data.parents.length === 1
      && data.parents[0] === toFolderId, "Drive did not confirm the destination parent");
    const url = providerLink(data.webViewLink, ({ hostname }) => ["drive.google.com", "docs.google.com"].includes(hostname));
    return receipt(data.id, url);
  });
}

async function documentContent(env, file, range) {
  if (file.trashed) throw Error("Файл в корзине");
  if (file.mimeType === "application/vnd.google-apps.spreadsheet") {
    const cells = range ?? "A1:T60";
    const match = /^(?:[^!\r\n]{1,120}!)?([A-Z]{1,2})([1-9]\d{0,5}):([A-Z]{1,2})([1-9]\d{0,5})$/.exec(cells);
    const col = (name) => Array.from(name).reduce((sum, ch) => sum * 26 + ch.charCodeAt(0) - 64, 0);
    requireThat(match && Number(match[4]) - Number(match[2]) >= 0 && Number(match[4]) - Number(match[2]) < 100 &&
      col(match[3]) - col(match[1]) >= 0 && col(match[3]) - col(match[1]) < 30, "Укажи диапазон до 100 строк и 30 столбцов");
    const { values } = await gog(env, "Sheets", ["get", "--", file.id, cells]);
    const text = (values ?? []).map((row) => row.join("\t")).join("\n");
    return { text: text.slice(0, 16000), truncated: text.length > 16000, scope: cells };
  }
  const ext = new Map([
    ["application/vnd.google-apps.document", "txt"], ["text/plain", "txt"], ["text/csv", "txt"],
    ["application/pdf", "pdf"], ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ]).get(file.mimeType);
  requireThat(ext && env.PILOT_DOCUMENT_SCRIPT && Number(file.size ?? 0) <= 12_000_000 && !file.id.startsWith("-"),
    "Для чтения нужен PDF, DOCX, Google Docs, таблица или текст до 12 МБ. Покажи ссылку на файл.");
  const dir = await mkdtemp(join(tmpdir(), "pilot-document-"));
  try {
    const path = join(dir, `document.${ext}`);
    await gog(env, "Drive", ["download", file.id, `--out=${path}`,
      ...(file.mimeType === "application/vnd.google-apps.document" ? ["--format=txt"] : [])]);
    const { stdout } = await promisify(execFile)(env.PILOT_VOICE_PYTHON || "python3", [env.PILOT_DOCUMENT_SCRIPT, path], {
      timeout: 12_000, env: { PATH: env.PATH, HOME: env.HOME, OPENBLAS_NUM_THREADS: "1" },
    });
    return JSON.parse(stdout);
  } catch {
    throw Error("Текст не извлечён. Проверь версию документа или открой его по ссылке.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function remoteActions({ env = process.env, fetch: fetchImpl = globalThis.fetch, sendFile, knownContact } = {}) {
  const { singularity, calendar, amo, amoOrigin, wazzup, gmail, drive } = clients(env, fetchImpl);
  return {
    ...singularityActions(singularity),
    ...calendarActions(calendar),
    ...amoActions(amo, amoOrigin, env.AMOCRM_ALLOWED_ROUTES),
    "wazzup.send": wazzupAction(wazzup, env.WAZZUP_ALLOWED_ROUTES, knownContact),
    "wazzup.connect": connectInbox(wazzup, env, fetchImpl),
    "gmail.archive": gmailArchive(gmail),
    "gmail.send": action(gmail, async ({ to, subject, text: body }) => {
      const result = await gog(env, "Gmail", ["send", `--to=${to}`, `--subject=${subject}`, `--body=${body}`], true);
      return receipt(result.messageId ?? result.id);
    }, gmail.gog === true),
    "drive.move": driveMove(drive),
    "drive.zip": driveZip({ enabled: Boolean(env.PILOT_GOG_BIN && env.PILOT_GOG_ACCOUNT && env.PILOT_GOOGLE_ACTIONS === "1"),
      run: (args) => gog(env, "Drive", args), sendFile,
      exportSheet: env.PILOT_GOOGLE_CLIENT_FILE && env.PILOT_EXPORT_SCRIPT && ((id, path) =>
        promisify(execFile)(env.PILOT_VOICE_PYTHON || "python3", [env.PILOT_EXPORT_SCRIPT, id, path], {
          timeout: 115_000, env: { ...googleEnv(env), PILOT_GOOGLE_CLIENT_FILE: env.PILOT_GOOGLE_CLIENT_FILE,
            PILOT_GOG_BIN: env.PILOT_GOG_BIN, PILOT_GOG_ACCOUNT: env.PILOT_GOG_ACCOUNT },
        })) }),
  };
}

function optionalText(value, field, max) {
  return value === undefined ? undefined : text(value, field, max);
}

function readPage(data, name) {
  const items = data[name] ?? [];
  requireThat(Array.isArray(items), "Provider returned invalid search results");
  return { items, ...(data.nextPageToken && { nextPageToken: data.nextPageToken }) };
}

function driveLiteral(value) {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function amoLead(data) {
  return { id: data.id, title: data.name, pipelineId: data.pipeline_id, statusId: data.status_id };
}

// Verified against Wazzup deliveries in this account. CRM IDs are not Wazzup recipients.
const wazzupOrigins = new Map([
  ["com.wazzup24-1", "telegram"], ["com.wazzup24.wz", "whatsapp"], ["com.wazzup24.max", "max"],
]);

async function chatEvents({ amo, amoOrigin }, { from, to, direction, chatType, limit }) {
  requireThat(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to && numericId(limit) && limit <= 20 &&
    ["incoming", "outgoing", "both"].includes(direction),
    "Invalid chat event window");
  const types = direction === "both" ? ["incoming_chat_message", "outgoing_chat_message"] : [`${direction}_chat_message`];
  const events = new Map();
  let partial = false;
  for (let page = 1; page <= 4; page++) {
    let data;
    try {
      ({ data } = await amo.request("/events", { allowEmpty: true, query: {
        "filter[type][]": types, "filter[created_at][from]": Math.floor(from / 1000),
        "filter[created_at][to]": Math.floor(to / 1000), limit: 100, page,
      } }));
      if (!data) break;
      requireThat(Array.isArray(data._embedded?.events), "amoCRM returned invalid chat events");
    } catch (error) {
      if (page === 1) throw error;
      partial = true;
      break;
    }
    for (const event of data._embedded.events) {
      const message = event.value_after?.[0]?.message;
      const channel = wazzupOrigins.get(message?.origin);
      const time = event.created_at * 1000;
      if (!channel || (chatType && channel !== chatType) || !types.includes(event.type) ||
          !(time >= from && time <= to) || !message.id) continue;
      const entity = { lead: "leads", contact: "contacts" }[event.entity_type];
      const contactId = event._embedded?.entity?.linked_talk_contact_id;
      events.set(`${channel}:${message.id}`, {
        chatType: channel, date: new Date(time).toISOString(), isOut: event.type === "outgoing_chat_message",
        contactId, untrusted: true,
        ...(entity && numericId(event.entity_id) && { url: `${amoOrigin}/${entity}/detail/${event.entity_id}` }),
      });
    }
    if (!data._links?.next) break;
    if (events.size >= limit || page === 4) {
      partial = true;
      break;
    }
  }
  const items = [...events.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
  const ids = [...new Set(items.map((item) => item.contactId).filter(numericId))];
  const names = new Map();
  if (ids.length) {
    try {
      const { data } = await amo.request("/contacts", { allowEmpty: true, query: { "filter[id][]": ids, limit: ids.length } });
      for (const contact of data?._embedded?.contacts ?? []) {
        if (isText(contact.name, 512)) names.set(contact.id, contact.name.slice(0, 100));
      }
    } catch { partial = true; }
  }
  return {
    items: items.map(({ contactId, ...event }) => ({ ...event, contact: names.get(contactId) })),
    partial: partial || events.size > limit,
  };
}

function googleEnv(env) {
  return Object.fromEntries(["PATH", "HOME", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
    "XDG_DATA_HOME", "XDG_STATE_HOME", "DISPLAY", "WAYLAND_DISPLAY", "GOG_KEYRING_PASSWORD"].filter((key) => env[key]).map((key) => [key, env[key]]));
}

async function gog(env, service, args, writing = false) {
  requireThat(isAbsolute(env.PILOT_GOG_BIN ?? "") && isText(env.PILOT_GOG_ACCOUNT, 320), `${service} is not configured`);
  requireThat(!writing || env.PILOT_GOOGLE_ACTIONS === "1", "Google actions disabled");
  const download = service === "Drive" && args[0] === "download";
  try {
    const { stdout } = await promisify(execFile)(download ? "/usr/bin/prlimit" : env.PILOT_GOG_BIN, [
      ...(download ? ["--fsize=192000000", "--", env.PILOT_GOG_BIN] : []),
      `--account=${env.PILOT_GOG_ACCOUNT}`, "--no-input", writing ? "--force" : "--readonly", "--json", service.toLowerCase(), ...args,
    ], {
      timeout: download ? 90_000 : 24_000, maxBuffer: 1024 * 1024,
      env: googleEnv(env),
    });
    const data = JSON.parse(stdout);
    requireThat(data && typeof data === "object" && !Array.isArray(data) && !data.error, "Invalid Google response");
    return data;
  } catch {
    throw Error(writing ? `${service}: результат не подтверждён` : `${service}: запрос к Google не прошёл`);
  }
}

function gogClient(env, service) {
  const scopes = { Calendar: "calendar", Gmail: "gmail.modify", Drive: "drive" };
  return {
    gog: true,
    available: () => Boolean(env.PILOT_GOG_ACCOUNT && env.PILOT_GOOGLE_ACTIONS === "1"),
    async request(path, { method = "GET", query = {}, body } = {}) {
      const [, , first, , second] = path.split("/").map(decodeURIComponent);
      const params = { ...query };
      let operation;
      if (service === "Calendar") {
        params.calendarId = first;
        params.eventId = second;
        operation = method === "POST" ? "events.insert" : method === "PATCH" ? "events.patch"
          : second ? "events.get" : "events.list";
      } else if (service === "Drive") {
        params.fileId = first;
        operation = method === "PATCH" ? "files.update" : "files.get";
      } else {
        params.userId = "me";
        params.id = first;
        operation = "users.messages.modify";
      }
      const writing = method !== "GET";
      const data = await gog(env, "api", [
        "call", service.toLowerCase(), service === "Gmail" ? "v1" : "v3", operation,
        `--scope=https://www.googleapis.com/auth/${scopes[service]}`, `--params=${JSON.stringify(params)}`,
        ...(writing ? ["--allow-write", `--body=${JSON.stringify(body)}`] : []),
      ], writing);
      return { data };
    },
  };
}

async function gogGmail(env, { messageId, query, pageToken }) {
  const args = messageId === undefined
    ? ["messages", "search", "--max=15", `--page=${optionalText(pageToken, "pageToken", 2048) ?? ""}`, "--",
      optionalText(query, "query", 1024) ?? "in:inbox"]
    : ["get", "--format=full", "--", segment(messageId, "messageId")];
  const data = await gog(env, "Gmail", args);
  if (messageId !== undefined) {
    requireThat(data.message?.id === messageId, "Gmail returned a mismatched message");
    return {
      id: data.message.id, threadId: data.message.threadId, labelIds: data.message.labelIds,
      body: data.body?.slice(0, 8000), truncated: data.body?.length > 8000,
      snippet: data.message.snippet?.slice(0, 400), internalDate: data.message.internalDate,
      headers: Object.fromEntries(["from", "to", "subject", "date"].map((key) => [key, data.headers?.[key]])),
    };
  }
  const page = readPage(data, "messages");
  return {
    ...page,
    items: page.items.map((item) => ({
      id: item.id, threadId: item.threadId, date: item.internalDateIso ?? item.date,
      sender: item.from?.slice(0, 320), subject: item.subject?.slice(0, 320), labels: item.labels,
    })),
  };
}

export function remoteReads({ env = process.env, fetch: fetchImpl = globalThis.fetch } = {}) {
  const services = clients(env, fetchImpl);
  return {
    async singularity({ taskId, projects = false, projectId, offset = 0, limit = 30 } = {}) {
      const select = ({ id, title, projectId, start, deadline, checked, useTime, isNote, journalDate, deleteDate }) =>
        ({ id, title, projectId, start, deadline, checked, useTime, isNote, journalDate, deleteDate });
      if (taskId !== undefined) {
        const { data } = await services.singularity.request(taskPath(taskId));
        requireThat(data.id === taskId, "Singularity returned a different task");
        return { ...select(data), note: data.note?.slice(0, 1600) };
      }
      if (projectId !== undefined) segment(projectId, "projectId", /^P-[A-Za-z0-9_-]{1,128}$/u);
      requireThat(Number.isSafeInteger(offset) && offset >= 0 && numericId(limit) && limit <= 100, "Invalid task page");
      const { data } = await services.singularity.request(projects ? "/project" : "/task", { query: {
        maxCount: limit, offset, ...(!projects && { projectId, checked: 0, isNote: false }),
      } });
      const items = data.items ?? data.tasks ?? data.projects;
      requireThat(Array.isArray(items), "Singularity returned invalid search results");
      return { items: items.map(select), ...(items.length && (data.truncated || items.length >= limit)
        ? { nextOffset: offset + items.length } : {}) };
    },
    async wazzup() {
      const { data } = await services.wazzup.request("/channels", { array: true });
      const target = receiver(env);
      let webhookReady = false;
      let addressChanged = false;
      if (target) {
        try {
          const { data: hook } = await services.wazzup.request("/webhooks");
          if (hook.webhooksUri === target.url && hook.subscriptions?.messagesAndStatuses === true) {
            const response = await fetchImpl(`${target.origin}/healthz`, { redirect: "error", signal: AbortSignal.timeout(8000) });
            webhookReady = response.ok && (await response.json()).ok === true;
          } else if (hook.webhooksUri) {
            const previous = new URL(hook.webhooksUri);
            addressChanged = previous.origin !== target.origin && previous.pathname === new URL(target.url).pathname;
          }
        } catch { webhookReady = null; }
      }
      return { items: data.map(({ channelId, transport, state }) => ({ channelId, transport, state })),
        webhookReady, addressChanged, receiverReady: Boolean(target) };
    },
    async calendar({ calendarId = env.GOOGLE_CALENDAR_ID || "primary", eventId, start, end, query, pageToken } = {}) {
      const path = eventsPath(calendarId);
      if (eventId !== undefined) {
        const { data } = await services.calendar.request(`${path}/${segment(eventId, "eventId")}`, {
          query: { fields: EVENT_FIELDS },
        });
        return data;
      }
      const timeMin = start === undefined ? undefined : checkedTime(start, "start");
      const timeMax = end === undefined ? undefined : checkedTime(end, "end");
      if (start !== undefined && end !== undefined) requireThat(instant(start) < instant(end), "Calendar end must follow start");
      const { data } = await services.calendar.request(path, { query: {
        timeMin, timeMax, q: optionalText(query, "query", 1024), pageToken: optionalText(pageToken, "pageToken", 2048),
        singleEvents: true, orderBy: "startTime", maxResults: 25, fields: `nextPageToken,items(${EVENT_FIELDS})`,
      } });
      return readPage(data, "items");
    },
    async gmail({ messageId, query, pageToken } = {}) {
      if (services.gmail.gog) return gogGmail(env, { messageId, query, pageToken });
      if (messageId !== undefined) {
        const { data } = await services.gmail.request(gmailPath(messageId), { query: {
          format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"],
          fields: "id,threadId,labelIds,snippet,internalDate,payload(headers)",
        } });
        return data;
      }
      const { data } = await services.gmail.request("/messages", { query: {
        q: optionalText(query, "query", 1024), pageToken: optionalText(pageToken, "pageToken", 2048),
        maxResults: 25, fields: "nextPageToken,messages(id,threadId)",
      } });
      return readPage(data, "messages");
    },
    async drive({ fileId, folderId, query, pageToken, content = false, range, fullText = false } = {}) {
      const useGog = services.drive.gog;
      if (fileId !== undefined) {
        const path = drivePath(fileId);
        if (useGog) {
          const { file } = await gog(env, "Drive", ["get", `--fields=${FILE_FIELDS}`, "--", fileId]);
          requireThat(file?.id === fileId || (fileId === "root" && file?.mimeType === FOLDER), "Drive returned a mismatched file");
          if (content) return { ...file, ...await documentContent(env, file, range), untrusted: true };
          return file;
        }
        const { data } = await services.drive.request(path, { query: driveFileQuery });
        return data;
      }
      const terms = ["trashed = false"];
      if (folderId !== undefined) {
        drivePath(folderId, "folderId");
        terms.push(`${driveLiteral(folderId)} in parents`);
      }
      if (query !== undefined) terms.push(`${fullText ? "fullText" : "name"} contains ${driveLiteral(text(query, "query", 1024))}`);
      const q = terms.join(" and ");
      const page = optionalText(pageToken, "pageToken", 2048);
      const fields = `nextPageToken,files(${FILE_FIELDS})`;
      if (useGog) {
        const data = await gog(env, "Drive", ["ls", "--all", "--max=25", `--page=${page ?? ""}`, `--query=${q}`, `--fields=${fields}`]);
        requireThat(Array.isArray(data.files), "Drive returned invalid search results");
        return readPage(data, "files");
      }
      const { data } = await services.drive.request("/files", { query: {
        q, pageToken: page, pageSize: 25, spaces: "drive", fields,
        supportsAllDrives: true, includeItemsFromAllDrives: true,
      } });
      return readPage(data, "files");
    },
    async amo({ leadId, query, page = 1, pipelines = false, notes = false, wazzupEvents } = {}) {
      if (wazzupEvents) return chatEvents(services, wazzupEvents);
      if (pipelines) {
        const { data } = await services.amo.request("/leads/pipelines");
        return { items: pipelineList(data).map((p) => ({
          id: p.id, name: p.name, archived: p.is_archive,
          statuses: p._embedded?.statuses?.map((s) => ({ id: s.id, name: s.name, type: s.type })),
        })) };
      }
      if (leadId !== undefined) {
        if (notes) {
          const { data } = await services.amo.request(`/leads/${amoId(leadId, "leadId")}/notes`, {
            allowEmpty: true, query: { limit: 20, page: amoId(page, "page"), "order[created_at]": "desc" },
          });
          return { items: (data?._embedded?.notes ?? []).map((note) => ({
            id: note.id, date: note.created_at, type: note.note_type, text: note.params?.text?.slice(0, 600),
          })), ...(data?._links?.next && { nextPage: Number(page) + 1 }) };
        }
        const { data } = await services.amo.request(`/leads/${amoId(leadId, "leadId")}`);
        return amoLead(data);
      }
      const { data } = await services.amo.request("/leads", { allowEmpty: true, query: {
        query: optionalText(query === "" ? undefined : query, "query", 1024), page: amoId(page, "page"), limit: 25,
      } });
      const leads = data?._embedded?.leads ?? [];
      requireThat(Array.isArray(leads), "amoCRM returned invalid leads");
      return { items: leads.map(amoLead), ...(data?._links?.next && { nextPage: Number(page) + 1 }) };
    },
  };
}
