import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { type RunningRelay, startRelay } from "./server.js";

/** The Origin policy around the B-38 tests in server-hardening.test.ts: the status, and the opt-out. */

const relays: RunningRelay[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) {
		socket.terminate();
	}
	await Promise.all(relays.splice(0).map((relay) => relay.close()));
});

async function start(options: Parameters<typeof startRelay>[0] = {}): Promise<RunningRelay> {
	const relay = await startRelay({ ...options, port: 0 });
	relays.push(relay);
	return relay;
}

/** How a connection attempt ends: it opened, or the relay answered the upgrade with a status. */
function attempt(url: string, origin: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = new WebSocket(url, { headers: { Origin: origin } });
		sockets.push(socket);
		socket.once("open", () => resolve("opened"));
		socket.once("unexpected-response", (_req, res) => resolve(`refused ${res.statusCode ?? 0}`));
		socket.once("error", () => resolve("failed"));
	});
}

describe("relay: Origin policy", () => {
	// "null" is what a sandboxed frame or a file:// page sends; a page on this machine is still a page.
	it.each(["http://evil.example", "null", "http://localhost:3000", ""])(
		"answers 403 to an upgrade with Origin %j, on every plain listener",
		async (origin) => {
			const relay = await start();
			expect(await attempt(`ws://127.0.0.1:${relay.port}`, origin)).toBe("refused 403");
			if (relay.addresses.includes(`[::1]:${relay.port}`)) {
				expect(await attempt(`ws://[::1]:${relay.port}`, origin)).toBe("refused 403");
			}
		},
	);

	it("lets an upgrade with an Origin header open when started with allowBrowser", async () => {
		const relay = await start({ allowBrowser: true });
		expect(await attempt(`ws://127.0.0.1:${relay.port}`, "http://evil.example")).toBe("opened");
	});
});
