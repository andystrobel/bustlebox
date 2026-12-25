// One binary, two roles (concept 3.1): the hub (with its own host) or a host
// that connects to a hub on another machine.
if (process.env.BUSTLEBOX_MODE === "host") await import("./host-main.ts");
else await import("./hub-main.ts");
export {};
