import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { promisify } from "node:util";
import type { Database, DeviceRow } from "./db/database.ts";
import type { DeviceInfo, DeviceRole, HubCandidate, TailscaleState } from "./protocol.ts";

const run = promisify(execFile);

/** Pairing codes: short, unambiguous, single use, 10 minutes (concept 3.18). */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILED_CLAIMS = 5;
const WHOIS_CACHE_MS = 60_000;

export type Principal =
  | { kind: "local" }
  | { kind: "device"; device: DeviceRow };

export interface TailscalePeer {
  user: string;
  node: string;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function tokenOf(req: IncomingMessage, url: URL): string {
  return req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("token") ?? "";
}

/**
 * Who may talk to the hub (concept 3.18): the local token from the hub's own
 * machine, or a paired device whose connection Tailscale attributes to the
 * hub owner's account.
 */
export class DeviceAuth {
  private code: { hash: string; expiresAt: number; roles: DeviceRole[] } | null = null;
  private failedClaims = 0;
  private readonly whoisCache = new Map<string, { at: number; peer: TailscalePeer | null }>();
  private ownerPromise: Promise<string | null> | null = null;
  private readonly localToken: Buffer;

  constructor(
    private readonly db: Database,
    localToken: string,
    private readonly onRevoked: (deviceId: string) => void,
  ) {
    this.localToken = Buffer.from(localToken);
  }

  /** Who is calling, or null. Remote callers also pass the Tailscale check. */
  async authenticate(req: IncomingMessage, url: URL): Promise<Principal | null> {
    const token = tokenOf(req, url);
    if (!token) return null;
    const given = Buffer.from(token);
    if (given.length === this.localToken.length && timingSafeEqual(given, this.localToken)) {
      // The local token never leaves the hub machine.
      return isLoopback(req) ? { kind: "local" } : null;
    }
    const device = this.db.deviceByTokenHash(hashToken(token));
    if (!device) return null;
    if (!isLoopback(req) && !(await this.remoteAllowed(req))) return null;
    this.db.touchDevice(device.id);
    return { kind: "device", device };
  }

  /** Remote connections must come from the hub owner's Tailscale account. */
  async remoteAllowed(req: IncomingMessage): Promise<boolean> {
    if (isLoopback(req)) return true;
    const peer = await this.whois(req.socket.remoteAddress ?? "", req.socket.remotePort ?? 0);
    const owner = await this.owner();
    return !!peer && !!owner && peer.user === owner;
  }

  async peerOf(req: IncomingMessage): Promise<TailscalePeer | null> {
    if (isLoopback(req)) return null;
    return this.whois(req.socket.remoteAddress ?? "", req.socket.remotePort ?? 0);
  }

  // ---- pairing ----

  createCode(roles: DeviceRole[] = ["app", "host"]): { code: string; expiresAt: number } {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expiresAt = Date.now() + CODE_TTL_MS;
    this.code = { hash: hashToken(code), expiresAt, roles };
    this.failedClaims = 0;
    return { code, expiresAt };
  }

  /** Exchanges a pairing code for a device token (shown once, stored hashed). */
  async claim(
    req: IncomingMessage,
    input: { code: string; name: string; hostId?: string },
  ): Promise<{ device: DeviceInfo; token: string }> {
    if (!(await this.remoteAllowed(req))) throw new PairingError(403, "not allowed from this network");
    const code = this.code;
    const normalized = input.code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!code || Date.now() > code.expiresAt) throw new PairingError(410, "code expired");
    const given = Buffer.from(hashToken(normalized));
    if (!timingSafeEqual(given, Buffer.from(code.hash))) {
      // Guessing is pointless: a few wrong tries void the code.
      if (++this.failedClaims >= MAX_FAILED_CLAIMS) this.code = null;
      throw new PairingError(401, "wrong code");
    }
    this.code = null;
    const peer = await this.peerOf(req);
    const token = randomBytes(32).toString("base64url");
    const row = this.db.insertDevice({
      id: randomUUID(),
      name: input.name.trim().slice(0, 80) || peer?.node || "Device",
      roles: code.roles,
      tokenHash: hashToken(token),
      hostId: code.roles.includes("host") ? (input.hostId ?? null) : null,
      tailscaleUser: peer?.user ?? null,
      tailscaleNode: peer?.node ?? null,
    });
    return { device: toDeviceInfo(row), token };
  }

  list(): DeviceInfo[] {
    return this.db.listDevices().map(toDeviceInfo);
  }

  revoke(id: string): void {
    this.db.deleteDevice(id);
    this.onRevoked(id);
  }

  // ---- tailscale ----

  private async whois(address: string, port: number): Promise<TailscalePeer | null> {
    const ip = address.replace(/^::ffff:/, "");
    const cached = this.whoisCache.get(ip);
    if (cached && Date.now() - cached.at < WHOIS_CACHE_MS) return cached.peer;
    let peer: TailscalePeer | null = null;
    try {
      const { stdout } = await run(tailscaleBinary(), ["whois", "--json", `${ip}:${port}`], { timeout: 5000, env: TAILSCALE_ENV });
      const data = JSON.parse(stdout);
      const user = data?.UserProfile?.LoginName;
      if (user) peer = { user, node: String(data?.Node?.ComputedName ?? data?.Node?.Name ?? "").replace(/\.$/, "") };
    } catch {
      peer = null;
    }
    this.whoisCache.set(ip, { at: Date.now(), peer });
    return peer;
  }

