import { archivedDigest, inboxQuery } from "./local.mjs";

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
export function overview(local, remote, archiveDir, now = Date.now) {
  const accountsOf = rows => rows && new Set(rows.filter(m => m.online && m.channelId).map(m => m.channelId));
  async function inbox(details) {
    const scope = inboxQuery(details, now());
    const { chatType, direction, from, to, archive, limit } = scope;
    const messengers = await remote.messengers?.();
    const direct = messengers?.some(m => (!chatType || m.chatType === chatType) && m.inbox);
    const { sources, unavailable, partial } = await collect({
      journal: () => local.inbox({ ...scope, accounts: accountsOf(messengers), limit: limit + 1 }),
    });
    const messages = sources.journal ?? [];
    if (messages.length > limit) partial.push("journal");
    return {
      chatType: chatType ?? "all", direction, start: new Date(from).toISOString(), end: new Date(to).toISOString(),
      historical: archive, historyComplete: false, unavailable, partial,
      messengers, direct,
      items: messages.slice(0, limit),
      coverage: archive ? "Архив журнала, включая прошлые подключения." :
        "Журнал текущих подключений. Если inbox=false, новые тексты не поступают. Пустая выборка не доказывает отсутствие сообщений.",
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
    };
  }
  async function supplement(period) {
    const result = await collect(requests(period));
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
    reads: {
      ...local, ...remote,
      inbox,
      async connections() {
        const { sources, unavailable } = await collect({
          ...requests(), drive: () => remote.drive({ folderId: "root" }), amo: () => remote.amo({ pipelines: true }),
        });
        return {
          messengers: await remote.messengers?.(),
          checkedAt: new Date(now()).toISOString(), readable: Object.keys(sources), unavailable,
        };
      },
      async digest({ period = "morning" } = {}) {
        const [extra, messengers] = await Promise.all([supplement(period), remote.messengers?.()]);
        return {
          ...local.digest({ period, accounts: accountsOf(messengers) }), ...extra, messengers, coverage: { unanswered: "Только по журналу, через 4 часа. Полнота неизвестна. Для сообщений используй inbox." },
          archive: archivedDigest(archiveDir, now()),
        };
      },
      async object({ objectId }) {
        const card = local.object({ objectId, accounts: accountsOf(await remote.messengers?.()) });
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
