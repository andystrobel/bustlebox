import type { Database } from "../db/database.ts";
import type { HostInfo } from "../protocol.ts";
import type { LocalHost } from "./local-host.ts";
import type { Host } from "./types.ts";

/**
 * The hub's view of all machines: its own (in-process) host and the hosts
 * connected over the network. Hosts that are not connected are offline.
 */
export class HostRegistry {
  private readonly remotes = new Map<string, Host>();
  private readonly listeners = new Set<(event: { hostId: string; online: boolean }) => void>();

  constructor(
    private readonly db: Database,
    readonly local: LocalHost,
    localName: string,
    private readonly onChange: () => void,
  ) {
    db.upsertHost({ id: local.id, name: localName, lastSeenAt: Date.now() });
    db.claimUnassigned(local.id);
  }

  get localId(): string {
    return this.local.id;
  }

  get(hostId: string): Host | undefined {
    if (hostId === this.local.id) return this.local;
    return this.remotes.get(hostId);
  }

  onStatus(listener: (event: { hostId: string; online: boolean }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A remote host connected (replaces an older connection of the same host). */
  attach(host: Host & { drop?(): void }, name: string): void {
    const old = this.remotes.get(host.id) as (Host & { drop?(): void }) | undefined;
    if (old) {
      // Reconnected before the old socket noticed: its sessions are gone.
      this.remotes.delete(host.id);
      old.drop?.();
      for (const l of this.listeners) l({ hostId: host.id, online: false });
    }
    this.remotes.set(host.id, host);
    // A name the user gave the host wins over the machine name.
    this.db.upsertHost({ id: host.id, name: this.db.getHost(host.id)?.name ?? name, runtimes: host.runtimes(), lastSeenAt: Date.now() });
    for (const l of this.listeners) l({ hostId: host.id, online: true });
    this.onChange();
  }

  detach(host: Host): void {
    if (this.remotes.get(host.id) !== host) return;
    this.remotes.delete(host.id);
    this.db.upsertHost({ id: host.id, name: this.db.getHost(host.id)?.name ?? host.id, lastSeenAt: Date.now() });
    for (const l of this.listeners) l({ hostId: host.id, online: false });
    this.onChange();
  }

  /** The host reported new runtimes (refresh, unavailable model). */
  runtimesChanged(host: Host): void {
    const row = this.db.getHost(host.id);
    if (row) this.db.upsertHost({ id: host.id, name: row.name, runtimes: host.runtimes() });
    this.onChange();
  }

  list(): HostInfo[] {
    return this.db.listHosts().map((row) => {
      const live = this.get(row.id);
      return {
        id: row.id,
        name: row.name,
        local: row.id === this.local.id,
        online: !!live?.online(),
        lastSeenAt: live ? Date.now() : row.lastSeenAt,
        runtimes: live ? live.runtimes() : row.runtimes,
      };
    });
  }
}
