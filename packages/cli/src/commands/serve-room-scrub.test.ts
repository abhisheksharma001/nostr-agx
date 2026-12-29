import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { aesRoomCipher, BuzzClient, encodeRoomKey, generateRoomKey, postStatus, ROOM_CHAT_KIND, toRoomMessage } from "@nostr-agx/buzz";
import { AgxClient, AgxPublicError } from "@nostr-agx/core";
import { generateKeypair, hexToBytes, localSigner, NostrTransport } from "@nostr-agx/nostr";
import kleur from "kleur";
import { nip19 } from "nostr-tools";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateProfile } from "../lib/config.js";
import { createIdentity, type IdentityFile, saveIdentity } from "../lib/identity.js";
import { runCli } from "../program.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "../test/helpers.js";
import { type MockBuzzRelay, startMockBuzzRelay } from "../test/mock-buzz-relay.js";

// Whatever `agx serve` posts to a room is read by everyone in it. A secret key in text that a
// handler wrote is replaced before the line is sealed or signed. A public key and an event id
// are not touched.
//
// Every key here is made when the test runs, from a throwaway key.

const ROOM = "room-scrub-test";
const MARK = "[redacted]";
const EVENT_ID = "ab".repeat(32);
const WAIT = { timeout: 30_000 };

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
let own: IdentityFile;
let ownNsec: string;
/** The peer that asks `agx serve` for a task, and the one its handler addresses. */
let requester: AgxClient;
let peerKey: string;
let person: BuzzClient | undefined;
let stopServe: (() => Promise<void>) | undefined;

beforeAll(() => {
	kleur.enabled = false;
});

