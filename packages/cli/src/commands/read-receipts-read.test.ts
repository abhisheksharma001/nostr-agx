/**
 * `read` receipts (opt-in `readReceipts`), end to end on a throwaway local
 * relay. Alice marks a thread read; nothing is sent then. Her next connected
 * run sends the queued receipt, once.
 */
import { encodeTaskEnvelope, TASK_CONTENT_TYPE } from "@nostr-agx/core";
import { NostrTransport } from "@nostr-agx/nostr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveProfile } from "../lib/config.js";
import { EXIT } from "../lib/errors.js";
import { startGateway } from "../lib/gateway/gateway.js";
import { loadIdentity } from "../lib/identity.js";
import { sendOwedReadReceipts } from "../lib/inbox.js";
import { acquireLock } from "../lib/lock.js";
import { toHexPubkey } from "../lib/peer.js";
import { createTransport, makeLogger } from "../lib/transport.js";
import { profileDir } from "../lib/paths.js";
import { MessageStore } from "../lib/store/message-store.js";
import { createAgxStore } from "../lib/ui/agx-store.js";
import { createAgxSync } from "../lib/ui/agx-sync.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "../test/helpers.js";

let relay: RunningRelay;
let box: ReturnType<typeof sandbox>;
const npub: Record<string, string> = {};

// Real processes of work against a real relay, and `agx wait` runs out its own timeout.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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

const setting = (value: "on" | "off") => ok("--profile", "alice", "config", "set", "readReceipts", value);

function spyPublish() {
	return vi.spyOn(NostrTransport.prototype, "publishReceipt");
}

type Spy = ReturnType<typeof spyPublish>;

const reads = (spy: Spy) => spy.mock.calls.map((call) => call[1]).filter((receipt) => receipt.status === "read");

function inbound() {
	return new MessageStore(profileDir("alice")).listMessages({ direction: "in" });
}

/** Bob sends one message and alice pulls it, unread. Returns its thread id. */
async function arrive(text = "hello"): Promise<string> {
	await ok("--profile", "bob", "send", npub.alice, text);
	await ok("--profile", "alice", "inbox", "--wait", "5");
	const message = inbound().find((m) => m.text === text);
	return message!.contextId!;
}

const markRead = (contextId: string) => ok("--profile", "alice", "thread", contextId, "--mark-read");

async function bobSees(): Promise<(string | null)[]> {
	await ok("--profile", "bob", "inbox", "--wait", "5");
	return new MessageStore(profileDir("bob")).listMessages({ direction: "out" }).map((m) => m.deliveryStatus);
}

function allowedHex(): Set<string> {
	return new Set(effectiveProfile("alice").allow.map((entry) => toHexPubkey(entry, "allowlist entry")));
}

