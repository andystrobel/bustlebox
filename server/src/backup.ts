import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "./db/database.ts";
import type { BackupStatus } from "./protocol.ts";

const KEEP_DAYS = 14;
const HOUR = 60 * 60 * 1000;
/** Local hour of the nightly backup. */
const NIGHTLY_HOUR = 3;

/**
 * Nightly backups (concept 3.8): a consistent database copy per day
 * (VACUUM INTO) plus the content-addressed files. Files are stored once in a
 * shared folder (hard links where possible), so daily copies stay small.
 *
 * Layout: <dir>/<YYYY-MM-DD>/bustlebox.db, <dir>/<YYYY-MM-DD>/workspaces/<agent>.tar.gz
 * and <dir>/files/<sha>.<ext>
 * Restore: stop the service, copy a snapshot's bustlebox.db and the files back
 * into the data folder, start the service.
 */
export class BackupService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
    /** The agents' workspaces as tar.gz, from every computer that is online. */
    private readonly workspaces: () => Promise<Array<{ agentId: string; data: Buffer }>> = async () => [],
  ) {}

  get dir(): string {
    return this.db.getSetting("backup_dir") || join(this.dataDir, "backups");
  }

  setDir(dir: string | null): void {
    this.db.setSetting("backup_dir", dir ?? "");
  }

  status(): BackupStatus {
    const dir = this.dir;
    const snapshots = existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && existsSync(join(dir, name, "bustlebox.db")))
          .sort()
          .reverse()
          .map((name) => {
            const stat = statSync(join(dir, name, "bustlebox.db"));
            return { name, at: stat.mtimeMs, bytes: stat.size };
          })
      : [];
    const last = Number(this.db.getSetting("backup_last_at") ?? 0);
    return {
      dir,
      lastAt: last || null,
      lastError: this.db.getSetting("backup_last_error") || null,
      keepDays: KEEP_DAYS,
      snapshots,
    };
  }

  /** Runs once now (skips if a backup is already running). */
  run(): BackupStatus {
    if (this.running) return this.status();
    this.running = true;
    try {
      const dir = this.dir;
      const day = new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD, local time
      const target = join(dir, day);
      mkdirSync(target, { recursive: true });
      const dbFile = join(target, "bustlebox.db");
      rmSync(dbFile, { force: true });
      this.db.snapshotTo(dbFile);

      const filesSource = join(this.dataDir, "files");
      const filesTarget = join(dir, "files");
      mkdirSync(filesTarget, { recursive: true });
      if (existsSync(filesSource)) {
        for (const name of readdirSync(filesSource)) {
          const to = join(filesTarget, name);
          if (existsSync(to)) continue;
          try {
            linkSync(join(filesSource, name), to);
          } catch {
            copyFileSync(join(filesSource, name), to);
          }
        }
      }
      this.prune(dir);
      this.db.setSetting("backup_last_at", String(Date.now()));
      void this.backupWorkspaces(join(target, "workspaces"));
      this.db.setSetting("backup_last_error", "");
    } catch (error) {
      this.db.setSetting("backup_last_error", String((error as Error)?.message ?? error));
      console.error("backup failed", error);
    } finally {
      this.running = false;
    }
    return this.status();
  }

  /** <day>/workspaces/<agentId>.tar.gz; a failure is recorded like a failed backup. */
  private async backupWorkspaces(target: string): Promise<void> {
    try {
      const archives = await this.workspaces();
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      for (const { agentId, data } of archives) {
        if (/^[\w-]{1,100}$/.test(agentId)) writeFileSync(join(target, `${agentId}.tar.gz`), data);
      }
    } catch (error) {
      this.db.setSetting("backup_last_error", `workspaces: ${String((error as Error)?.message ?? error)}`);
    }
  }

  private prune(dir: string): void {
    const days = readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
    for (const name of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }

  /** Backs up now if the last one is older than a day, then every night. */
  start(): void {
    const last = Number(this.db.getSetting("backup_last_at") ?? 0);
    if (Date.now() - last > 24 * HOUR) setTimeout(() => this.run(), 30_000);
    this.schedule();
  }

  private schedule(): void {
    const next = new Date();
    next.setHours(NIGHTLY_HOUR, 0, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    this.timer = setTimeout(() => {
      this.run();
      this.schedule();
    }, next.getTime() - Date.now());
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}
