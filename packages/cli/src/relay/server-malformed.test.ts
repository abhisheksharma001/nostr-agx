import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { type RunningRelay, startRelay } from "./server.js";

/** One small, valid-JSON frame must not end the relay. */

const relays: RunningRelay[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const socket of sockets.splice(0)) {
		socket.terminate();
	}
	await Promise.all(relays.splice(0).map((relay) => relay.close()));
});

async function connect(port: number): Promise<WebSocket> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}`);
	sockets.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	return socket;
}

function ask(socket: WebSocket, frame: string): Promise<unknown[]> {
	return new Promise((resolve) => {
		socket.once("message", (data: RawData) => resolve(JSON.parse(data.toString()) as unknown[]));
		socket.send(frame);
	});
}

const secretKey = generateSecretKey();

function publish(content: string): string {
	const event = finalizeEvent({ kind: 1059, created_at: 1_700_000_000, tags: [], content }, secretKey);
	return JSON.stringify(["EVENT", event]);
}

/** A relay holding one event, so that a filter is really run against something. */
async function seeded(): Promise<{ relay: RunningRelay; socket: WebSocket }> {
	const relay = await startRelay({ port: 0 });
	relays.push(relay);
	const socket = await connect(relay.port);
	expect((await ask(socket, publish("seed")))[2]).toBe(true);
	return { relay, socket };
}

const deep = `${"[".repeat(60_000)}${"]".repeat(60_000)}`;

describe("relay: malformed frames", () => {
	it.each([
		['{"ids":1}'],
		['{"kinds":{}}'],
		['{"authors":true}'],
		// An object that cannot be turned into a number.
		['{"limit":{"valueOf":1,"toString":1}}'],
	])("closes a REQ with the filter %s and keeps serving", async (filter) => {
		const { relay, socket } = await seeded();
		expect(await ask(socket, `["REQ","s",${filter}]`)).toEqual(["CLOSED", "s", "error: invalid filter"]);
		expect((await ask(await connect(relay.port), publish("after")))[2]).toBe(true);
	});

	it.each([
		["REQ with a deeply nested id", `["REQ",${deep},{}]`],
		["CLOSE with a deeply nested id", `["CLOSE",${deep}]`],
		["REQ with no id", '["REQ"]'],
		["CLOSE with a number for an id", '["CLOSE",1]'],
	])("answers a %s with a NOTICE and keeps serving", async (_name, frame) => {
		const { relay, socket } = await seeded();
		expect(await ask(socket, frame)).toEqual(["NOTICE", "error: subscription id must be a string"]);
		expect((await ask(await connect(relay.port), publish("after")))[2]).toBe(true);
	});
});