  private owner(): Promise<string | null> {
    this.ownerPromise ??= tailscaleSelf()
      .then((self) => self?.user ?? null)
      .catch(() => null);
    const pending = this.ownerPromise;
    // Retry later if Tailscale was not ready.
    void pending.then((owner) => {
      if (!owner && this.ownerPromise === pending) this.ownerPromise = null;
    });
    return pending;
  }
}

export class PairingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function toDeviceInfo(row: DeviceRow): DeviceInfo {
  return {
    id: row.id,
    name: row.name,
    roles: row.roles,
    hostId: row.hostId,
    tailscaleNode: row.tailscaleNode,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  };
}

/**
 * The CLI inside Tailscale.app only acts as a CLI when started from a shell
 * (it checks SHLVL); under launchd it would try to launch the GUI instead.
 */
export const TAILSCALE_ENV = { ...process.env, SHLVL: process.env.SHLVL ?? "1" };

export function tailscaleBinary(): string {
  if (process.env.BUSTLEBOX_TAILSCALE) return process.env.BUSTLEBOX_TAILSCALE;
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  return existsSync(app) ? app : "tailscale";
}

/** This machine in the tailnet: owner login, IPv4 and MagicDNS name. */
export async function tailscaleSelf(): Promise<{ user: string; ip: string | null; dnsName: string | null } | null> {
  try {
    const { stdout } = await run(tailscaleBinary(), ["status", "--json", "--self", "--peers=false"], { timeout: 5000, env: TAILSCALE_ENV });
    const data = JSON.parse(stdout);
    const self = data?.Self;
    const user = data?.User?.[String(self?.UserID)]?.LoginName;
    if (!self || !user) return null;
    const ip = (self.TailscaleIPs as string[] | undefined)?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? null;
    return { user, ip, dnsName: typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : null };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stderr?: string };
    console.error(`tailscale status failed: ${e.code ?? ""} ${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`);
    return null;
  }
}

/**
 * Looks for hubs among this account's online Tailscale machines: every one that
 * answers /api/health on the Bustlebox port is a hub with remote access switched on.
 */
export async function discoverHubs(port: number): Promise<HubCandidate[]> {
  let data: {
    Self?: { UserID?: number };
    Peer?: Record<string, { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; Online?: boolean; UserID?: number }>;
  };
  try {
    const { stdout } = await run(tailscaleBinary(), ["status", "--json"], { timeout: 5000, env: TAILSCALE_ENV });
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  const owner = data.Self?.UserID;
  const peers = Object.values(data.Peer ?? {}).filter((p) => p.Online && (owner === undefined || p.UserID === owner));
  const found = await Promise.all(
    peers.map(async (peer): Promise<HubCandidate | null> => {
      const ip = peer.TailscaleIPs?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      if (!ip) return null;
      try {
        const res = await fetch(`http://${ip}:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
        const health = (await res.json()) as { service?: string; version?: string; name?: string };
        if (health.service !== "bustlebox") return null;
        const dnsName = peer.DNSName ? peer.DNSName.replace(/\.$/, "") : null;
        const machine = dnsName?.split(".")[0] ?? peer.HostName ?? ip;
        return {
          name: health.name ?? peer.HostName ?? machine,
          machine,
          dnsName,
          ip,
          url: `http://${dnsName ?? ip}:${port}`,
          version: health.version ?? null,
        };
      } catch {
        return null;
      }
    }),
  );
  return found.filter((c): c is HubCandidate => c !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whether Tailscale can carry Bustlebox between devices:
 * "missing" (not installed), "stopped" (installed, not running or signed out), "running".
 */
export async function tailscaleState(): Promise<TailscaleState> {
  const binary = tailscaleBinary();
  if (binary === "tailscale") {
    try {
      await run("/usr/bin/which", ["tailscale"], { timeout: 3000 });
    } catch {
      return "missing";
    }
  }
  try {
    const { stdout } = await run(binary, ["status", "--json", "--self", "--peers=false"], { timeout: 5000, env: TAILSCALE_ENV });
    return JSON.parse(stdout)?.BackendState === "Running" ? "running" : "stopped";
  } catch (error) {
    // status exits non-zero when stopped or logged out; ENOENT means it is not there at all.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "stopped";
  }
}

/**
 * HTTPS for the phone (concept 3.18): a certificate for this machine's Tailscale
 * name, issued by Tailscale (Let's Encrypt). Renewed when older than 30 days.
 * Needs HTTPS certificates switched on for the tailnet.
 */
export async function tailscaleCertificate(dnsName: string, dir: string): Promise<{ key: Buffer; cert: Buffer } | null> {
  const { mkdirSync, existsSync, statSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certFile = join(dir, "tailscale.crt");
  const keyFile = join(dir, "tailscale.key");
  const fresh = existsSync(certFile) && existsSync(keyFile) && Date.now() - statSync(certFile).mtimeMs < 30 * 24 * 3600 * 1000;
  if (!fresh) {
    try {
      await run(tailscaleBinary(), ["cert", "--cert-file", certFile, "--key-file", keyFile, dnsName], { timeout: 60_000, env: TAILSCALE_ENV });
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: string };
      console.error(`tailscale cert failed: ${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`);
      if (!existsSync(certFile)) return null;
    }
  }
  return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
}
