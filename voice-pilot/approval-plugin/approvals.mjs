import { createHash, randomBytes } from "node:crypto";

const active = "'draft','pending','executing','done','uncertain'";
const repeatable = new Set(["digest.schedule", "digest.pause", "amo.move", "calendar.update", "singularity.update", "drive.move", "drive.zip", "budget.plan", "object.link", "wazzup.connect"]);

export class Approvals {
  constructor(db, { now = Date.now, ttlMs = 30 * 60_000 } = {}) {
    this.db = db;
    this.now = now;
    this.ttl = ttlMs;
    this.sending = new Set();
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS pilot_approvals (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        preview TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
        expires INTEGER NOT NULL, started INTEGER, result TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS pilot_unrepeated
        ON pilot_approvals (owner, fingerprint) WHERE status IN (${active});
      CREATE TABLE IF NOT EXISTS pilot_notices (key TEXT PRIMARY KEY);
    `);
  }

  stage(owner, kind, data, preview) {
    const now = this.now();
    const payload = JSON.stringify(data);
    const fingerprint = createHash("sha256").update(`${kind}\n${payload}`).digest("hex");
    const id = randomBytes(16).toString("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        UPDATE pilot_approvals SET status = 'expired'
        WHERE owner = ? AND status IN ('draft','pending') AND expires <= ?
      `).run(owner, now);
      const inserted = this.db.prepare(`
        INSERT INTO pilot_approvals (id, owner, kind, payload, preview, fingerprint, status, expires)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', ?) ON CONFLICT DO NOTHING
      `).run(id, owner, kind, payload, preview, fingerprint, now + this.ttl);
      const row = this.db.prepare(`
        SELECT id, status, started FROM pilot_approvals
        WHERE owner = ? AND fingerprint = ? AND status IN (${active})
      `).get(owner, fingerprint);
      this.db.exec("COMMIT");
      return { id: row.id, status: this.status(row), isNew: inserted.changes === 1 };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  status(row) {
    if (row.status === "executing" && this.now() - row.started > 120_000) return "uncertain";
    return row.status;
  }

  publish(id) {
    return this.db.prepare(`
      UPDATE pilot_approvals SET status = 'pending'
      WHERE id = ? AND status = 'draft' AND expires > ?
    `).run(id, this.now()).changes === 1;
  }

  discard(id) {
    this.db.prepare("UPDATE pilot_approvals SET status = 'cancelled' WHERE id = ? AND status IN ('draft','pending')").run(id);
  }

  pending(owner) {
    return this.db.prepare(`
      SELECT id, preview, expires FROM pilot_approvals
      WHERE owner = ? AND status = 'pending' AND expires > ? ORDER BY expires DESC LIMIT 8
    `).all(owner, this.now());
  }

  // The Wazzup receiver belongs to the account, not to one person.
  lastWazzupConnection() {
    return this.db.prepare(`
      SELECT id, started FROM pilot_approvals
      WHERE kind = 'wazzup.connect' AND status = 'done' ORDER BY started DESC LIMIT 1
    `).get();
  }

  async deliverNotice(key, send) {
    if (this.sending.has(key) || this.db.prepare("SELECT 1 FROM pilot_notices WHERE key=?").get(key)) return false;
    this.sending.add(key);
    try {
      const receipt = await send();
      if (!receipt?.messageId) throw Error("Telegram не подтвердил уведомление");
      this.db.prepare("INSERT OR IGNORE INTO pilot_notices VALUES (?)").run(key);
      return true;
    } finally {
      this.sending.delete(key);
    }
  }

  async decide({ owner, id, choice }, perform) {
    const row = this.db.prepare("SELECT * FROM pilot_approvals WHERE id = ? AND owner = ?").get(id, owner);
    if (!row) return { status: "not_found" };
    if (row.status === "draft") return { status: "unpublished" };
    if (row.status !== "pending") {
      return { status: this.status(row), ...(row.result ? { result: JSON.parse(row.result) } : {}) };
    }
    const now = this.now();
    if (row.expires <= now) {
      this.db.prepare("UPDATE pilot_approvals SET status = 'expired' WHERE id = ? AND status = 'pending'").run(id);
      return { status: "expired" };
    }
    if (choice === "skip" || choice === "edit") {
      const result = this.db.prepare(`
        UPDATE pilot_approvals SET status = 'cancelled' WHERE id = ? AND status = 'pending'
      `).run(id);
      return { status: result.changes ? "cancelled" : "settling" };
    }
    if (choice !== "approve") return { status: "not_found" };
    const claim = this.db.prepare(`
      UPDATE pilot_approvals SET status = 'executing', started = ?
      WHERE id = ? AND status = 'pending' AND expires > ?
    `).run(now, id, now);
    if (!claim.changes) return { status: "settling" };
    let status = "done";
    let result;
    try {
      result = await perform(row.kind, JSON.parse(row.payload), id);
      if (typeof result?.reference !== "string" || !result.reference) throw Error("Missing provider receipt");
    } catch (error) {
      status = error?.code === "STALE" ? "stale" : "uncertain";
      result = undefined;
    }
    const fingerprint = status === "done" && repeatable.has(row.kind) ? id : row.fingerprint;
    this.db.prepare("UPDATE pilot_approvals SET status = ?, result = ?, fingerprint = ? WHERE id = ?")
      .run(status, result ? JSON.stringify(result) : null, fingerprint, id);
    return { status, ...(result ? { result } : {}) };
  }
}