async function uiSync(store: MessageStore): Promise<void> {
	const sync = await createAgxSync({
		profileName: "alice",
		profile: effectiveProfile("alice"),
		identity: loadIdentity("alice"),
		store,
		allowed: allowedHex(),
		verbose: false,
	});
	try {
		await sync.sync();
	} finally {
		await sync.close();
	}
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

/** Each connected run that sends what is queued. */
const runs: Record<string, (spy: Spy) => Promise<void>> = {
	"agx inbox": async () => {
		await ok("--profile", "alice", "inbox", "--wait", "5");
	},
	"agx wait": async () => {
		await ok("--profile", "alice", "wait", "--timeout", "1");
	},
	"agx serve": async () => {
		await ok("--profile", "alice", "serve", "--once", "--no-reply");
	},
	"the UI's sync": async () => {
		await uiSync(new MessageStore(profileDir("alice"), undefined, { claimSpool: true }));
	},
	"agx gateway": async (spy) => {
		const before = reads(spy).length;
		const gateway = await startGateway({ profile: "alice", port: 0, pollIntervalMs: 100 });
		try {
			await until(() => reads(spy).length > before);
			// Several more polls, to catch a second send.
			await new Promise((r) => setTimeout(r, 600));
		} finally {
			await gateway.close();
		}
	},
};

describe.each(Object.entries(runs))("a thread marked read, sent by %s", (name, run) => {
	it("shows read to the sender, and is sent once", async () => {
		await setting("on");
		const thread = await arrive();
		const spy = spyPublish();
		await markRead(thread);
		await run(spy);
		expect(reads(spy)).toHaveLength(1);
		expect(reads(spy)[0]).toMatchObject({ contextId: thread, readAt: inbound()[0]!.readAt });
		if (name !== "agx gateway") {
			await run(spy);
		}
		await ok("--profile", "alice", "inbox", "--wait", "5");
		expect(reads(spy)).toHaveLength(1);
		expect(await bobSees()).toEqual(["read"]);
	});

	it("sends no read receipt with readReceipts off (the default)", async () => {
		const thread = await arrive();
		const spy = spyPublish();
		const before = relay.events().length;
		await markRead(thread);
		if (name === "agx gateway") {
			const gateway = await startGateway({ profile: "alice", port: 0, pollIntervalMs: 100 });
			await new Promise((r) => setTimeout(r, 1500));
			await gateway.close();
		} else {
			await run(spy);
		}
		expect(spy).not.toHaveBeenCalled();
		expect(relay.events().length).toBe(before);
	});
});

describe("queued read receipts, the edges", () => {
	it("thread --mark-read connects to nothing", async () => {
		await setting("on");
		const thread = await arrive();
		const spy = spyPublish();
		const before = relay.events().length;
		await ok("--profile", "alice", "config", "set", "relays", "ws://127.0.0.1:1");
		await markRead(thread);
		expect(spy).not.toHaveBeenCalled();
		expect(relay.events().length).toBe(before);
	});

	it("off when marked, on later: nothing is sent", async () => {
		const thread = await arrive();
		await markRead(thread);
		await setting("on");
		const spy = spyPublish();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});

	it("on when marked, off before the next run: nothing is sent, also after turning it on again", async () => {
		await setting("on");
		const thread = await arrive();
		await markRead(thread);
		await setting("off");
		const spy = spyPublish();
		await runs["agx inbox"]!(spy);
		await setting("on");
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});

	it("marking the same thread again queues nothing", async () => {
		await setting("on");
		const thread = await arrive();
		const spy = spyPublish();
		await markRead(thread);
		await runs["agx inbox"]!(spy);
		await markRead(thread);
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toHaveLength(1);
	});

	it("two runs overlapping in one process send it once", async () => {
		await setting("on");
		const thread = await arrive();
		await markRead(thread);
		const spy = spyPublish();
		const store = new MessageStore(profileDir("alice"), undefined, { claimSpool: true });
		await Promise.all([uiSync(store), uiSync(store)]);
		expect(reads(spy)).toHaveLength(1);
	});

	it("a sender removed from the allowlist gets nothing", async () => {
		await setting("on");
		const thread = await arrive();
		await markRead(thread);
		await ok("--profile", "alice", "identity", "deny", npub.bob);
		const spy = spyPublish();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});

	it("marked while another process holds the store: queued, then sent", async () => {
		await setting("on");
		const thread = await arrive();
		const spy = spyPublish();
		const release = acquireLock("alice");
		try {
			await markRead(thread);
		} finally {
			release();
		}
		await runs["agx inbox"]!(spy);
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toHaveLength(1);
	});

	it("a send that fails is kept and tried again, then sent once", async () => {
		await setting("on");
		const thread = await arrive();
		await markRead(thread);
		const spy = spyPublish().mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(new Error("relay down"));
		await runs["agx inbox"]!(spy);
		await runs["agx inbox"]!(spy);
		await runs["agx inbox"]!(spy);
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toHaveLength(3);
		expect(await bobSees()).toEqual(["read"]);
	});

	function markInUi(thread: string): void {
		const store = new MessageStore(profileDir("alice"), undefined, { claimSpool: true });
		createAgxStore({
			dir: profileDir("alice"),
			store,
			allowed: allowedHex(),
			loadAllow: () => [...allowedHex()],
			changeAllow: () => undefined,
			readReceipts: () => effectiveProfile("alice").readReceipts,
		}).markThreadRead(thread);
	}

	it("marking read in the UI queues it too", async () => {
		await setting("on");
		const thread = await arrive();
		const spy = spyPublish();
		markInUi(thread);
		expect(spy).not.toHaveBeenCalled();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toHaveLength(1);
	});

	it("off when marked in the UI, on later: nothing is sent", async () => {
		const thread = await arrive();
		markInUi(thread);
		await setting("on");
		const spy = spyPublish();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});

	it("off when marked while the store is held, on later: nothing is sent", async () => {
		const thread = await arrive();
		const release = acquireLock("alice");
		try {
			await markRead(thread);
		} finally {
			release();
		}
		await setting("on");
		const spy = spyPublish();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});
});

describe("task messages get no read receipt", () => {
	/** A task-labelled message no handler takes: it lands in the history like any other. */
	async function sendTaskLabelled(): Promise<void> {
		const transport = await createTransport(effectiveProfile("bob"), loadIdentity("bob"), makeLogger(false), {
			profileName: "bob",
		});
		await transport.publishMessage(loadIdentity("alice").publicKey, {
			text: "not a real envelope",
			contentType: TASK_CONTENT_TYPE,
			contextId: "task-thread",
		});
		await transport.stop();
	}

	it("stored from an allowed sender, then marked read", async () => {
		await setting("on");
		await sendTaskLabelled();
		await runs["agx inbox"]!(spyPublish());
		const spy = spyPublish();
		await markRead("task-thread");
		expect(inbound()[0]!.readAt).not.toBeNull();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});

	it("held first, released when the sender is allowed, then marked read", async () => {
		await setting("on");
		await ok("--profile", "alice", "identity", "deny", npub.bob);
		await sendTaskLabelled();
		await runs["agx inbox"]!(spyPublish());
		await ok("--profile", "alice", "held", "allow", npub.bob);
		const spy = spyPublish();
		await markRead("task-thread");
		expect(inbound()[0]!.readAt).not.toBeNull();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});
});

describe("the queue gives up, stays small and never holds up the poll", () => {
	/** Alice's store with these message ids owed a receipt, all to bob unless a peer is given. */
	async function owing(ids: string[], peer = npub.bob!): Promise<MessageStore> {
		await setting("on");
		const store = new MessageStore(profileDir("alice"));
		for (const id of ids) {
			store.oweReadReceipt({ id, peer, contextId: "thread", readAt: new Date().toISOString() });
		}
		store.flush();
		return store;
	}

	const send = (store: MessageStore, publishReceipt: () => Promise<unknown>, debug = vi.fn()) =>
		sendOwedReadReceipts({
			profileName: "alice",
			store,
			transport: { publishReceipt: publishReceipt as never },
			allowed: new Set([toHexPubkey(npub.bob!, "peer")]),
			logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		});

	const stillOwed = () => new MessageStore(profileDir("alice")).owedReadReceipts().map((owed) => owed.id);

	it("drops an entry whose peer will not parse", async () => {
		const store = await owing(["one"], "not-a-key");
		const publish = vi.fn(async () => ({ ok: true }));
		const debug = vi.fn();
		await send(store, publish, debug);
		expect(publish).not.toHaveBeenCalled();
		expect(stillOwed()).toEqual([]);
		expect(debug).toHaveBeenCalledTimes(1);
	});

	it("drops an entry after three failed sends, with one debug log", async () => {
		await owing(["one"]);
		const publish = vi.fn(async () => ({ ok: false }));
		const debug = vi.fn();
		for (const left of [["one"], ["one"], [], []]) {
			// A fresh store each time, so the count has to survive on disk.
			await send(new MessageStore(profileDir("alice")), publish, debug);
			expect(stillOwed()).toEqual(left);
		}
		expect(publish).toHaveBeenCalledTimes(3);
		expect(debug).toHaveBeenCalledTimes(1);
	});

	it("keeps at most 500, dropping the oldest", async () => {
		await owing(Array.from({ length: 502 }, (_, i) => `id-${i}`));
		const owed = stillOwed();
		expect(owed).toHaveLength(500);
		expect(owed[0]).toBe("id-2");
	});

	it("returns when a send hangs, and keeps the rest for later", async () => {
		const store = await owing(["one", "two"]);
		const publish = vi.fn(() => new Promise<never>(() => {}));
		await send(store, publish);
		expect(publish).toHaveBeenCalledTimes(1);
		// "one" is still in flight, so only "two" waits in the queue.
		expect(stillOwed()).toEqual(["two"]);
	});
});

describe("a slow send is not a failed send", () => {
	/** A run like the lock holder's: it takes what a late send queued. */
	async function run(publishReceipt: () => Promise<{ ok: boolean }>): Promise<void> {
		await sendOwedReadReceipts({
			profileName: "alice",
			store: new MessageStore(profileDir("alice"), undefined, { claimSpool: true }),
			transport: { publishReceipt: publishReceipt as never },
			allowed: new Set([toHexPubkey(npub.bob!, "peer")]),
		});
	}

	/** Answers after the 2 s budget of one run. */
	const slow = (ok: boolean) =>
		vi.fn(() => new Promise<{ ok: boolean }>((resolve) => setTimeout(resolve, 3_000, { ok })));

	async function owe(): Promise<void> {
		await setting("on");
		const store = new MessageStore(profileDir("alice"));
		store.oweReadReceipt({ id: "one", peer: npub.bob!, contextId: "thread", readAt: new Date().toISOString() });
		store.flush();
	}

	const late = () => new Promise((resolve) => setTimeout(resolve, 2_000));
	const stillOwed = () => new MessageStore(profileDir("alice")).owedReadReceipts().map((owed) => owed.id);

	it("is sent once when it works in the end", async () => {
		await owe();
		const publish = slow(true);
		await run(publish);
		await run(publish);
		await late();
		await run(publish);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(stillOwed()).toEqual([]);
	});

	it("is tried again only once it has really failed", async () => {
		await owe();
		const publish = slow(false);
		await run(publish);
		await run(publish);
		expect(publish).toHaveBeenCalledTimes(1);
		await late();
		expect(stillOwed()).toEqual(["one"]);
		await run(publish);
		expect(publish).toHaveBeenCalledTimes(2);
		await late();
	});
});

describe("a task message stored before it was labelled", () => {
	it("gets no read receipt", async () => {
		await setting("on");
		const transport = await createTransport(effectiveProfile("bob"), loadIdentity("bob"), makeLogger(false), {
			profileName: "bob",
		});
		// No task content type, so no label: what an older version left behind.
		await transport.publishMessage(loadIdentity("alice").publicKey, {
			text: encodeTaskEnvelope({ t: "cancel", taskId: "old" }),
			contextId: "old-task",
		});
		await transport.stop();
		await runs["agx inbox"]!(spyPublish());
		const spy = spyPublish();
		await markRead("old-task");
		expect(inbound()[0]!.readAt).not.toBeNull();
		await runs["agx inbox"]!(spy);
		expect(reads(spy)).toEqual([]);
	});
});
