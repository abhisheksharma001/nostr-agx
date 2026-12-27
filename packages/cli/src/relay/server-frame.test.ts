import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { type RunningRelay, startRelay } from "./server.js";

/** The frame limit around the B-39 tests in server-hardening.test.ts: its edge, and life after it. */

const LIMIT = 128 * 1024;
const relays: RunningRelay[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) {
		socket.terminate();
	}
	await Promise.all(relays.splice(0).map((relay) => relay.close()));
});

async function start(): Promise<RunningRelay> {
	const relay = await startRelay({ port: 0 });
	relays.push(relay);
	return relay;
}

async function connect(port: number): Promise<WebSocket> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}`);
	sockets.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	return socket;
}

/** Sends a REQ and resolves with the verb of the next answer, or "closed <code>". */
function ask(socket: WebSocket): Promise<string> {
	return new Promise((resolve) => {
		socket.once("message", (data: RawData) => resolve((JSON.parse(data.toString()) as string[])[0] as string));
		socket.once("close", (code) => resolve(`closed ${code}`));
		socket.send(JSON.stringify(["REQ", "s", { kinds: [1059] }]));
	});
}

describe("relay: frame limit", () => {
	it("keeps a connection that sends a frame of exactly 128 KiB", async () => {
		const relay = await start();
		const socket = await connect(relay.port);
		// Not JSON, so the relay ignores it; only its size is being tested.
		socket.send("x".repeat(LIMIT));
		expect(await ask(socket)).toBe("EOSE");
	});

	it("closes on one byte more with 1009, and goes on serving others", async () => {
		const relay = await start();
		const socket = await connect(relay.port);
		const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
		socket.send("x".repeat(LIMIT + 1));
		expect(await closed).toBe(1009);
		expect(await ask(await connect(relay.port))).toBe("EOSE");
	});
});