beforeEach(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();
	own = createIdentity();
	ownNsec = nip19.nsecEncode(hexToBytes(own.secretKeyHex));
	saveIdentity("default", own);
	const { secretKey, publicKey } = generateKeypair();
	peerKey = publicKey;
	const transport = await NostrTransport.create({
		signer: localSigner(secretKey),
		relays: [`ws://127.0.0.1:${relay.port}`],
		ws: WebSocket,
	});
	requester = new AgxClient({ transport, startCursor: Math.floor(Date.now() / 1000) - 60 });
	updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`], allow: [peerKey] });
}, 60_000);

afterEach(async () => {
	await stopServe?.();
	stopServe = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	await requester.stop();
	person?.close();
	person = undefined;
	await buzz.close();
	await relay.close();
	box.restore();
}, 60_000);

/** The profile's own secret key in the ways a handler could write it. */
const secrets = () => `${own.secretKeyHex} ${own.secretKeyHex.toUpperCase()} ${ownNsec} nostr:${ownNsec.toUpperCase()}`;
const SCRUBBED = `${MARK} ${MARK} ${MARK} nostr:${MARK}`;
/** The 64-hex values and names a room line can rightly carry. */
const plain = () => `${own.publicKey} ${own.npub} ${EVENT_ID}`;

const chatEvents = () => buzz.storedEvents().filter((event) => event.kind === ROOM_CHAT_KIND);
/** The text of every chat line in the room. */
const lines = () => chatEvents().map((event) => event.content);
const tagOf = (content: string, name: string) =>
	chatEvents()
		.find((event) => event.content === content)
		?.tags.find((tag) => tag[0] === name)?.[1];

/** No event sent to the room, in its text or in a tag, holds the secret key in any case. */
function expectNoSecret(): void {
	const wire = JSON.stringify(buzz.storedEvents()).toLowerCase();
	expect(wire).not.toContain(own.secretKeyHex);
	expect(wire).not.toContain(ownNsec.toLowerCase());
}

/** Runs `serve --once --room` with `body` as the handler of one capability, which the peer asks for. */
async function runTask(body: string, ...flags: string[]): Promise<void> {
	const path = join(box.home, "handler.mjs");
	writeFileSync(path, `export default { "room.work": async (_payload, _task, ctx) => { ${body} } };\n`);
	const before = relay.events().length;
	requester.request(own.publicKey, "room.work", {}, { timeoutMs: 120_000 }).catch(() => undefined);
	await vi.waitFor(() => expect(relay.events().length).toBeGreaterThan(before), WAIT);
	const run = await agx("serve", "--once", "--no-reply", "--handler", path, "--room", ROOM, "--room-relay", buzz.url, ...flags);
	expect(run.code, run.stderr).toBe(0);
}

/** Start `agx serve --room-listen` with `hook` as its `room.message`, and a person in the room. */
async function listen(hook: string): Promise<(text: string) => Promise<void>> {
	const path = join(box.home, "handler.mjs");
	writeFileSync(path, `export default { "room.message": (message) => { ${hook} } };\n`);
	person = new BuzzClient({
		url: buzz.url,
		signer: localSigner(hexToBytes(createIdentity().secretKeyHex)),
		wsImpl: WebSocket,
	});
	await person.connect();
	const output: string[] = [];
	const record = (...args: unknown[]) => {
		output.push(args.map(String).join(" "));
	};
	vi.spyOn(console, "log").mockImplementation(record);
	vi.spyOn(console, "error").mockImplementation(record);
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
	const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
	const added = (signal: "SIGINT" | "SIGTERM") =>
		process.listeners(signal).filter((listener) => !before[signal].includes(listener));

	const done = runCli(["serve", "--handler", path, "--room", ROOM, "--room-relay", buzz.url, "--room-listen", "--poll-interval", "100"]);
	await vi.waitFor(() => {
		expect(buzz.subscriptionCount(), output.join("\n")).toBe(1);
		expect(added("SIGTERM"), output.join("\n")).toHaveLength(1);
	}, WAIT);

	stopServe = async () => {
		added("SIGTERM")[0]?.("SIGTERM");
		await done;
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 20_000 });
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			for (const listener of added(signal)) {
				process.removeListener(signal, listener);
			}
		}
	};
	return async (text: string) => {
		const posted = await postStatus(person as BuzzClient, { h: ROOM, text });
		expect(posted.ok).toBe(true);
	};
}

describe("agx serve --room: what a task handler puts in the room", () => {
	it("has the profile's own secret key replaced in log, progress, notify and dispatch lines", async () => {
		const text = secrets();
		await runTask(
			[
				`await ctx.log(${JSON.stringify(`log ${text}`)});`,
				`await ctx.progress(50, ${JSON.stringify(`progress ${text}`)});`,
				`await ctx.notify(${JSON.stringify(peerKey)}, ${JSON.stringify(`notify ${text}`)});`,
				`await ctx.spawn(${JSON.stringify(`spawn ${text}`)}, {}, { mode: "existing" }).catch(() => undefined);`,
				"return { ok: true };",
			].join(" "),
		);

		expectNoSecret();
		expect(lines()).toContain(`default: log ${SCRUBBED}`);
		expect(lines()).toContain(`default: progress ${SCRUBBED}`);
		expect(lines()).toContain(`default: notify ${SCRUBBED}`);
		expect(lines()).toContain(`default: dispatch: looking for an agent serving "spawn ${SCRUBBED}"`);
	}, 180_000);

	it("has it replaced in the public error message of a failed task", async () => {
		// The room repeats only an error of this very class, which the handler module cannot import.
		vi.stubGlobal("PublicError", AgxPublicError);
		await runTask(`throw new globalThis.PublicError(${JSON.stringify(`no such key ${secrets()}`)});`);

		expectNoSecret();
		expect(lines().filter((line) => line.endsWith(`: no such key ${SCRUBBED}`))).toHaveLength(1);
	}, 180_000);

	it("sends no line that is addressed to the secret key itself", async () => {
		await runTask(
			`await ctx.notify(${JSON.stringify(own.secretKeyHex)}, "by secret"); await ctx.log("after"); return { ok: true };`,
		);

		expectNoSecret();
		expect(lines()).toContain("default: after");
		expect(lines()).not.toContain("default: by secret");
	}, 180_000);

	it("has it replaced before the line is sealed, in a sealed room", async () => {
		const key = generateRoomKey();
		await runTask(`await ctx.log(${JSON.stringify(`sealed ${secrets()}`)}); return { ok: true };`, "--room-key", encodeRoomKey(key));

		const opened = chatEvents().map((event) => toRoomMessage(event, aesRoomCipher(key)));
		expect(opened.map((message) => [message.sealed, message.undecryptable === true])).toEqual(opened.map(() => [true, false]));
		const text = opened.map((message) => message.content).join("\n").toLowerCase();
		expect(text).not.toContain(own.secretKeyHex);
		expect(text).not.toContain(ownNsec.toLowerCase());
		expect(opened.map((message) => message.content)).toContain(`default: sealed ${SCRUBBED}`);
	}, 180_000);

	it("keeps a public key, an npub and an event id as they are", async () => {
		const text = plain();
		await runTask(
			[
				`await ctx.log(${JSON.stringify(`log ${text}`)});`,
				`await ctx.progress(50, ${JSON.stringify(`progress ${text}`)});`,
				`await ctx.notify(${JSON.stringify(peerKey)}, ${JSON.stringify(`notify ${text}`)});`,
				"return { ok: true };",
			].join(" "),
		);

		expect(lines()).toContain(`default: log ${text}`);
		expect(lines()).toContain(`default: progress ${text}`);
		expect(lines()).toContain(`default: notify ${text}`);
		expect(tagOf(`default: notify ${text}`, "to")).toBe(peerKey);
	}, 180_000);
});

describe("agx serve --room-listen: the answer posted back to the room", () => {
	it("has the profile's own secret key replaced, in the text and in the status", async () => {
		const say = await listen(
			[
				`if (message.text === "one") return ${JSON.stringify(`answer ${secrets()}`)};`,
				`if (message.text === "two") return { text: ${JSON.stringify(`object ${secrets()}`)}, status: ${JSON.stringify(ownNsec)} };`,
				`if (message.text === "three") return { text: "by secret", to: ${JSON.stringify(own.secretKeyHex)} };`,
				'return "done";',
			].join(" "),
		);
		for (const text of ["one", "two", "three", "four"]) {
			await say(text);
		}
		// Answers are posted in order, so the others are in the room by the time this one is.
		await vi.waitFor(() => expect(lines()).toContain("default: done"), WAIT);

		expectNoSecret();
		expect(lines()).toContain(`default: answer ${SCRUBBED}`);
		expect(lines()).toContain(`default: object ${SCRUBBED}`);
		expect(tagOf(`default: object ${SCRUBBED}`, "status")).toBe(MARK);
		expect(lines()).not.toContain("default: by secret");
	}, 120_000);

	it("keeps a public key, an npub and an event id as they are", async () => {
		const say = await listen(`return { text: ${JSON.stringify(plain())}, status: "agent", to: message.from };`);
		await say("who");
		const line = `default: ${plain()}`;
		await vi.waitFor(() => expect(lines()).toContain(line), WAIT);

		expect(tagOf(line, "status")).toBe("agent");
		expect(tagOf(line, "to")).toBe(chatEvents().find((event) => event.content === "who")?.pubkey);
	}, 120_000);

});
