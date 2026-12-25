import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";
import { DEFAULT_PORT } from "./config.ts";
import { TAILSCALE_ENV, tailscaleBinary, tailscaleSelf } from "./devices.ts";

const run = promisify(execFile);

/** HTTPS ports handed out for shared ports; 443 and 8443 are left to the user. */
const FIRST_PORT = 8444;
const LAST_PORT = 8543;

export interface PortShare {
  /** The address to give the user, reachable from every device in the tailnet. */
  url: string;
  httpsPort: number;
  /** true = this port was shared before; the address stays the same. */
  existing: boolean;
}

/** Whether something accepts connections on host:port right now. */
function listening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1500 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

async function tailscale(args: string[]): Promise<string> {
  const { stdout } = await run(tailscaleBinary(), args, { timeout: 20_000, env: TAILSCALE_ENV });
  return stdout;
}

/** The tailnet's HTTPS ports of this machine and where they lead (from `tailscale serve status`). */
async function served(): Promise<Map<number, string>> {
  const status = JSON.parse((await tailscale(["serve", "status", "--json"])) || "{}");
  const map = new Map<number, string>();
  for (const port of Object.keys(status?.TCP ?? {})) map.set(Number(port), "");
  for (const [hostPort, web] of Object.entries<any>(status?.Web ?? {})) {
    const port = Number(hostPort.split(":").pop());
    map.set(port, web?.Handlers?.["/"]?.Proxy ?? "");
  }
  return map;
}

function message(error: unknown): string {
  const e = error as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(error)).toString().trim().split("\n")[0]!.slice(0, 300);
}

/**
 * Makes a local port (a dev server) reachable for the user's other devices:
 * `tailscale serve` on an HTTPS port of this machine's Tailscale name, only
 * inside the tailnet (never Funnel). Sharing the same port again returns the
 * same address.
 */
export async function sharePort(port: number): Promise<PortShare> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid port");
  // Bustlebox's own ports: behind the proxy every request would look local to the hub.
  const own = Number(process.env.BUSTLEBOX_PORT ?? DEFAULT_PORT);
  if (port === own || port === own + 1 || port === DEFAULT_PORT || port === DEFAULT_PORT + 1) throw new Error("Bustlebox's own ports cannot be shared");
  const self = await tailscaleSelf();
  if (!self?.dnsName) throw new Error("Tailscale is not running or not signed in on this computer");
  // Dev servers often listen on ::1 only; "localhost" lets Tailscale reach both (it cannot take [::1]).
  const target = (await listening("127.0.0.1", port))
    ? `http://127.0.0.1:${port}`
    : (await listening("::1", port))
      ? `http://localhost:${port}`
      : null;
  if (!target) throw new Error(`nothing is listening on port ${port}; start the server first`);
  let ports: Map<number, string>;
  try {
    ports = await served();
  } catch (error) {
    throw new Error(`tailscale serve is not available: ${message(error)}`);
  }
  const url = (httpsPort: number) => `https://${self.dnsName}:${httpsPort}`;
  for (const [httpsPort, proxy] of ports) {
    if ([`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(proxy)) return { url: url(httpsPort), httpsPort, existing: true };
  }
  let httpsPort = FIRST_PORT;
  while (ports.has(httpsPort) && httpsPort <= LAST_PORT) httpsPort++;
  if (httpsPort > LAST_PORT) throw new Error("no free HTTPS port left; stop older shares first");
  try {
    await tailscale(["serve", "--bg", `--https=${httpsPort}`, target]);
  } catch (error) {
    const text = message(error);
    if (/https|cert/i.test(text)) {
      throw new Error(`${text}. HTTPS certificates must be switched on for the tailnet (Tailscale admin console → DNS).`);
    }
    throw new Error(text);
  }
  return { url: url(httpsPort), httpsPort, existing: false };
}

/** Ends a share made with sharePort (by its HTTPS port). Only ports from our range. */
export async function stopSharingPort(httpsPort: number): Promise<void> {
  if (!Number.isInteger(httpsPort) || httpsPort < FIRST_PORT || httpsPort > LAST_PORT) {
    throw new Error(`only shares on HTTPS ports ${FIRST_PORT}–${LAST_PORT} can be stopped here`);
  }
  try {
    await tailscale(["serve", `--https=${httpsPort}`, "off"]);
  } catch (error) {
    throw new Error(message(error));
  }
}
