import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const partSize = 48_000_000;
const limit = partSize * 4;
const native = "application/vnd.google-apps.";
const folder = native + "folder";
const formats = new Map([["spreadsheet", "xlsx"], ["document", "docx"], ["presentation", "pptx"], ["drawing", "pdf"]]);
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_][\w-]{0,255}$/.test(id);
const safeName = (name) => typeof name === "string" && !/[/\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)
  && name.trim() && ![".", ".."].includes(name) && Buffer.byteLength(name) < 245;

export async function telegramDocument(owner, path, caption) {
  const form = new FormData();
  form.set("chat_id", owner);
  form.set("caption", caption);
  form.set("document", await openAsBlob(path, { type: "application/zip" }), basename(path));
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendDocument`, {
    method: "POST", body: form, signal: AbortSignal.timeout(120_000), redirect: "error",
  });
  const { ok, result } = await response.json();
  if (!response.ok || !ok || String(result?.chat?.id) !== owner || !result.document?.file_id ||
      !Number.isSafeInteger(result.message_id)) throw Error("Telegram не подтвердил документ");
  return String(result.message_id);
}

export function driveZip({ enabled, run, sendFile, exportSheet }) {
  const available = () => enabled && typeof sendFile === "function";
  async function inventory({ folderId, title }) {
    if (!validId(folderId) || !safeName(title)) throw Error("Проверь название и ID папки");
    const { file } = await run(["get", "--fields=id,name,trashed,mimeType,webViewLink", "--", folderId]);
    if (file?.id !== folderId || file.name?.normalize().trim() !== title.normalize().trim() || file.trashed !== false || file.mimeType !== folder)
      throw Error("Папка изменилась. Найди её заново.");
    const { items, truncated } = await run(["inventory", `--parent=${folderId}`, "--max=200"]);
    if (!Array.isArray(items) || !items.length) throw Error("В папке нет доступных файлов");
    const link = `https://drive.google.com/drive/folders/${folderId}`;
    const bytes = items.reduce((sum, item) => sum + Number(item.size ?? 0), 0);
    if (truncated !== false || bytes > limit) {
      throw Error(`В папке ${truncated ? "не менее " : ""}${Math.floor(bytes / 1e6)} МБ. За раз можно собрать до 192 МБ и 200 записей. Предложи выбрать подпапку. ${link}`);
    }
    const paths = new Set();
    const parents = new Map(items.filter((item) => item.mimeType === folder).map((item) => [item.id, item]));
    const entries = items.map(({ id, name, parentId, size, mimeType, modifiedTime }) => {
      const parts = [name];
      while (parentId !== folderId) {
        const parent = parents.get(parentId);
        if (!parent || parts.length > parents.size) throw Error("Неполная структура папки");
        parts.unshift(parent.name);
        parentId = parent.parentId;
      }
      const path = parts.join("/");
      const directory = mimeType === folder;
      const format = mimeType?.startsWith(native) && formats.get(mimeType.slice(native.length));
      if (!validId(id) || !mimeType || !parts.every(safeName) ||
          (!directory && mimeType.startsWith(native) && !format) ||
          (!directory && !format && (!Number.isSafeInteger(size) || size < 0))) {
        throw Error(`Часть файлов нельзя безопасно выгрузить. Архив не отправлен. ${link}`);
      }
      const relative = format && !path.toLowerCase().endsWith("." + format) ? `${path}.${format}` : path;
      const key = relative.normalize().toLowerCase();
      if (paths.has(key)) throw Error(`В папке есть одинаковые пути. ${link}`);
      paths.add(key);
      return { id, relative, directory, size, format, modifiedTime };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    return { entries, digest, count: entries.filter((x) => !x.directory).length, bytes };
  }
  return {
    available,
    async prepare(data) {
      const { digest, count, bytes } = await inventory(data);
      return { snapshot: digest, label: `Личный чат владельца · ${count} файлов · ${(bytes / 1e6).toFixed(1)} МБ до экспорта. ZIP свыше 48 МБ — до 4 частей.` };
    },
    async execute(data) {
      if (!available()) throw Error("Drive ZIP is not configured");
      const temp = await mkdtemp(join(tmpdir(), "pilot-zip-"));
      let sending = false;
      try {
        const { entries, digest, count } = await inventory(data);
        if (digest !== data.snapshot) throw Error("Состав папки изменился");
        const root = join(temp, "files");
        const archive = join(temp, `${data.title}.zip`);
        let total = 0;
        for (const entry of entries) {
          const path = join(root, entry.relative);
          await mkdir(entry.directory ? path : dirname(path), { recursive: true });
          if (entry.directory) continue;
          if (entry.format === "xlsx" && entry.size > 10_000_000 && exportSheet) await exportSheet(entry.id, path);
          else await run(["download", entry.id, `--out=${path}`, ...(entry.format ? [`--format=${entry.format}`] : [])]);
          const file = await stat(path);
          total += file.size;
          if (!file.isFile() || total > limit || (entry.format ? file.size === 0 : file.size !== entry.size))
            throw Error("Размер файла не совпадает с описью");
          if (entry.format && entry.format !== "pdf") await exec("unzip", ["-tqq", path], { timeout: 15_000 });
        }
        if ((await inventory(data)).digest !== digest) throw Error("Состав папки изменился");
        await exec("zip", ["-qr", archive, "."], { cwd: root, timeout: 30_000 });
        await exec("unzip", ["-tqq", archive], { timeout: 30_000 });
        const bytes = (await stat(archive)).size;
        if (bytes > limit) throw Error("Архив превышает лимит Telegram");
        const parts = Math.ceil(bytes / partSize);
        if (parts > 1) await exec("split", ["-b", String(partSize), "-d", "--numeric-suffixes=1", "-a", "3", archive, `${archive}.`]);
        const receipts = [];
        for (let i = 1; i <= parts; i++) {
          const file = parts === 1 ? archive : `${archive}.${String(i).padStart(3, "0")}`;
          const instructions = parts === 1 ? "" : ` · часть ${i}/${parts}. Скачай все части в одну папку и открой .001 через 7-Zip.`;
          sending = true;
          const messageId = await sendFile(file, `${data.title} · ${count} файлов${instructions}`);
          if (!messageId) throw Error("Нет подтверждения Telegram");
          receipts.push(messageId);
        }
        return { reference: receipts.join(", "), parts };
      } catch (error) {
        if (sending) throw error;
        throw Object.assign(Error("Не удалось собрать полный архив"), { code: "STALE" });
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    },
  };
}
