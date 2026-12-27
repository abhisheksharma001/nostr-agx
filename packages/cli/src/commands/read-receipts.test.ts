/**
 * Read receipts for plain messages (opt-in `readReceipts`), end to end on a
 * throwaway local relay: bob sends, alice pulls through each of the four paths
 * that store a message (inbox, serve, the UI's sync and the gateway).
 *
 * The privacy rule under test: with the setting off, alice publishes nothing
 * at all. That is checked twice, on the transport call and on the relay itself.
 */
import { NostrTransport } from "@nostr-agx/nostr";
import { TASK_CONTENT_TYPE } from "@nostr-agx/core";
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveProfile } from "../lib/config.js";
import { EXIT } from "../lib/errors.js";
import { startGateway } from "../lib/gateway/gateway.js";
import { loadIdentity } from "../lib/identity.js";
import { deliveredReceiptSender } from "../lib/inbox.js";
import { configPath, profileDir } from "../lib/paths.js";
import { toHexPubkey } from "../lib/peer.js";
import { MessageStore } from "../lib/store/message-store.js";
import { createTransport, makeLogger } from "../lib/transport.js";
import { createAgxSync } from "../lib/ui/agx-sync.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

let relay: RunningRelay;
let box: ReturnType<typeof sandbox>;
/** npub per profile. */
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
	for (const name of ["alice", "bob"]) {
		await ok("--profile", name, "identity", "new");
		await ok("--profile", name, "config", "set", "relays", `ws://127.0.0.1:${relay.port}`);
		npub[name] = loadIdentity(name).npub;
	}
	await ok("--profile", "alice", "identity", "allow", npub.bob);
	await ok("--profile", "bob", "identity", "allow", npub.alice);
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
	box.restore();
});

function spyReceipts() {
	return vi.spyOn(NostrTransport.prototype, "publishReceipt");
}

/** Bob sends alice one plain message. */
async function send(text: string): Promise<void> {
	await ok("--profile", "bob", "send", npub.alice, text);
}

function aliceStored(): string[] {
	return new MessageStore(profileDir("alice")).listMessages({ direction: "in" }).map((m) => m.text);
}

/** Bob pulls, then what `agx --json thread` says about each message he sent. */
async function bobSees(): Promise<(string | null)[]> {
	await ok("--profile", "bob", "inbox", "--wait", "5");
	return new MessageStore(profileDir("bob")).listMessages({ direction: "out" }).map((m) => m.deliveryStatus);
}

async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

/** Each way alice can receive: all four must end with the message stored. */
const paths: Record<string, (text: string) => Promise<void>> = {
	"agx inbox": async () => {
		await ok("--profile", "alice", "inbox", "--wait", "5");
	},
	"agx wait": async () => {
		await ok("--profile", "alice", "wait", "--timeout", "10");
	},
	"agx serve": async () => {
		await ok("--profile", "alice", "serve", "--once", "--no-reply");
	},
	"the UI's sync": async () => {
		const profile = effectiveProfile("alice");
		const store = new MessageStore(profileDir("alice"), undefined, { claimSpool: true });
		const sync = await createAgxSync({
			profileName: "alice",
			profile,
			identity: loadIdentity("alice"),
			store,
			allowed: new Set(profile.allow.map((entry) => toHexPubkey(entry, "allowlist entry"))),
			verbose: false,
		});
		try {
			await sync.sync();
		} finally {
			await sync.close();
		}
	},
	"agx gateway": async (text) => {
		const gateway = await startGateway({ profile: "alice", port: 0, pollIntervalMs: 200 });
		try {
			await until(() => aliceStored().includes(text));
		} finally {
			await gateway.close();
		}
	},
};

