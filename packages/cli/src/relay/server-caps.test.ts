import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { type RawData } from "ws";
import { type RunningRelay, startRelay } from "./server.js";

/** Each cap on a REQ and on the store, at the limit and one past it. */

// Signature checks are server.test.ts's subject. Skipping them lets 50,001 events in, unsigned.
vi.mock("nostr-tools", async (original) => ({
	...(await original<typeof import("nostr-tools")>()),
	verifyEvent: () => true,
}));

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

function next(socket: WebSocket): Promise<unknown[]> {
	return new Promise((resolve) => {
		socket.once("message", (data: RawData) => resolve(JSON.parse(data.toString()) as unknown[]));
	});
}

function send(socket: WebSocket, message: unknown[]): Promise<unknown[]> {
	const reply = next(socket);
	socket.send(JSON.stringify(message));
	return reply;
}

function event(id: string) {
	return { id, pubkey: "sender", created_at: 1_700_000_000, kind: 1059, tags: [], content: "", sig: "" };
}

/** A filter with `n` keys that matches any kind 1059 event without tags only when `n` is 1. */
function keys(n: number): Record<string, unknown> {
	return Object.fromEntries([["kinds", [1059]], ...Array.from({ length: n - 1 }, (_, i) => [`x${i}`, 1])]);
}

const list = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);

describe("relay: REQ caps", () => {
	it.each([
		["10 filters", Array.from({ length: 10 }, () => ({ kinds: [1059] }))],
		["32 keys in a filter", [keys(32)]],
		["256 ids", [{ ids: list(256) }]],
		["256 authors", [{ authors: list(256) }]],
		["256 kinds", [{ kinds: Array.from({ length: 256 }, (_, i) => i) }]],
		["256 tag values", [{ "#p": list(256) }]],
	])("answers a REQ with %s", async (_name, filters) => {
		const socket = await connect((await start()).port);
		expect(await send(socket, ["REQ", "s", ...filters])).toEqual(["EOSE", "s"]);
	});

	it.each([
		["11 filters", Array.from({ length: 11 }, () => ({ kinds: [1059] })), "error: too many filters"],
		["33 keys in a filter", [keys(33)], "error: too many filter keys"],
		["33 keys in the second filter", [{}, keys(33)], "error: too many filter keys"],
		["257 ids", [{ ids: list(257) }], "error: too many values in a filter"],
		["257 authors", [{ authors: list(257) }], "error: too many values in a filter"],
		["257 kinds", [{ kinds: Array.from({ length: 257 }, (_, i) => i) }], "error: too many values in a filter"],
		["257 tag values", [{ "#p": list(257) }], "error: too many values in a filter"],
		["a null filter", [null], "error: invalid filter"],
	])("closes a REQ with %s", async (_name, filters, reason) => {
		const socket = await connect((await start()).port);
		expect(await send(socket, ["REQ", "s", ...filters])).toEqual(["CLOSED", "s", reason]);
	});

	it("ends the subscription a refused REQ reuses the id of, and sends it nothing more", async () => {
		const relay = await start();
		const socket = await connect(relay.port);
		await send(socket, ["REQ", "s", { kinds: [1059] }]);
		await send(socket, ["REQ", "s", keys(33)]);
		// Every frame up to the last answer: a delivery to "s" comes after the OK.
		const seen: unknown[][] = [];
		const answered = new Promise<void>((resolve) => {
			socket.on("message", (data: RawData) => {
				seen.push(JSON.parse(data.toString()) as unknown[]);
				if (seen.at(-1)?.[0] === "EOSE") {
					resolve();
				}
			});
		});
		socket.send(JSON.stringify(["EVENT", event("a")]));
		socket.send(JSON.stringify(["REQ", "t", { ids: ["none"] }]));
		await answered;
		expect(seen).toEqual([
			["OK", "a", true, ""],
			["EOSE", "t"],
		]);
	});
});

describe("relay: subscription cap", () => {
	it("holds 32 per socket, lets one be replaced or freed, and refuses the 33rd", async () => {
		const relay = await start();
		const socket = await connect(relay.port);
		const req = (id: string) => send(socket, ["REQ", id, { ids: ["none"] }]);
		for (let i = 0; i < 32; i++) {
			expect(await req(`s${i}`)).toEqual(["EOSE", `s${i}`]);
		}
		expect(await req("s32")).toEqual(["CLOSED", "s32", "error: too many subscriptions"]);
		expect(await req("s0")).toEqual(["EOSE", "s0"]);
		await send(socket, ["CLOSE", "s1"]);
		expect(await req("s32")).toEqual(["EOSE", "s32"]);
		// A refused REQ that reuses an id frees its place.
		expect(await send(socket, ["REQ", "s0", keys(33)])).toEqual(["CLOSED", "s0", "error: too many filter keys"]);
		expect(await req("s33")).toEqual(["EOSE", "s33"]);
		// Per socket, not per relay.
		const other = await connect(relay.port);
		expect(await send(other, ["REQ", "s0", { ids: ["none"] }])).toEqual(["EOSE", "s0"]);
	});
});

describe("relay: store cap", () => {
	it("keeps 50,000 events and drops the one that arrived first", async () => {
		const relay = await start();
		const socket = await connect(relay.port);
		const feed = (from: number, to: number) =>
			new Promise<void>((resolve) => {
				let left = to - from;
				const count = () => {
					left -= 1;
					if (left === 0) {
						socket.off("message", count);
						resolve();
					}
				};
				socket.on("message", count);
				for (let i = from; i < to; i++) {
					socket.send(JSON.stringify(["EVENT", event(`e${i}`)]));
				}
			});

		await feed(0, 50_000);
		let ids = relay.events().map((stored) => stored.id);
		expect(ids.length).toBe(50_000);
		expect(ids.at(-1)).toBe("e0");

		await feed(50_000, 50_001);
		ids = relay.events().map((stored) => stored.id);
		expect(ids.length).toBe(50_000);
		expect(ids[0]).toBe("e50000");
		expect(ids.at(-1)).toBe("e1");
	}, 600_000);
});
