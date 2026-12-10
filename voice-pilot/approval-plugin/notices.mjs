const moscow = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short",
});

const line = (item) => {
  const owner = item.who ? `${item.who}: ` : "";
  const source = item.source ? ` · ${item.source}` : "";
  return `• ${owner}${item.title ?? item.what} · ${item.due}${source}`;
};

export async function sendNotices({ reads, claim, send, now }) {
  const digest = await reads.digest();
  const { schedule, overdue, soon, unanswered } = digest;
  for (const reminder of overdue.filter(({ kind }) => kind === "reminder").slice(0, 8)) {
    if (claim(`reminder:${reminder.id}`)) await send(`Напоминание · ${reminder.objectId}\n${line(reminder)}`);
  }
  if (!schedule?.enabled) return;
  const [date, time] = moscow.format(now).split(" ");
  const [hour, minute] = time.split(":").map(Number);
  if (hour * 60 + minute < schedule.hour * 60 + schedule.minute || !claim(`digest:${date}`)) return;
  const blocks = [`Сводка за ${date} · МСК`];
  const recentOverdue = overdue.filter(({ kind }) => kind === "agreement");
  if (recentOverdue.length) blocks.push("Просрочено\n" + recentOverdue.slice(0, 4).map(line).join("\n"));
  if (soon.length) blocks.push("Ближайшие сроки\n" + soon.slice(0, 4).map(line).join("\n"));
  if (unanswered.length) blocks.push("Чаты без ответа\n" + unanswered.slice(0, 4)
    .map((item) => `• ${item.sender} · ${item.source}`).join("\n"));
  if (blocks.length === 1) blocks.push("По подключённым данным срочных действий нет.");
  await send(blocks.join("\n\n"));
}
