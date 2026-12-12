import { DatabaseSync } from "node:sqlite";
import { REPLY_WINDOW_MS, type IncomingDm } from "./meta.js";

type Outcome = "skipped" | "failed" | "dry-run" | "sent" | "uncertain";
export type Job = IncomingDm & { attempts: number };

/** Durable metadata only. DM bodies and generated drafts never enter this database. */
export class InstagramQueue {
  private readonly db: DatabaseSync;
  constructor(path: string, private readonly owner: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS instagram_inbox (
          owner TEXT NOT NULL, mid TEXT NOT NULL, sender TEXT NOT NULL, timestamp INTEGER NOT NULL,
          due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
          PRIMARY KEY (owner, mid)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS instagram_due ON instagram_inbox(owner, status, due);
        CREATE INDEX IF NOT EXISTS instagram_thread ON instagram_inbox(owner, sender, timestamp);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  enqueue(events: IncomingDm[], now: number) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO instagram_inbox(owner, mid, sender, timestamp, due) VALUES (?, ?, ?, ?, ?)");
    // Graph can lag the webhook. Invalidate an older pending draft before it can reserve a send.
    const supersede = this.db.prepare(`
      UPDATE instagram_inbox SET status='skipped'
      WHERE owner=? AND sender=? AND status='pending' AND timestamp < (
        SELECT MAX(timestamp) FROM instagram_inbox WHERE owner=? AND sender=?
      )
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        if (insert.run(this.owner, event.mid, event.sender, event.timestamp, now + 1500).changes) {
          supersede.run(this.owner, event.sender, this.owner, event.sender);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  next(now: number): Job | undefined {
    return this.db.prepare("SELECT mid, sender, timestamp, attempts FROM instagram_inbox WHERE owner=? AND status='pending' AND due<=? ORDER BY due, timestamp LIMIT 1")
      .get(this.owner, now) as Job | undefined;
  }

  retry(job: Job, now: number) {
    const attempts = job.attempts + 1;
    if (attempts >= 5) return this.finish(job, "failed");
    this.db.prepare("UPDATE instagram_inbox SET attempts=?, due=? WHERE owner=? AND mid=? AND status='pending'")
      .run(attempts, now + Math.min(60_000, 4000 * 2 ** job.attempts), this.owner, job.mid);
  }

  /** Commit before the only Send API attempt. A crash or ambiguous response cannot trigger a duplicate. */
  reserveSend(job: Job): boolean {
    return this.db.prepare("UPDATE instagram_inbox SET status='sending' WHERE owner=? AND mid=? AND status='pending'")
      .run(this.owner, job.mid).changes === 1;
  }

  finish(job: Job, outcome: Outcome) {
    const from = outcome === "sent" || outcome === "uncertain" ? "sending" : "pending";
    this.db.prepare("UPDATE instagram_inbox SET status=? WHERE owner=? AND mid=? AND status=?")
      .run(outcome, this.owner, job.mid, from);
  }

  prune(now: number) {
    // Retain dedupe state beyond the window in which a redelivery can trigger a reply.
    this.db.prepare("DELETE FROM instagram_inbox WHERE owner=? AND timestamp<?").run(this.owner, now - 7 * REPLY_WINDOW_MS);
  }

  close() { this.db.close(); }
}