describe.each(Object.entries(paths))("a plain message received by %s", (_name, receive) => {
	it("with readReceipts off (the default), sends no receipt at all", async () => {
		await send("hello");
		const receipts = spyReceipts();
		const before = relay.events().length;
		await receive("hello");
		expect(aliceStored()).toEqual(["hello"]);
		expect(receipts).not.toHaveBeenCalled();
		// The gateway also publishes nothing else here: no subscription, no card.
		expect(relay.events().length).toBe(before);
		expect(await bobSees()).toEqual(["sent"]);
	});

	it("with readReceipts on, the sender's thread shows delivered", async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
		await send("hello");
		const receipts = spyReceipts();
		await receive("hello");
		expect(receipts).toHaveBeenCalledTimes(1);
		expect(await bobSees()).toEqual(["delivered"]);
	});

	it("with readReceipts on, sends nothing to a sender who is not on the allowlist", async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
		await ok("--profile", "alice", "identity", "deny", npub.bob);
		await send("hello");
		const receipts = spyReceipts();
		const before = relay.events().length;
		if (_name === "agx gateway") {
			// Nothing is stored for a held sender, so wait for it to be held.
			const gateway = await startGateway({ profile: "alice", port: 0, pollIntervalMs: 200 });
			try {
				await until(() => new MessageStore(profileDir("alice")).listHeld().length === 1);
			} finally {
				await gateway.close();
			}
		} else {
			await receive("hello");
		}
		expect(new MessageStore(profileDir("alice")).listHeld()).toHaveLength(1);
		expect(receipts).not.toHaveBeenCalled();
		expect(relay.events().length).toBe(before);
	});
});

describe("delivered receipts, the edges", () => {
	beforeEach(async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
	});

	it("is sent once: pulling again sends no second receipt", async () => {
		await send("hello");
		const receipts = spyReceipts();
		await paths["agx inbox"]!("hello");
		await paths["agx inbox"]!("hello");
		expect(receipts).toHaveBeenCalledTimes(1);
	});

	it("turning the setting on later sends nothing for messages already stored", async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "off");
		await send("hello");
		const receipts = spyReceipts();
		await paths["agx inbox"]!("hello");
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
		await paths["agx inbox"]!("hello");
		expect(receipts).not.toHaveBeenCalled();
	});

	it("sends nothing for task traffic that lands in the history", async () => {
		const transport = await createTransport(effectiveProfile("bob"), loadIdentity("bob"), makeLogger(false), {
			profileName: "bob",
		});
		await transport.publishMessage(loadIdentity("alice").publicKey, {
			text: "not a real envelope",
			contentType: TASK_CONTENT_TYPE,
		});
		await transport.stop();
		const receipts = spyReceipts();
		await paths["agx inbox"]!("not a real envelope");
		expect(aliceStored()).toEqual(["not a real envelope"]);
		expect(receipts).not.toHaveBeenCalled();
	});

	it("a receipt that cannot be published does not lose the message or fail the command", async () => {
		await send("hello");
		const receipts = spyReceipts().mockRejectedValue(new Error("relay down"));
		await paths["agx inbox"]!("hello");
		expect(receipts).toHaveBeenCalledTimes(1);
		expect(aliceStored()).toEqual(["hello"]);
	});

	it("reads the setting when it sends, so turning it off stops a running process", async () => {
		const receipts = spyReceipts();
		const gateway = await startGateway({ profile: "alice", port: 0, pollIntervalMs: 200 });
		try {
			await send("first");
			await until(() => receipts.mock.calls.length === 1);
			await ok("--profile", "alice", "config", "set", "readReceipts", "off");
			await send("second");
			await until(() => aliceStored().includes("second"));
		} finally {
			await gateway.close();
		}
		expect(receipts).toHaveBeenCalledTimes(1);
	});
});

describe("deliveredReceiptSender on its own", () => {
	const message = {
		from: "11".repeat(32),
		eventId: "22".repeat(32),
		createdAt: 1_800_000_000,
		text: "hello",
		contextId: "context",
		messageId: "message",
		autoDepth: null,
		subject: null,
		contentType: "text/plain",
	};

	it("never throws when the publish fails", async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
		const publishReceipt = vi.fn().mockRejectedValue(new Error("relay down"));
		await expect(deliveredReceiptSender("alice", { publishReceipt })(message)).resolves.toBeUndefined();
		expect(publishReceipt).toHaveBeenCalledTimes(1);
	});

	it("sends nothing, and does not throw, when the profile cannot be read", async () => {
		await ok("--profile", "alice", "config", "set", "readReceipts", "on");
		const publishReceipt = vi.fn().mockResolvedValue({ ok: true });
		const send = deliveredReceiptSender("alice", { publishReceipt });
		writeFileSync(configPath(), "{ not json");
		await expect(send(message)).resolves.toBeUndefined();
		expect(publishReceipt).not.toHaveBeenCalled();
	});
});
