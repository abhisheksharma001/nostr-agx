/**
 * "last seen" per contact in `agx thread`: the time of the newest receipt from
 * that contact, on a throwaway local relay. The receipts are published by hand,
 * so this does not depend on who sends them or why.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReceiptStatus } from "@nostr-agx/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveProfile } from "../lib/config.js";
import { EXIT } from "../lib/errors.js";
import { loadIdentity } from "../lib/identity.js";
import { profileDir } from "../lib/paths.js";
import { MESSAGES_FILE, MessageStore } from "../lib/store/message-store.js";
import { createTransport, makeLogger } from "../lib/transport.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

let relay: RunningRelay;
let box: ReturnType<typeof sandbox>;
const npub: Record<string, string> = {};

beforeAll(async () => {
	relay = await startRelay({ port: 0 });
});

afterAll(async () => {
	await relay.close();
});

async function ok(...args: string[]): Promise<string> {
	const run = await agx(...args);
	expect(run.code, `agx ${args.join(" ")}\n${run.stdout}${run.stderr}`).toBe(EXIT.ok);
	return run.stdout;
}

beforeEach(async () => {
	relay.clear();
	box = sandbox();
	for (const name of ["alice", "bob", "eve"]) {
		await ok("--profile", name, "identity", "new");
		await ok("--profile", name, "config", "set", "relays", `ws://127.0.0.1:${relay.port}`);
		npub[name] = loadIdentity(name).npub;
	}
	await ok("--profile", "bob", "identity", "allow", npub.alice);
	await ok("--profile", "bob", "identity", "allow", npub.eve);
	await ok("--profile", "bob", "send", npub.alice, "hello");
});

afterEach(() => {
	vi.useRealTimers();
	box.restore();
});

function sent() {
	const [message] = new MessageStore(profileDir("bob")).listMessages({ direction: "out" });
	return message!;
}

/** `from` publishes a receipt to bob for bob's message, then bob pulls. */
async function receipt(from: string, status: ReceiptStatus, extra: { readAt?: string; refEventId?: string } = {}) {
	const transport = await createTransport(effectiveProfile(from), loadIdentity(from), makeLogger(false), {
		profileName: from,
	});
	const { ok: published } = await transport.publishReceipt(loadIdentity("bob").publicKey, {
		refEventId: extra.refEventId ?? sent().id,
		contextId: sent().contextId!,
		status,
		...(extra.readAt ? { readAt: extra.readAt } : {}),
	});
	expect(published).toBe(true);
	await transport.stop();
	await ok("--profile", "bob", "inbox", "--wait", "5");
}

async function thread(): Promise<{ text: string; json: Record<string, unknown> }> {
	const id = sent().contextId!;
	const text = await ok("--profile", "bob", "thread", id);
	const json = jsonDocuments(await ok("--profile", "bob", "--json", "thread", id)).at(-1);
	return { text, json: json as Record<string, unknown> };
}

/** The receipt's time is a whole second taken while it was published. */
function expectBetween(value: unknown, start: number): void {
	const at = Date.parse(value as string);
	expect(at).toBeGreaterThanOrEqual(Math.floor(start / 1000) * 1000);
	expect(at).toBeLessThanOrEqual(Date.now());
}

describe("agx thread: last seen", () => {
	it("says nothing and adds no field before any receipt", async () => {
		const { text, json } = await thread();
		expect(text).not.toContain("last seen");
		expect(json).not.toHaveProperty("lastSeenAt");
	});

	it("shows the time the receipt was sent, not the wrap's backdated time", async () => {
		const start = Date.now();
		await receipt("alice", "read");
		const { text, json } = await thread();
		expectBetween(json.lastSeenAt, start);
		expect(text).toContain(`last seen ${json.lastSeenAt as string}`);
		expect(text).toMatch(/SENT {2}to \S+ {2}read/);
	});

	it("counts a delivered receipt too, and keeps the messages as they were", async () => {
		const start = Date.now();
		await receipt("alice", "delivered");
		const { json } = await thread();
		expectBetween(json.lastSeenAt, start);
		expect((json.messages as object[])[0]).not.toHaveProperty("lastSeenAt");
		expect(readFileSync(join(profileDir("bob"), MESSAGES_FILE), "utf8")).not.toContain("lastSeen");
	});

	it("uses readAt on a read receipt, and ignores one from the future", async () => {
		const earlier = new Date(Date.now() - 60_000).toISOString();
		await receipt("alice", "read", { readAt: earlier });
		expect((await thread()).json.lastSeenAt).toBe(earlier);
		const start = Date.now();
		await receipt("alice", "read", { readAt: "2099-01-01T00:00:00.000Z" });
		expectBetween((await thread()).json.lastSeenAt, start);
	});

	it("never moves back to an older time", async () => {
		const start = Date.now();
		await receipt("alice", "delivered");
		const newest = (await thread()).json.lastSeenAt;
		expectBetween(newest, start);
		await receipt("alice", "read", { readAt: new Date(start - 3_600_000).toISOString() });
		expect((await thread()).json.lastSeenAt).toBe(newest);
	});

	it("is not set for this contact by another contact's receipt", async () => {
		await receipt("eve", "read");
		expect((await thread()).json).not.toHaveProperty("lastSeenAt");
	});

	it("counts an allowed contact's receipt for something not in the history, such as a task", async () => {
		const start = Date.now();
		await receipt("alice", "delivered", { refEventId: "ab".repeat(32) });
		expectBetween((await thread()).json.lastSeenAt, start);
	});

	it("ignores an unrelated receipt from a contact who is no longer allowed", async () => {
		await ok("--profile", "bob", "identity", "deny", npub.alice);
		await receipt("alice", "delivered", { refEventId: "ab".repeat(32) });
		expect((await thread()).json).not.toHaveProperty("lastSeenAt");
	});
});
