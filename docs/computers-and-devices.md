# Computers and devices

Bustlebox works on a single Mac out of the box. Linking several computers and your phone is
optional.

| Word | Meaning |
|---|---|
| **Hub** | The one computer that stores everything: agents, projects, history, memory, files, backups. |
| **Host** | A computer that runs agents, with its own folders and AI tools. The hub is always a host too. |
| **Device** | Anything paired with the hub: another computer acting as host, or a phone (a *remote control*: it controls everything, but nothing runs on it). |

Settings → *Computers and devices* lists every device with what it does: the hub shows
"Hub" and its number of agents, other Macs their number of agents, phones "Remote control".

## Three ways to use it

1. **One computer.** Install, open, done. That computer is its own hub and host.
2. **One computer, reachable from elsewhere.** Settings → *Computers and devices* →
   *Share with my other devices*. Then pair each device with a code (see below).
3. **Several computers.** Pick one as the hub (ideally one that is always on, e.g. a Mac
   mini) and switch sharing on there. On every other computer: *Connect to a hub*. Its
   agents keep running on that computer; everything is stored on the hub. When creating an
   agent you choose the computer it runs on. If that computer is offline, messages wait and
   run once it is back.

## Pairing a computer

1. On the hub: *Create pairing code* (8 characters, valid once, 10 minutes).
2. On the other computer: *Connect to a hub*. Bustlebox lists the hubs it finds in your
   Tailscale network; pick one (or type the hub's Tailscale name or `100.x` address), enter
   the code, *Connect*.
3. *Bring this computer's data along* (on by default) moves its agents, projects, history,
   memory and files to the hub. Off: the computer starts empty at the hub; its local data
   stays untouched.

*Disconnect* turns the computer back into its own hub with its local data. *Remove* on the
hub locks a device out at once.

## The phone

The hub serves the app as a web app. On the phone it runs in the browser over Tailscale and,
added to the home screen, behaves like an app with push notifications (approvals, routine
reports, replies; each can be switched off).

1. Switch on Tailscale on the phone (same account).
2. On the hub: *Pair phone* shows a QR code with the pairing code.
3. Scan it. On the iPhone, add Bustlebox to the home screen first and pair from there: a
   home-screen app has its own storage, so pairing in Safari would not reach it.

On Android the bar at the bottom of the screen (navigation or gesture bar) follows the
phone's light or dark setting, not the app's: Chrome does not let a web app change it. With
the app set to *System* both always match. Apps installed before version 0.6.68 had a white
bar fixed at install; Chrome updates that by itself after a while, or reinstall to get it now.

The phone needs HTTPS. The hub gets a certificate for its Tailscale name from Tailscale
(`tailscale cert`, renewed monthly) and serves it on port `47801`. Switch on *HTTPS
Certificates* under DNS in the Tailscale admin console.

## Network and security

- Requires [Tailscale](https://tailscale.com/download) on every device, signed in to the
  **same account**. Without Tailscale only the single-computer setup works; the settings
  page says so and links the download.
- The hub always listens on `127.0.0.1:47800` and, only when sharing is on, on its
  Tailscale address (`47800` HTTP, `47801` HTTPS). Never on the LAN or the internet.
- Traffic between computers is plain HTTP/WebSocket inside Tailscale, which encrypts every
  connection end to end (WireGuard).
- Three checks per device: it must be in the hub owner's tailnet (`tailscale whois`), it
  must have been paired with a one-time code, and it uses its own token (stored hashed on
  the hub, in the Keychain on a computer, in the web app's storage on a phone). Removing a device revokes the token immediately.
- Recommended in addition: a Tailscale access rule that only lets your own devices reach
  ports 47800–47801 of the hub.
- Hub discovery (`GET /api/hubs/discover`) asks `tailscale status` for this account's online
  machines and probes `/api/health` on port 47800 of each.

## Sharing a server an agent started

When an agent starts a dev server or a preview, it calls the hub tool `share_port`. If
Tailscale runs on the agent's computer, Bustlebox shares the port with
`tailscale serve` on that computer's Tailscale name and the agent gives you an address like
`https://mac-mini.tailnet.ts.net:8444` instead of `localhost:5173`. You can open it on your
phone or another computer; it is reachable only inside your tailnet (never Funnel).

- HTTPS ports 8444–8543 are used for this; sharing the same port again returns the same
  address. Existing `tailscale serve` entries are left alone.
- Servers that listen only on `::1` (Vite on macOS) work too.
- Without Tailscale (or without HTTPS certificates for the tailnet) the tool says so and the
  agent gives the `localhost` address.
- Dev servers that check the host name (Vite, Next.js) must allow `.ts.net`; the agent is
  told so.
- An agent ends a share with `share_port` and `stop`; shares otherwise stay, also across
  restarts, until `tailscale serve --https=<port> off`.

## Where agents run

An agent runs on exactly one computer. Its sessions, its workspace and its AI tool logins
are there; everything else is on the hub. Moving an agent to another computer copies its
workspace over. A guest agent on another computer than the project's owner cannot use the
project's folder (that path exists only on the owner's computer); it works in its own
workspace instead.
