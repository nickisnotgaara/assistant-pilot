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
const money = (label) => field(label, integer(0, 100_000_000_000));
const day = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw Error("expected a valid calendar date YYYY-MM-DD");
  }
  return value;
};
const timestamp = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:[0-5]\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw Error("expected ISO 8601 date and time with timezone");
  day(value.slice(0, 10));
  return value;
};
export const dueDate = (value) => typeof value === "string" && value.length === 10 ? day(value) : timestamp(value);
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
const email = {
  to: field("Кому", (value) => {
    const address = short(value);
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(address)) throw Error("нужен один email");
    return address;
  }),
  subject: field("Тема", short), text: untrustedText,
};

export const intents = {
  "singularity.create": ["SingularityApp: создать задачу", { projectId: field("ID проекта", id), title, due: exactDue, source: origin }],
  "singularity.update": ["SingularityApp: перенести задачу", { taskId, title, expectedDue: field("Прежний срок", (value) => value === null ? null : timestamp(value)), due: exactDue }],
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
  "messenger.send": ["Отправить с личного аккаунта", {
    chatType: field("Мессенджер", choice("telegram", "whatsapp", "max")), channelId: field("Аккаунт", id),
    chatId: field("ID получателя", id), text: untrustedText,
    questionId: field("По вопросу", id, true), version: field("Версия", numberId, true),
  }],
  "wazzup.send": ["Wazzup: отправить сообщение в группу", {
    channelId: field("ID канала", id), chatType: field("Мессенджер", choice("telegroup", "whatsgroup", "maxgroup")),
    chatId: field("ID чата получателя", id), text: untrustedText,
    questionId: field("По вопросу", id, true), version: field("Версия", numberId, true),
  }],
  "wazzup.connect": ["Wazzup: направить новые сообщения и статусы в журнал ассистента. Прежний адрес перестанет их получать. Подписки сохранятся.", {}],
  "gmail.archive": ["Gmail: убрать письмо из Входящих", { messageId: field("ID письма", id) }],
  "gmail.send": ["Gmail: отправить письмо", email],
  "mailru.send": ["Mail.ru: отправить письмо", email],
  "mailru.archive": ["Mail.ru: переместить письмо в настроенный архив", {
    uid: field("UID письма", numberId), uidValidity: field("Версия папки", numberId),
  }],
  "drive.move": ["Google Drive: переместить документ", {
    fileId: field("ID файла", id), fromFolderId: field("Из папки", id), toFolderId: field("В папку", id),
  }],
  "drive.zip": ["Google Drive: отправить папку ZIP-архивом в Telegram", {
    folderId: field("ID папки", id), title,
  }],
  "object.create": ["Объекты: добавить карточку", { title, address: field("Адрес", short), stage: field("Этап", short) }],
  "object.link": ["Объекты: привязать источник", {
    objectId, service: field("Источник", choice("drive", "amo", "singularity")), recordId: field("ID записи", id),
  }],
  "budget.plan": ["Финансы: установить план объекта", {
    objectId, purchaseKopecks: money("Покупка"), saleKopecks: money("Продажа"),
    estimateKopecks: money("Смета ремонта"), otherForecastKopecks: money("Остальные затраты, включая налоги и содержание"),
  }],
  "agreement.record": ["Реестр: записать договорённость", {
    objectId, who: field("Кто обещал", short), what: field("Что обещал", short),
    due: field("Подтверждённый срок", dueDate, true), source: field("Источник", source),
  }],
  "agreement.resolve": ["Реестр: закрыть договорённость", {
    objectId, agreementId: field("ID договорённости", id), what: field("Что закрывается", short),
  }],
  "expense.record": ["Реестр: записать расход", {
    objectId, amountKopecks: field("Сумма, коп.", integer(1, 100_000_000_000)),
    category: field("Категория", short), state: field("Статус", choice("paid", "committed")),
    date: field("Дата", day), comment: field("Комментарий", short), source: origin,
    payBy: field("Оплатить до", day, true),
  }],
  "expense.settle": ["Реестр: отметить согласованный расход оплаченным", {
    objectId, expenseId: field("ID согласованного расхода", id),
    amountKopecks: field("Сумма, коп.", integer(1, 100_000_000_000)),
    date: field("Дата оплаты", day), source: field("Источник подтверждения", source),
  }],
  "reminder.create": ["Ассистент: создать напоминание", { objectId: { ...objectId, optional: true }, title, due: exactDue }],
  "question.update": ["Ассистент: изменить открытый вопрос", {
    questionId: field("Вопрос", id), version: field("Версия", numberId),
    operation: field("Действие", choice("resolve", "reopen", "snooze", "assign")),
    reason: field("Основание", short), until: field("Вернуться к вопросу", timestamp, true),
    objectId: { ...objectId, optional: true },
  }],
  "digest.schedule": ["Недвижимость · ежедневные сводки (МСК)", {
    hour: field("Часы", integer(0, 23)), minute: field("Минуты", integer(0, 59)),
    eveningHour: field("Вечером, часы", integer(12, 23), true), eveningMinute: field("Вечером, минуты", integer(0, 59), true),
    alerts: field("Срочные уведомления", choice(true, false), true),
    mail: field("Разбирать Gmail и входящие Mail.ru через DeepSeek (сначала за сутки)", choice(true, false), true),
    weekly: field("Итоги недели по воскресеньям", choice(true, false), true),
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
  if (data.payBy && data.state !== "committed") throw Error("Срок оплаты нужен только для неоплаченного расхода");
  if (kind === "digest.schedule") validateSchedule(data);
  if (["wazzup.send", "messenger.send"].includes(kind) && Boolean(data.questionId) !== Boolean(data.version)) throw Error("Нужны ID и версия вопроса");
  if (kind === "question.update" && ((data.operation === "snooze") !== Boolean(data.until) ||
      (data.operation === "assign") !== Boolean(data.objectId))) throw Error("Проверь дату отсрочки или объект");
  if (kind === "reminder.create" && Date.parse(data.due) <= Date.now()) throw Error("Reminder must be in the future");
  const lines = [heading];
  if (kind === "digest.schedule") {
    const hm = (h, m) => [h, m].map(v => String(v).padStart(2, "0")).join(":");
    lines.push(`${hm(data.hour, data.minute)}${data.eveningHour == null ? "" : ` и ${hm(data.eveningHour, data.eveningMinute)}`}`);
    for (const key of ["alerts", "mail", "weekly"]) lines.push(`${fields[key].label}: ${data[key] ? "да" : "нет"}`);
    return { data, preview: `${lines.join("\n")}\n\nЗаменить расписание?` };
  }
  if (context.object) lines.push(`Объект: ${short(context.object)}`);
  if (context.target) lines.push(`Адресат или запись: ${short(context.target)}`);
  for (const [key, value] of Object.entries(data)) {
    if (key === "operation") lines.push(`Действие: ${{ resolve: "закрыть", reopen: "открыть заново", snooze: "отложить", assign: "привязать вопрос и будущие сообщения этого диалога к объекту" }[value]}`);
    else if (value === null) lines.push(`${fields[key].label}: не назначен`);
    else if (key.endsWith("Kopecks")) lines.push(`${key === "amountKopecks" ? "Сумма" : fields[key].label}: ${(value / 100).toFixed(2)} ₽`);
    else if (kind === "expense.record" && key === "state") {
      lines.push(value === "paid" ? "Статус: уже оплачено" : "Статус: согласовано, не оплачено");
    } else lines.push(`${fields[key].label}: ${String(value).includes("\n") ? "\n" : ""}${value}`);
  }
  return { data, preview: `${lines.join("\n")}\n\nПока ничего не изменилось. Подтвердить?` };
}

export function validateSchedule(data) {
  const { hour, minute, eveningHour, eveningMinute } = data;
  const valid = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
  if (!valid(hour, 23) || !valid(minute, 59) ||
      ((eveningHour !== undefined || eveningMinute !== undefined) &&
        (!valid(eveningHour, 23) || eveningHour < 12 || hour >= 12 || !valid(eveningMinute, 59)))) {
    throw new TypeError("Проверь часы и минуты сводок: утро до 12, вечер после 12 МСК");
  }
  return data;
}

export function capabilities(actions) {
  return Object.entries(intents).map(([kind, [title, fields]]) => ({
    kind, title, enabled: Boolean(actions[kind]?.available()),
    required: Object.keys(fields).filter((key) => !fields[key].optional),
    optional: Object.keys(fields).filter((key) => fields[key].optional),
  }));
}
