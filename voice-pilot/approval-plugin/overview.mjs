import { archivedDigest, inboxQuery, inChannel } from "./local.mjs";
import { startOf } from "./questions.mjs";

async function collect(requests) {
  const keys = Object.keys(requests);
  const results = await Promise.allSettled(Object.values(requests).map((read) => Promise.resolve().then(read)));
  const sources = {};
  const unavailable = [];
  const partial = [];
  for (const [index, result] of results.entries()) {
    const key = keys[index];
    if (result.status === "rejected") {
      unavailable.push(key);
      continue;
    }
    const page = result.value;
    sources[key] = page;
    if (page.nextPageToken || page.nextBeforeUid || page.nextOffset || page.nextPage || page.unreadable || page.partial) partial.push(key);
  }
  return { sources, unavailable, partial };
}

const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" });
function matchEvents(events, journal) {
  const available = journal.slice();
  return events.map(event => {
    const match = available.findIndex(m => m.isOut === event.isOut && inChannel(m.chatType, event.chatType) &&
      Math.abs(Date.parse(m.date) - Date.parse(event.date)) <= 5000);
    if (match >= 0) available.splice(match, 1);
    return { ...event, matchedInJournal: match >= 0 };
  });
}

export function overview(local, remote, archiveDir, now = Date.now) {
  async function inbox(details) {
    const scope = inboxQuery(details, now());
    const { chatType, chatId, channelId, direction, from, to, archive, limit } = scope;
    const messengers = await remote.messengers?.();
    const direct = messengers?.some(m => m.chatType === chatType && m.inbox);
    const checkCrm = !direct && !archive && !chatId && !channelId && !chatType?.endsWith("group");
    const { sources, unavailable, partial } = await collect({
      journal: () => local.inbox({ ...scope, limit: limit + 1 }),
      ...(!direct && remote.wazzup && { wazzup: () => remote.wazzup() }),
      ...(checkCrm && { amo: () => remote.amo({ wazzupEvents: scope }) }),
    });
    const messages = sources.journal ?? [];
    if (messages.length > limit) partial.push("journal");
    return {
      chatType: chatType ?? "all", direction, start: new Date(from).toISOString(), end: new Date(to).toISOString(),
      historical: archive, historyComplete: false, unavailable, partial,
      messengers, direct,
      webhookReady: sources.wazzup?.webhookReady ?? null,
      addressChanged: sources.wazzup?.addressChanged ?? false,
      items: messages.slice(0, limit), crmChecked: Boolean(sources.amo),
      crmEvents: matchEvents(sources.amo?.items ?? [], messages.slice(0, limit)),
      coverage: "items — тексты из журнала. crmEvents — события Wazzup в amoCRM без текста, могут совпадать с журналом. Пустая выборка не доказывает отсутствие сообщений или ответов.",
    };
  }

  function requests(period = "morning") {
    const today = day.format(now());
    const tomorrow = day.format(now() + 86400000);
    const nextDay = day.format(now() + 2 * 86400000);
    return {
      calendar: () => remote.calendar({ start: `${period === "morning" ? today : tomorrow}T00:00:00+03:00`,
        end: `${period === "morning" ? tomorrow : nextDay}T00:00:00+03:00` }),
      singularity: async () => {
        const tasks = await remote.singularity({ limit: 100 });
        for (let i = 0; i < 3 && tasks.nextOffset; i++) {
          try {
            const page = await remote.singularity({ limit: 100, offset: tasks.nextOffset });
            tasks.items.push(...page.items);
            tasks.nextOffset = page.nextOffset;
          } catch { break; }
        }
        return tasks;
      },
      gmail: () => remote.gmail({ query: "in:inbox newer_than:1d" }),
      mailru: () => remote.mailru({ days: 1 }),
      ...(remote.wazzup && { wazzup: () => remote.wazzup() }),
    };
  }
  async function supplement(period) {
    const at = now();
    const start = startOf(at, period);
    const result = await collect({
      ...requests(period),
      ...(remote.amo && { activity: async () => {
        const page = await remote.amo({ wazzupEvents: {
          from: Math.min(start, at - 1), to: at, direction: "incoming", limit: 10,
        } });
        const journal = local.inbox({ direction: "incoming", from: start - 5000, to: at, limit: 200 });
        return { ...page, items: matchEvents(page.items, journal) };
      } }),
    });
    const tasks = result.sources.singularity;
    if (tasks) {
      const today = day.format(now());
      const dueTasks = tasks.items.filter((t) => {
        const due = t.deadline || t.start;
        return due && Number.isFinite(Date.parse(due)) && !t.deleteDate && !t.journalDate && t.checked === 0 &&
          (due.length === 10 ? due : day.format(new Date(due))) <= today;
      }).sort((a, b) => Date.parse(a.deadline || a.start) - Date.parse(b.deadline || b.start));
      if (dueTasks.length > 15 && !result.partial.includes("singularity")) result.partial.push("singularity");
      tasks.items = dueTasks.slice(0, 15);
    }
    return result;
  }
  return {
    supplement,
    reads: {
      ...local, ...remote,
      inbox,
      wazzup(details = {}) {
        if (!remote.wazzup) throw Error("Wazzup не настроен. Для личных аккаунтов используй messengers");
        return Object.keys(details).length ? inbox(details) : remote.wazzup();
      },
      async connections() {
        const { sources, unavailable } = await collect({
          ...requests(), drive: () => remote.drive({ folderId: "root" }), amo: () => remote.amo({ pipelines: true }),
        });
        return {
          messengers: await remote.messengers?.(),
          checkedAt: new Date(now()).toISOString(), readable: Object.keys(sources), unavailable,
          wazzup: sources.wazzup, lastInbound: local.inbox({ direction: "incoming" })[0]?.date ?? null,
        };
      },
      async digest({ period = "morning" } = {}) {
        const extra = await supplement(period);
        return {
          ...local.digest({ period }), ...extra, coverage: { unanswered: "Только по журналу, через 4 часа. Полнота неизвестна. Для сообщений используй inbox." },
          archive: archivedDigest(archiveDir, now()),
        };
      },
      async object({ objectId }) {
        const card = local.object({ objectId });
        if (!card) throw Error("Уточни объект по списку objects");
        if (card.object.demo) return card;
        const query = card.object.address || card.object.name;
        const { amo, drive, singularity } = card.links;
        const related = await collect({
          ...(amo ? {
            amo: () => remote.amo({ leadId: amo }),
            notes: () => remote.amo({ leadId: amo, notes: true }),
            pipelines: () => remote.amo({ pipelines: true }),
          } : { amoSearch: () => remote.amo({ query }) }),
          ...(drive ? { documents: () => remote.drive({ folderId: drive }) } : { driveSearch: () => remote.drive({ query }) }),
          ...(singularity && { tasks: () => remote.singularity({ projectId: singularity }) }),
        });
        const { sources } = related;
        if (sources.pipelines) {
          const pipeline = sources.pipelines.items.find((p) => p.id === sources.amo?.pipelineId);
          const stage = pipeline?.statuses?.find((s) => s.id === sources.amo?.statusId);
          if (stage) sources.amo.stage = stage.name;
          delete sources.pipelines;
        }
        return { ...card, related, matchRule: "amoSearch и driveSearch — совпадения по названию, не подтверждённые связи" };
      },
    },
  };
}
