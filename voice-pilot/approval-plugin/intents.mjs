const text = (max, multiline = false) => (value) => {
  if (typeof value !== "string") throw Error("expected text");
  const cleaned = value.trim();
  if (!cleaned || Array.from(cleaned).length > max ||
      /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(multiline ? cleaned.replaceAll("\n", "") : cleaned)) {
    throw Error(`expected ${max} characters or fewer without control characters`);
  }
  return cleaned;
};
const short = text(160);
const message = text(1500, true);
const source = text(300);
const id = (value) => {
  if (typeof value !== "string" || !/^[\w.@+#:-]{1,150}$/.test(value)) throw Error("invalid ID");
  return value;
};
const integer = (min, max) => (value) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error(`expected integer ${min}…${max}`);
  return value;
};
const numberId = integer(1, Number.MAX_SAFE_INTEGER);
const day = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw Error("expected a valid calendar date YYYY-MM-DD");
  }
  return value;
};
const timestamp = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-]\d\d:[0-5]\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw Error("expected ISO 8601 date and time with timezone");
  day(value.slice(0, 10));
  return value;
};
const due = (value) => typeof value === "string" && value.length === 10 ? day(value) : timestamp(value);
const choice = (...values) => (value) => {
  if (!values.includes(value)) throw Error(`expected ${values.join(" or ")}`);
  return value;
};
const field = (label, parse, optional = false) => ({ label, parse, optional });
const objectId = field("ID объекта", id);
const title = field("Название", short);
const exactDue = field("Срок", timestamp);
const origin = field("Источник", source, true);
const calendarId = field("ID календаря", id);
const start = field("Начало", timestamp);
const end = field("Окончание", timestamp);
const pipelineId = field("ID воронки", numberId);
const statusId = field("ID нового этапа", numberId);
const leadId = field("ID сделки", numberId);
const taskId = field("ID задачи", id);
const untrustedText = field("Текст", message);

export const intents = {
  "singularity.create": ["SingularityApp: создать задачу", { projectId: field("ID проекта", id), title, due: exactDue, source: origin }],
  "singularity.update": ["SingularityApp: перенести задачу", { taskId, title, expectedDue: field("Прежний срок", timestamp), due: exactDue }],
  "singularity.complete": ["SingularityApp: закрыть задачу", { taskId, title }],
  "calendar.create": ["Google Calendar: создать событие", { calendarId, title, start, end, source: origin }],
  "calendar.update": ["Google Calendar: перенести событие", {
    calendarId, eventId: field("ID события", id), title, expectedStart: field("Прежнее начало", timestamp),
    expectedEnd: field("Прежнее окончание", timestamp), expectedTitle: field("Прежнее название", short), start, end,
  }],
  "amo.create": ["amoCRM: создать сделку", { title, pipelineId, statusId }],
  "amo.move": ["amoCRM: переместить сделку", {
    leadId, expectedPipelineId: field("ID прежней воронки", numberId),
    expectedStatusId: field("ID прежнего этапа", numberId), pipelineId, statusId,
  }],
  "amo.note": ["amoCRM: создать примечание", { leadId, text: untrustedText }],
  "wazzup.send": ["Wazzup: отправить сообщение контрагенту", {
    channelId: field("ID канала", id), chatType: field("Мессенджер", choice("telegram", "whatsapp", "max")),
    chatId: field("ID чата получателя", id), text: untrustedText,
  }],
  "gmail.archive": ["Gmail: убрать письмо из Входящих", { messageId: field("ID письма", id) }],
  "mailru.archive": ["Mail.ru: переместить письмо в настроенный архив", {
    uid: field("UID письма", numberId), uidValidity: field("Версия папки", numberId),
  }],
  "drive.move": ["Google Drive: переместить документ", {
    fileId: field("ID файла", id), fromFolderId: field("Из папки", id), toFolderId: field("В папку", id),
  }],
  "agreement.record": ["Реестр: записать договорённость", {
    objectId, who: field("Кто обещал", short), what: field("Что обещал", short),
    due: field("Подтверждённый срок", due, true), source: field("Источник", source),
  }],
  "agreement.resolve": ["Реестр: закрыть договорённость", {
    objectId, agreementId: field("ID договорённости", id), what: field("Что закрывается", short),
  }],
  "expense.record": ["Реестр: записать расход", {
    objectId, amountKopecks: field("Сумма, коп.", integer(1, 100_000_000_000)),
    category: field("Категория", short), state: field("Статус", choice("paid", "committed")),
    date: field("Дата", day), comment: field("Комментарий", short), source: origin,
  }],
  "expense.settle": ["Реестр: отметить согласованный расход оплаченным", {
    objectId, expenseId: field("ID согласованного расхода", id),
    amountKopecks: field("Сумма, коп.", integer(1, 100_000_000_000)),
    date: field("Дата оплаты", day), source: field("Источник подтверждения", source),
  }],
  "reminder.create": ["Ассистент: создать напоминание", { objectId, title, due: exactDue }],
  "digest.schedule": ["Ассистент: включить ежедневную сводку (МСК)", {
    hour: field("Часы", integer(0, 23)), minute: field("Минуты", integer(0, 59)),
  }],
  "digest.pause": ["Ассистент: приостановить ежедневную сводку", {}],
};

export function intent(kind, details, context = {}) {
  if (!Object.hasOwn(intents, kind)) throw Error("Unknown action");
  const [heading, fields] = intents[kind];
  if (!details || typeof details !== "object" || Array.isArray(details) ||
      Object.keys(details).some((key) => !Object.hasOwn(fields, key))) throw Error("Unexpected action fields");
  const data = {};
  for (const [key, { parse, optional }] of Object.entries(fields)) {
    if (optional && !Object.hasOwn(details, key)) continue;
    try { data[key] = parse(details[key]); }
    catch (error) { throw Error(`${key}: ${error.message}`); }
  }
  if (data.start && Date.parse(data.end) <= Date.parse(data.start)) throw Error("End must be after start");
  if (kind === "drive.move" && data.fromFolderId === data.toFolderId) throw Error("Folder did not change");
  if (kind === "reminder.create" && Date.parse(data.due) <= Date.now()) throw Error("Reminder must be in the future");
  const lines = [heading];
  if (context.object) lines.push(`Объект: ${short(context.object)}`);
  if (context.target) lines.push(`Адресат или запись: ${short(context.target)}`);
  for (const [key, value] of Object.entries(data)) {
    if (key === "amountKopecks") lines.push(`Сумма: ${(value / 100).toFixed(2)} ₽`);
    else if (kind === "expense.record" && key === "state") {
      lines.push(value === "paid" ? "Статус: уже оплачено" : "Статус: согласовано, не оплачено");
    } else lines.push(`${fields[key].label}: ${String(value).includes("\n") ? "\n" : ""}${value}`);
  }
  return { data, preview: `${lines.join("\n")}\n\nПока ничего не изменилось. Подтвердить?` };
}

export function capabilities(actions) {
  return Object.entries(intents).map(([kind, [title, fields]]) => ({
    kind, title, enabled: Boolean(actions[kind]?.available()),
    required: Object.keys(fields).filter((key) => !fields[key].optional),
    optional: Object.keys(fields).filter((key) => fields[key].optional),
  }));
}
