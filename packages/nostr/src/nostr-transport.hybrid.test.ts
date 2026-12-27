import { buildExchangePayload } from "@nostr-agx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 part B at the transport: hybrid is opt-in (an ML-KEM key in the
// config), a hybrid sender seals with `nip44+mlkem768` to a peer whose card
// lists it with a key, and once it has seen a peer advertise hybrid it refuses
// to fall back to `nip44` for that peer unless a NEWER signed card withdrew it.
// Relays and the card lookup are replaced; the card lookup returns the
// encryption view `parsePeerEncryption` would produce.

const publishToRelays = vi.fn();
const resolvePeerCard = vi.fn();
const pollInbox = vi.fn();
type View = {
	schemes?: string[];
	mlKem768PublicKey: Uint8Array | null;
	createdAt: number;
} | null;
let view: View = null;
let reachable = true;
/** Whether every relay asked answered; undefined: the field is left out. */
let complete: boolean | undefined;
const listenEvents = vi.fn(
	async (..._args: unknown[]): Promise<
		Array<{ close(): void; relay: { close(): void } }>
	> => [],
);

vi.mock("nostr-tools/relay", () => ({ useWebSocketImplementation: vi.fn() }));
vi.mock("./relay-pool", () => ({
	publishToRelays: (...args: unknown[]) => publishToRelays(...args),
	pollInbox: (...args: unknown[]) => pollInbox(...args),
	listenEvents: (...args: unknown[]) => listenEvents(...args),
}));
vi.mock("./discovery", async (importOriginal) => ({
	...(await importOriginal<typeof import("./discovery")>()),
	resolvePeerRelaysWithPins: async () => ({
		relays: [],
		pins: new Map<string, string[]>(),
	}),
	resolvePeerCardWithStatus: async (...args: unknown[]) => ({
		card: await resolvePeerCard(...args),
		reachable,
		encryption: view,
		...(complete === undefined ? {} : { complete }),
	}),
}));

import {
	type Event,
	generateSecretKey,
	getPublicKey,
	nip44,
} from "nostr-tools";
import { HYBRID_ENCRYPTION } from "./encryption";
import { signMessageEvent } from "./events";
import { createRumor, unwrapRumor, unwrapRumorDetailed, wrapRumor } from "./giftwrap";
import {
	generateMlKemKeyPair,
	HYBRID_SCHEME,
	MLKEM_KEY_TAG,
	mlKemPublicKeyToBase64,
} from "./hybrid";
import { MESSAGE_KIND } from "./kinds";
import {
	createMemoryHybridSeenStore,
	HYBRID_INBOUND_SEEN_MAX,
	type HybridSeenStore,
} from "./hybrid-seen";
import {
	__resetHybridSeenForTests,
	__resetPeerRelayCacheForTests,
	NostrTransport,
} from "./nostr-transport";
import { type AgxSigner, localSigner } from "./signer";

const peerSecret = generateSecretKey();
const PEER = getPublicKey(peerSecret);
const peerKem = generateMlKemKeyPair();
const ourKem = generateMlKemKeyPair();

function countingSigner(secret = generateSecretKey()) {
	const inner = localSigner(secret);
	const calls = { encrypt: 0, sign: 0 };
	const signer: AgxSigner = {
		...inner,
		signEvent: (t) => {
			calls.sign++;
			return inner.signEvent(t);
		},
		nip44Encrypt: (p, x) => {
			calls.encrypt++;
			return inner.nip44Encrypt(p, x);
		},
	};
	return { signer, calls, secret };
}

async function setup(
	opts: {
		hybrid?: boolean;
		secret?: Uint8Array;
		logger?: { warn: (...a: unknown[]) => void };
		seenStore?: HybridSeenStore;
	} = {},
) {
	const { signer, calls, secret } = countingSigner(opts.secret);
	const transport = await NostrTransport.create({
		signer,
		relays: ["wss://ours.example"],
		logger: opts.logger,
		...(opts.hybrid
			? {
					mlKem: {
						secretKey: ourKem.secretKey,
						...(opts.seenStore ? { seenStore: opts.seenStore } : {}),
					},
				}
			: {}),
	});
	return { transport, calls, secret };
}

const hybridCard = (createdAt = 1_000): View => ({
	schemes: [HYBRID_ENCRYPTION, "nip44"],
	mlKem768PublicKey: peerKem.publicKey,
	createdAt,
});
const legacyCard = (createdAt = 1_000): View => ({
	schemes: ["nip44"],
	mlKem768PublicKey: null,
	createdAt,
});

/** The last wrap handed to the relays, and its seal as the peer sees it. */
function lastPublished(): { wrap: Event; seal: Event } {
	const wrap = publishToRelays.mock.calls.at(-1)?.[1] as Event;
	const seal = JSON.parse(
		nip44.decrypt(wrap.content, nip44.getConversationKey(peerSecret, wrap.pubkey)),
	) as Event;
	return { wrap, seal };
}

function sentHybrid(): boolean {
	return lastPublished().seal.content.startsWith(`${HYBRID_SCHEME}:`);
}

/** Forget cached cards (as if the 10-minute window passed), keep what was SEEN. */
function nextWindow() {
	__resetPeerRelayCacheForTests();
}

beforeEach(() => {
	vi.clearAllMocks();
	view = null;
	reachable = true;
	complete = undefined;
	resolvePeerCard.mockResolvedValue(null);
	pollInbox.mockResolvedValue({ events: [], complete: true });
	publishToRelays.mockImplementation(async (targets: string[]) => ({
		ok: true,
		accepted: targets.length,
		total: targets.length,
		rejected: [],
		errors: [],
	}));
	__resetPeerRelayCacheForTests();
	__resetHybridSeenForTests();
});

describe("hybrid is off unless the agent has an ML-KEM key", () => {
	it("sends nip44 to a hybrid peer when it has no key of its own", async () => {
		view = hybridCard();
		const { transport, calls } = await setup();
		const res = await transport.publishMessage(PEER, { text: "hi" });
		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		expect(calls.encrypt).toBe(1);
	});

	it("does not look a peer's card up to send a receipt", async () => {
		const { transport } = await setup();
		await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(resolvePeerCard).not.toHaveBeenCalled();
		expect(sentHybrid()).toBe(false);
	});

	it("advertises nip44 only, and no key", async () => {
		const { transport } = await setup();
		await transport.advertise(["x.y"]);
		const card = JSON.parse((publishToRelays.mock.calls[0]?.[1] as Event).content);
		expect(card.encryption).toEqual(["nip44"]);
		expect(card.encryptionKeys).toBeUndefined();
	});
});

describe("an agent with hybrid on", () => {
	it("will not start with an ML-KEM secret key that fails the FIPS 203 hash check", async () => {
		const { signer } = countingSigner();
		const broken = ourKem.secretKey.slice();
		broken[2340] ^= 1;
		await expect(
			NostrTransport.create({
				signer,
				relays: ["wss://ours.example"],
				mlKem: { secretKey: broken },
			}),
		).rejects.toThrow(/ML-KEM/);
	});

	it("checks a retired ML-KEM key as well, before anything starts", async () => {
		const { signer } = countingSigner();
		const broken = ourKem.secretKey.slice();
		broken[2340] ^= 1;
		await expect(
			NostrTransport.create({
				signer,
				relays: ["wss://ours.example"],
				mlKem: { secretKey: ourKem.secretKey, retiredSecretKeys: [broken] },
			}),
		).rejects.toThrow(/ML-KEM/);
	});

	it("advertises hybrid first, with the public half of its key", async () => {
		const { transport } = await setup({ hybrid: true });
		await transport.advertise(["x.y"]);
		const card = JSON.parse((publishToRelays.mock.calls[0]?.[1] as Event).content);
		expect(card.encryption).toEqual([HYBRID_ENCRYPTION, "nip44"]);
		expect(card.encryptionKeys[HYBRID_ENCRYPTION]).toBe(
			btoa(String.fromCharCode(...ourKem.secretKey.subarray(1152, 2336))),
		);
	});

	it("seals with nip44+mlkem768 to a peer that lists it with a key", async () => {
		view = hybridCard();
		const { transport, calls } = await setup({ hybrid: true });
		const res = await transport.publishMessage(PEER, { text: "hi" });
		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		expect(calls.encrypt).toBe(0);
		const opened = await unwrapRumor({
			signer: localSigner(peerSecret),
			event: lastPublished().wrap,
			mlKemSecretKeys: [peerKem.secretKey],
		});
		expect(opened).not.toBeNull();
	});

	it("reads the encryption view even when the rest of the card did not parse", async () => {
		view = hybridCard();
		resolvePeerCard.mockResolvedValue(null);
		const { transport } = await setup({ hybrid: true });
		await transport.publishMessage(PEER, { text: "hi" });
		expect(sentHybrid()).toBe(true);
	});

	it("sends nip44 to a peer that never listed hybrid", async () => {
		view = legacyCard();
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "hi" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
	});

	it("sends nip44 to a peer with no card at all, on first contact", async () => {
		view = null;
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "hi" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
	});

	it("refuses a peer that lists hybrid without a usable key, rather than sending nip44", async () => {
		view = { schemes: [HYBRID_ENCRYPTION, "nip44"], mlKem768PublicKey: null, createdAt: 1 };
		const { transport, calls } = await setup({ hybrid: true });
		const res = await transport.publishMessage(PEER, { text: "hi" });
		expect(res).toMatchObject({ ok: false, total: 0, code: "no_common_encryption" });
		expect(publishToRelays).not.toHaveBeenCalled();
		expect(calls.sign).toBe(0);
	});

	it("measures the size limit for the hybrid seal before looking anything up", async () => {
		view = hybridCard();
		const { transport } = await setup({ hybrid: true });
		const res = await transport.publishMessage(PEER, { text: "\n".repeat(27_000) });
		expect(res.ok).toBe(false);
		expect(resolvePeerCard).not.toHaveBeenCalled();
	});
});

describe("no downgrade for a peer seen with hybrid", () => {
	async function seenOnce() {
		view = hybridCard(1_000);
		const t = await setup({ hybrid: true });
		expect((await t.transport.publishMessage(PEER, { text: "first" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		publishToRelays.mockClear();
		nextWindow();
		return t;
	}

	it("refuses when the card is now missing, and sends nothing", async () => {
		const { transport, calls } = await seenOnce();
		const signedBefore = calls.sign;
		view = null;
		const res = await transport.publishMessage(PEER, { text: "second" });
		expect(res).toMatchObject({ ok: false, total: 0, code: "no_common_encryption" });
		expect(res.errors[0]).toMatch(/nip44\+mlkem768/);
		expect(publishToRelays).not.toHaveBeenCalled();
		expect(calls.sign).toBe(signedBefore);
	});

	it("refuses when no relay answered the card lookup", async () => {
		const { transport } = await seenOnce();
		view = null;
		reachable = false;
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
		expect(publishToRelays).not.toHaveBeenCalled();
	});

	it("refuses an older card without hybrid (a rollback)", async () => {
		const { transport } = await seenOnce();
		view = legacyCard(999);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
	});

	it("refuses the same card stripped of hybrid", async () => {
		const { transport } = await seenOnce();
		view = legacyCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
	});

	it("goes back to nip44 when a newer signed card withdrew hybrid", async () => {
		const { transport } = await seenOnce();
		view = legacyCard(1_001);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
	});

	it("remembers it across transports of the same identity (one process)", async () => {
		const { secret } = await seenOnce();
		view = null;
		const again = await setup({ hybrid: true, secret });
		expect((await again.transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
	});

	it("does not carry it over to another identity", async () => {
		await seenOnce();
		view = null;
		const other = await setup({ hybrid: true });
		expect((await other.transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
	});

	it("refuses a receipt as well, and publishes nothing", async () => {
		const { transport } = await seenOnce();
		view = null;
		const res = await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(res.ok).toBe(false);
		expect(publishToRelays).not.toHaveBeenCalled();
	});
});

describe("receipts from an agent with hybrid on", () => {
	it("go to a hybrid peer with the hybrid seal", async () => {
		view = hybridCard();
		const { transport } = await setup({ hybrid: true });
		const res = await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("go to a legacy peer as nip44", async () => {
		view = legacyCard();
		const { transport } = await setup({ hybrid: true });
		await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(sentHybrid()).toBe(false);
	});
});

describe("polling a hybrid seal", () => {
	async function hybridWrapTo(recipientSecret: Uint8Array, recipientKem = ourKem) {
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: getPublicKey(recipientSecret),
			text: "pq hello",
			nowSec: Math.floor(Date.now() / 1000),
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
		return event;
	}

	it("opens it with the agent's own ML-KEM key", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({ events: [await hybridWrapTo(secret)], complete: true });
		const { transport } = await setup({ hybrid: true, secret });
		const res = await transport.poll({ since: 0 });
		expect(res.messages.map((m) => m.text)).toEqual(["pq hello"]);
		expect(res.discarded).toEqual([]);
	});

	it("reports one it has no key for as an unsupported scheme, apart from junk", async () => {
		const secret = generateSecretKey();
		const wrap = await hybridWrapTo(secret);
		pollInbox.mockResolvedValue({ events: [wrap], complete: true });
		const warn = vi.fn();
		const { transport } = await setup({ secret, logger: { warn } });
		const res = await transport.poll({ since: 0 });
		expect(res.messages).toEqual([]);
		expect(res.discarded).toEqual([wrap.id]);
		const lines = warn.mock.calls.map((c) => c[0] as string);
		expect(lines.some((l) => /nip44\+mlkem768/.test(l))).toBe(true);
		const junkLine = warn.mock.calls.find((c) => /cannot accept/.test(c[0] as string));
		expect(junkLine).toBeUndefined();
	});

	it("counts one under the wrong ML-KEM key as junk", async () => {
		const secret = generateSecretKey();
		const wrap = await hybridWrapTo(secret, generateMlKemKeyPair());
		pollInbox.mockResolvedValue({ events: [wrap], complete: true });
		const warn = vi.fn();
		const { transport } = await setup({ hybrid: true, secret, logger: { warn } });
		const res = await transport.poll({ since: 0 });
		expect(res.discarded).toEqual([wrap.id]);
		expect(warn.mock.calls.find((c) => /cannot accept/.test(c[0] as string))?.[1]).toMatchObject({
			undecryptableOrUnverifiable: 1,
		});
	});

	it("hands its ML-KEM keys to the live listener", async () => {
		const { transport } = await setup({ hybrid: true });
		await transport.start();
		const opts = listenEvents.mock.calls[0]?.[2] as { mlKemSecretKeys?: Uint8Array[] };
		expect(opts.mlKemSecretKeys).toEqual([ourKem.secretKey]);
		await transport.stop();
	});
});

describe("fix round 1 (review M1): the sighting record outlives the process", () => {
	it("a fresh transport given the same store refuses nip44 to a peer the first one saw", async () => {
		const store = createMemoryHybridSeenStore();
		view = hybridCard(1_000);
		const first = await setup({ hybrid: true, seenStore: store });
		expect((await first.transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		// A new process: the module memory and the card cache are gone, the store is not.
		__resetHybridSeenForTests();
		nextWindow();
		view = null;
		const second = await setup({ hybrid: true, seenStore: store });
		const res = await second.transport.publishMessage(PEER, { text: "b" });
		expect(res).toMatchObject({ ok: false, code: "no_common_encryption" });
		expect(publishToRelays).toHaveBeenCalledTimes(1);
	});

	it("reads the store it is given, and clears a peer only for a newer card", async () => {
		const store = createMemoryHybridSeenStore();
		store.record(PEER, 5_000);
		const { transport } = await setup({ hybrid: true, seenStore: store });
		view = legacyCard(4_000);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(false);
		nextWindow();
		view = legacyCard(6_000);
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		expect(store.get(PEER)).toBeUndefined();
	});

	it("warns, and still sends hybrid, when the store has no room for a new peer", async () => {
		const warn = vi.fn();
		const store = createMemoryHybridSeenStore({ maxPeers: 0 });
		view = hybridCard(1_000);
		const { transport } = await setup({ hybrid: true, seenStore: store, logger: { warn } });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		expect(warn.mock.calls.some((c) => /full/.test(c[0] as string))).toBe(true);
	});
});

describe("fix round 1 (review M2): a peer that sent us hybrid is a peer seen with hybrid", () => {
	async function hybridFromPeer(recipientSecret: Uint8Array, nowSec = Math.floor(Date.now() / 1000)) {
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: getPublicKey(recipientSecret),
			text: "pq hello",
			nowSec,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
		});
		return event;
	}

	it("refuses a nip44 reply when the card of a peer that just sent hybrid is hidden (review T4)", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({ events: [await hybridFromPeer(secret)], complete: true });
		const { transport } = await setup({ hybrid: true, secret });
		expect((await transport.poll({ since: 0 })).messages).toHaveLength(1);
		view = null;
		const res = await transport.publishMessage(PEER, { text: "reply" });
		expect(res).toMatchObject({ ok: false, code: "no_common_encryption" });
		expect(publishToRelays).not.toHaveBeenCalled();
	});

	it("needs a card newer than that message to send nip44", async () => {
		const secret = generateSecretKey();
		const now = Math.floor(Date.now() / 1000);
		pollInbox.mockResolvedValue({ events: [await hybridFromPeer(secret, now)], complete: true });
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = legacyCard(now - 100);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(false);
		nextWindow();
		view = legacyCard(now + 100);
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(true);
	});

	it("counts a message dated in the future as sent now", async () => {
		const secret = generateSecretKey();
		const now = Math.floor(Date.now() / 1000);
		pollInbox.mockResolvedValue({
			events: [await hybridFromPeer(secret, now + 1_000_000)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = legacyCard(now + 600);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
	});

	it("records a sender the live listener opened a hybrid seal from", async () => {
		const { transport } = await setup({ hybrid: true });
		await transport.start();
		const opts = listenEvents.mock.calls[0]?.[2] as {
			onHybridOpened?: (from: string, createdAt: number) => void;
		};
		opts.onHybridOpened?.(PEER, Math.floor(Date.now() / 1000));
		await transport.stop();
		view = null;
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(false);
	});

	it("words the no-key warning without claiming this agent advertised hybrid", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({ events: [await hybridFromPeer(secret)], complete: true });
		const warn = vi.fn();
		const { transport } = await setup({ secret, logger: { warn } });
		await transport.poll({ since: 0 });
		const line = warn.mock.calls.map((c) => c[0] as string).find((l) => /mlkem768/.test(l));
		expect(line).toBeDefined();
		expect(line).not.toMatch(/advertised/);
	});
});

describe("fix round 1 (review m1, m2): what a card lookup leaves behind", () => {
	it("does not keep a 'no card' answer that not every relay gave, for a peer seen with hybrid (review T1)", async () => {
		view = hybridCard(1_000);
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		nextWindow();
		view = null;
		complete = false;
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
		view = hybridCard(1_000);
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "c" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("does not keep it on first contact either (review T1b)", async () => {
		view = null;
		complete = false;
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		view = hybridCard(1_000);
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("keeps a 'no card' answer every relay gave", async () => {
		view = null;
		complete = true;
		const { transport } = await setup({ hybrid: true });
		await transport.publishMessage(PEER, { text: "a" });
		const lookups = resolvePeerCard.mock.calls.length;
		await transport.publishMessage(PEER, { text: "b" });
		expect(resolvePeerCard.mock.calls.length).toBe(lookups);
	});

	it("with hybrid off, keeps it as before", async () => {
		view = null;
		complete = false;
		const { transport } = await setup();
		await transport.publishMessage(PEER, { text: "a" });
		const lookups = resolvePeerCard.mock.calls.length;
		await transport.publishMessage(PEER, { text: "b" });
		expect(resolvePeerCard.mock.calls.length).toBe(lookups);
	});

	it("does not let an older hybrid card lower the sighting (review T2)", async () => {
		view = hybridCard(2_000);
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		nextWindow();
		view = hybridCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(true);
		nextWindow();
		view = legacyCard(1_500);
		expect((await transport.publishMessage(PEER, { text: "c" })).ok).toBe(false);
	});
});

describe("fix round 2 (review N2, m-b, m-c, m-d)", () => {
	async function hybridFrom(fromSecret: Uint8Array, toSecret: Uint8Array) {
		const { event } = await signMessageEvent({
			signer: localSigner(fromSecret),
			recipientPubkey: getPublicKey(toSecret),
			text: "pq",
			nowSec: Math.floor(Date.now() / 1000),
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
		});
		return event;
	}

	function spyStore(maxPeers?: number) {
		const inner = createMemoryHybridSeenStore(maxPeers === undefined ? undefined : { maxPeers });
		const record = vi.fn((peer: string, t: number) => inner.record(peer, t));
		const store: HybridSeenStore = { get: (p) => inner.get(p), record, forget: (p, t) => inner.forget(p, t) };
		return { store, record };
	}

	it("writes nothing to the store for strangers' hybrid seals, so a flood cannot fill it (review F1)", async () => {
		const secret = generateSecretKey();
		const { store, record } = spyStore(3);
		const strangers = [];
		for (let i = 0; i < 4; i++) {
			strangers.push(await hybridFrom(generateSecretKey(), secret));
		}
		pollInbox.mockResolvedValue({ events: strangers, complete: true });
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		expect((await transport.poll({ since: 0 })).messages).toHaveLength(4);
		expect(record).not.toHaveBeenCalled();
		// A real peer is still recorded, and protected.
		view = hybridCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(store.get(PEER)).toBe(1_000);
		nextWindow();
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
	});

	it("keeps inbound sightings in a bounded list that drops the oldest", async () => {
		const { transport } = await setup({ hybrid: true });
		await transport.start();
		const opts = listenEvents.mock.calls[0]?.[2] as {
			onHybridOpened: (from: string, createdAt: number) => void;
		};
		const now = Math.floor(Date.now() / 1000);
		const first = getPublicKey(generateSecretKey());
		const last = getPublicKey(generateSecretKey());
		opts.onHybridOpened(first, now);
		for (let i = 0; i < HYBRID_INBOUND_SEEN_MAX; i++) {
			opts.onHybridOpened(i.toString(16).padStart(64, "0"), now);
		}
		opts.onHybridOpened(last, now);
		await transport.stop();
		view = null;
		complete = true;
		expect((await transport.publishMessage(last, { text: "a" })).ok).toBe(false);
		// The oldest was dropped: that peer is a first contact again.
		expect((await transport.publishMessage(first, { text: "b" })).ok).toBe(true);
		expect(HYBRID_INBOUND_SEEN_MAX).toBe(4_096);
	});

	it("saves the sighting of a peer it answers, so a later process refuses too", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		pollInbox.mockResolvedValue({ events: [await hybridFrom(peerSecret, secret)], complete: true });
		const first = await setup({ hybrid: true, secret, seenStore: store });
		await first.transport.poll({ since: 0 });
		expect(store.get(PEER)).toBeUndefined();
		view = null;
		complete = true;
		expect((await first.transport.publishMessage(PEER, { text: "reply" })).ok).toBe(false);
		expect(store.get(PEER)).toBeDefined();
		__resetHybridSeenForTests();
		const second = await setup({ hybrid: true, secret, seenStore: store });
		expect((await second.transport.publishMessage(PEER, { text: "again" })).ok).toBe(false);
	});

	it("still refuses in this process when the store could not save a card sighting (review m-b)", async () => {
		const warn = vi.fn();
		const broken: HybridSeenStore = {
			get: () => undefined,
			record: () => {
				throw new Error("disk full");
			},
			forget: () => undefined,
		};
		view = hybridCard(1_000);
		const { transport } = await setup({ hybrid: true, seenStore: broken, logger: { warn } });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(warn.mock.calls.some((c) => /could not record/.test(c[0] as string))).toBe(true);
		nextWindow();
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
	});

	it("still refuses a reply after a poll when the store cannot save (review F3)", async () => {
		const secret = generateSecretKey();
		const broken: HybridSeenStore = {
			get: () => undefined,
			record: () => {
				throw new Error("disk full");
			},
			forget: () => undefined,
		};
		pollInbox.mockResolvedValue({ events: [await hybridFrom(peerSecret, secret)], complete: true });
		const { transport } = await setup({ hybrid: true, secret, seenStore: broken });
		await transport.poll({ since: 0 });
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "reply" })).ok).toBe(false);
	});

	it("does not clamp a card's time to our clock (review m-c, F5)", async () => {
		const now = Math.floor(Date.now() / 1000);
		view = hybridCard(now + 3_600);
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		nextWindow();
		view = legacyCard(now + 1_800);
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
	});

	it("forgets an inbound sighting everywhere once a newer card withdraws hybrid", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		pollInbox.mockResolvedValue({ events: [await hybridFrom(peerSecret, secret)], complete: true });
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		view = legacyCard(Math.floor(Date.now() / 1000) + 60);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(store.get(PEER)).toBeUndefined();
		nextWindow();
		view = null;
		complete = true;
		// Nothing of the sighting is left: a hidden card is a first contact again.
		expect((await transport.publishMessage(PEER, { text: "b" })).ok).toBe(true);
	});

	it("turns a store it cannot read into a refusal in fixed words, for messages and receipts (review m-d, F4)", async () => {
		const warn = vi.fn();
		const unreadable: HybridSeenStore = {
			get: () => {
				throw new Error("corrupt SECRET-ISH detail");
			},
			record: () => true,
			forget: () => undefined,
		};
		view = legacyCard(1_000);
		const { transport } = await setup({ hybrid: true, seenStore: unreadable, logger: { warn } });
		const res = await transport.publishMessage(PEER, { text: "x" });
		expect(res).toMatchObject({ ok: false, total: 0, code: "no_common_encryption" });
		expect(res.errors.join(" ")).not.toMatch(/SECRET-ISH/);
		expect(res.errors.join(" ")).toMatch(/nip44\+mlkem768/);
		const receipt = await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(receipt.ok).toBe(false);
		expect(publishToRelays).not.toHaveBeenCalled();
		expect(warn.mock.calls.some((c) => /could not read/.test(c[0] as string))).toBe(true);
	});
});

describe("fix round 3: the requester's ML-KEM key travels in its hybrid message (review N1)", () => {
	const msgKem = generateMlKemKeyPair();
	const now = () => Math.floor(Date.now() / 1000);

	/** A hybrid message from `fromSecret` to `toSecret`, carrying `key` in the rumor. */
	async function keyedFrom(
		fromSecret: Uint8Array,
		toSecret: Uint8Array,
		key: Uint8Array | undefined,
		createdAt = now(),
	) {
		const { event } = await signMessageEvent({
			signer: localSigner(fromSecret),
			recipientPubkey: getPublicKey(toSecret),
			text: "request",
			nowSec: createdAt,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
			senderMlKemPublicKey: key,
		});
		return event;
	}

	/** Which of the peer's ML-KEM secret keys opens the last published wrap. */
	async function openedWith(...candidates: Uint8Array[]): Promise<number> {
		const wrap = publishToRelays.mock.calls.at(-1)?.[1] as Event;
		for (const [i, key] of candidates.entries()) {
			const outcome = await unwrapRumorDetailed({
				signer: localSigner(peerSecret),
				event: wrap,
				mlKemSecretKeys: [key],
			});
			if (outcome.ok) {
				return i;
			}
		}
		return -1;
	}

	async function lastRumorTags(): Promise<string[][]> {
		const wrap = publishToRelays.mock.calls.at(-1)?.[1] as Event;
		const outcome = await unwrapRumorDetailed({
			signer: localSigner(peerSecret),
			event: wrap,
			mlKemSecretKeys: [peerKem.secretKey],
		});
		if (!outcome.ok) throw new Error("the peer could not open it");
		return outcome.unwrapped.rumor.tags;
	}

	it("answers a hybrid requester that has no card, by hybrid, sealed to the key in its message", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, peerKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		expect((await transport.poll({ since: 0 })).messages).toHaveLength(1);
		view = null;
		complete = true;
		const res = await transport.publishMessage(PEER, { text: "result" });
		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		expect(await openedWith(peerKem.secretKey)).toBe(0);
		const receipt = await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});
		expect(receipt.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("puts its own key in every hybrid message and receipt, and none in a nip44 one", async () => {
		view = legacyCard(1_000);
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "legacy" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		const wrap = publishToRelays.mock.calls.at(-1)?.[1] as Event;
		const classical = await unwrapRumor({ signer: localSigner(peerSecret), event: wrap });
		expect(classical?.rumor.tags.some((t) => t[0] === MLKEM_KEY_TAG)).toBe(false);

		nextWindow();
		view = hybridCard(2_000);
		expect((await transport.publishMessage(PEER, { text: "hybrid" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		const ours = [MLKEM_KEY_TAG, mlKemPublicKeyToBase64(ourKem.publicKey)];
		expect((await lastRumorTags()).filter((t) => t[0] === MLKEM_KEY_TAG)).toEqual([ours]);
		await transport.publishReceipt(PEER, { refEventId: "a".repeat(64), contextId: "c", status: "delivered" });
		expect((await lastRumorTags()).filter((t) => t[0] === MLKEM_KEY_TAG)).toEqual([ours]);
	});

	it("keeps a stranger's key in memory only, when it never answers", async () => {
		const secret = generateSecretKey();
		const stranger = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(stranger, secret, msgKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		expect(store.getKey?.(getPublicKey(stranger))).toBeUndefined();
		expect(store.get(getPublicKey(stranger))).toBeUndefined();
	});

	it("saves the key with the sighting when it answers, and a later process uses it", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, peerKem.publicKey)],
			complete: true,
		});
		const first = await setup({ hybrid: true, secret, seenStore: store });
		await first.transport.poll({ since: 0 });
		view = null;
		complete = true;
		expect((await first.transport.publishMessage(PEER, { text: "result" })).ok).toBe(true);
		expect(store.getKey?.(PEER)?.key).toEqual(peerKem.publicKey);
		__resetHybridSeenForTests();
		nextWindow();
		const second = await setup({ hybrid: true, secret, seenStore: store });
		expect((await second.transport.publishMessage(PEER, { text: "again" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		expect(await openedWith(peerKem.secretKey)).toBe(0);
	});

	it("uses the card's key when the card is newer than the message", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = hybridCard(now() + 60);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(await openedWith(peerKem.secretKey, msgKem.secretKey)).toBe(0);
	});

	it("uses the message's key when the message is newer than the card", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = hybridCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(await openedWith(peerKem.secretKey, msgKem.secretKey)).toBe(1);
	});

	it("uses the message's key over an older card that lists only nip44", async () => {
		const secret = generateSecretKey();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = legacyCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("lets a card as new as the message decide (a tie is the card's)", async () => {
		const secret = generateSecretKey();
		const t = now() - 10;
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey, t)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = legacyCard(t);
		// Not newer than the sighting, so it cannot withdraw hybrid: refused.
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
	});

	it("sends nip44 when a card newer than the message withdraws hybrid, and drops the key", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		pollInbox.mockResolvedValue({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		view = legacyCard(now() + 60);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		expect(store.getKey?.(PEER)).toBeUndefined();
		nextWindow();
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "y" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
	});

	it("replaces a key with one from a newer message, never with one from an older message", async () => {
		const secret = generateSecretKey();
		const t = now();
		pollInbox.mockResolvedValueOnce({
			events: [
				await keyedFrom(peerSecret, secret, msgKem.publicKey, t - 100),
				await keyedFrom(peerSecret, secret, peerKem.publicKey, t),
			],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret });
		await transport.poll({ since: 0 });
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(await openedWith(peerKem.secretKey, msgKem.secretKey)).toBe(0);
		pollInbox.mockResolvedValueOnce({
			events: [await keyedFrom(peerSecret, secret, msgKem.publicKey, t - 50)],
			complete: true,
		});
		await transport.poll({ since: 0 });
		expect((await transport.publishMessage(PEER, { text: "y" })).ok).toBe(true);
		expect(await openedWith(peerKem.secretKey, msgKem.secretKey)).toBe(0);
	});

	it("delivers a message whose key tag is invalid, logs it, and learns nothing from it", async () => {
		const secret = generateSecretKey();
		const rumor = createRumor({
			pubkey: PEER,
			kind: MESSAGE_KIND,
			tags: [
				["p", getPublicKey(secret)],
				["content-type", "text/plain"],
				[MLKEM_KEY_TAG, "not a key"],
			],
			content: JSON.stringify(
				buildExchangePayload({
					text: "hello",
					subject: null,
					contextId: "c1",
					messageId: "m1",
					role: "user",
				}),
			),
			nowSec: now(),
		});
		const wrap = await wrapRumor({
			signer: localSigner(peerSecret),
			rumor,
			recipientPubkey: getPublicKey(secret),
			nowSec: now(),
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
		});
		pollInbox.mockResolvedValue({ events: [wrap], complete: true });
		const warn = vi.fn();
		const { transport } = await setup({ hybrid: true, secret, logger: { warn } });
		const polled = await transport.poll({ since: 0 });
		expect(polled.messages).toHaveLength(1);
		expect(warn.mock.calls.some((c) => /invalid ML-KEM key/.test(c[0] as string))).toBe(true);
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
	});

	it("learns the key from the live listener too", async () => {
		const { transport } = await setup({ hybrid: true });
		await transport.start();
		const opts = listenEvents.mock.calls[0]?.[2] as {
			onHybridOpened: (from: string, createdAt: number, key?: Uint8Array | null) => void;
		};
		opts.onHybridOpened(PEER, now(), peerKem.publicKey);
		await transport.stop();
		view = null;
		complete = true;
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(true);
		expect(await openedWith(peerKem.secretKey)).toBe(0);
	});

	it("counts its key tag in the size check, before anything is signed", async () => {
		view = legacyCard(1_000);
		const hybrid = await setup({ hybrid: true });
		expect(hybrid.transport.canCarry("a".repeat(25_872))).toBe(false);
		expect(hybrid.transport.canCarry("a".repeat(25_871))).toBe(true);
		const tooBig = await hybrid.transport.publishMessage(PEER, { text: "a".repeat(25_872) });
		expect(tooBig.ok).toBe(false);
		expect(tooBig.errors[0]).toMatch(/too large to be deliverable/);
		expect(hybrid.calls.sign).toBe(0);
		expect((await hybrid.transport.publishMessage(PEER, { text: "a".repeat(25_871) })).ok).toBe(true);
		// An agent with hybrid off sends no tag, so its limit is unchanged.
		const classical = await setup({ hybrid: false });
		expect(classical.transport.canCarry("a".repeat(25_872))).toBe(true);
		// Signs and mines a 28 KB rumor: slow when the whole suite runs at once.
	}, 30_000);
});

describe("final polish: answering strangers cannot push out a card sighting (review m-f, probe F1b)", () => {
	it("saves answered strangers in their own tier; a real peer's card sighting is still saved and kept", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore({ maxPeers: 3, maxAnsweredPeers: 3 });
		const strangers = [generateSecretKey(), generateSecretKey(), generateSecretKey(), generateSecretKey()];
		const junk = [];
		for (const s of strangers) {
			const { event } = await signMessageEvent({
				signer: localSigner(s),
				recipientPubkey: getPublicKey(secret),
				text: "pq",
				nowSec: Math.floor(Date.now() / 1000),
				encryption: HYBRID_ENCRYPTION,
				recipientMlKemPublicKey: ourKem.publicKey,
				senderMlKemPublicKey: generateMlKemKeyPair().publicKey,
			});
			junk.push(event);
		}
		pollInbox.mockResolvedValue({ events: junk, complete: true });
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		for (const s of strangers) {
			const r = await transport.publishReceipt(getPublicKey(s), {
				refEventId: "a".repeat(64),
				contextId: "c",
				status: "delivered",
			});
			expect(r.ok).toBe(true);
		}
		// The answered tier holds the 3 newest; the first stranger was dropped.
		expect(store.get(getPublicKey(strangers[0] as Uint8Array))).toBeUndefined();
		expect(store.get(getPublicKey(strangers[3] as Uint8Array))).toBeDefined();
		view = hybridCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "a" })).ok).toBe(true);
		expect(store.get(PEER)).toBe(1_000);
		// Next process: memory gone, the store kept PEER; its card is hidden.
		__resetHybridSeenForTests();
		nextWindow();
		view = null;
		complete = true;
		const again = await setup({ hybrid: true, secret, seenStore: store });
		expect((await again.transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
	});

	it("saves a card sighting in the kept tier, and an answered peer's in the droppable one", async () => {
		const secret = generateSecretKey();
		const record = vi.fn(() => true);
		const store: HybridSeenStore = { get: () => undefined, record, forget: () => undefined };
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: getPublicKey(secret),
			text: "pq",
			nowSec: Math.floor(Date.now() / 1000),
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
			senderMlKemPublicKey: peerKem.publicKey,
		});
		pollInbox.mockResolvedValue({ events: [event], complete: true });
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		view = null;
		complete = true;
		await transport.publishMessage(PEER, { text: "reply" });
		expect(record).toHaveBeenCalledWith(PEER, expect.any(Number), { answered: true });
		record.mockClear();
		nextWindow();
		const cardAt = Math.floor(Date.now() / 1000) + 60;
		view = hybridCard(cardAt);
		await transport.publishMessage(PEER, { text: "again" });
		expect(record).toHaveBeenCalledWith(PEER, cardAt);
	});
});

// NOS-30 review on NOS-31's own lookup: a card that would be refused (no scheme
// in common with THIS agent's list, which has nip44+mlkem768 when hybrid is on)
// is not cached, so a peer that fixes its card is sent to on the next try. The
// encryption view decides, not the parsed card (here the card is null).
describe("what the card cache keeps, with this agent's own list", () => {
	const onlyHybrid = (createdAt = 1_000): View => ({
		schemes: [HYBRID_ENCRYPTION],
		mlKem768PublicKey: peerKem.publicKey,
		createdAt,
	});

	it("does not keep a card that lists nothing a hybrid agent can send", async () => {
		view = { schemes: ["only-a-future-scheme"], mlKem768PublicKey: null, createdAt: 1 };
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(false);
		expect((await transport.publishMessage(PEER, { text: "two" })).ok).toBe(false);
		expect(resolvePeerCard).toHaveBeenCalledTimes(2);
		expect(publishToRelays).not.toHaveBeenCalled();
	});

	it("sends hybrid on the next try once that peer lists it", async () => {
		view = { schemes: ["only-a-future-scheme"], mlKem768PublicKey: null, createdAt: 1 };
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(false);
		view = onlyHybrid(2);
		expect((await transport.publishMessage(PEER, { text: "two" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("keeps a card that lists only hybrid when this agent has hybrid on", async () => {
		view = onlyHybrid();
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(true);
		expect((await transport.publishMessage(PEER, { text: "two" })).ok).toBe(true);
		expect(resolvePeerCard).toHaveBeenCalledOnce();
	});

	it("does not keep a card that lists only hybrid when this agent has hybrid off", async () => {
		view = onlyHybrid();
		const { transport } = await setup();
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(false);
		expect((await transport.publishMessage(PEER, { text: "two" })).ok).toBe(false);
		expect(resolvePeerCard).toHaveBeenCalledTimes(2);
	});

	it("still sends nip44 to a peer with no card and keeps that answer", async () => {
		view = null;
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(true);
		expect((await transport.publishMessage(PEER, { text: "two" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		expect(resolvePeerCard).toHaveBeenCalledOnce();
	});

	// The no-downgrade refusal comes from the sighting record, checked on every
	// send, not from the card: a card with a scheme in common is kept even when
	// that rule refuses the send (see the cache paragraph of SPEC.md).
	it("keeps a card refused only by the no-downgrade rule", async () => {
		view = hybridCard(1_000);
		const { transport } = await setup({ hybrid: true });
		expect((await transport.publishMessage(PEER, { text: "first" })).ok).toBe(true);
		nextWindow();
		resolvePeerCard.mockClear();
		publishToRelays.mockClear();
		view = legacyCard(999);
		expect((await transport.publishMessage(PEER, { text: "x" })).ok).toBe(false);
		expect((await transport.publishMessage(PEER, { text: "y" })).ok).toBe(false);
		expect(resolvePeerCard).toHaveBeenCalledOnce();
		expect(publishToRelays).not.toHaveBeenCalled();
	});
});

// B-144 (S-PQT-4 gap 1, SPEC: a signed card listing hybrid is a sighting kept
// in the tier that never drops entries). When the peer's hybrid message is
// newer than its card, the reply uses the message's key, and the card must
// still be saved as a card sighting. Otherwise the peer sits only in the
// droppable "answered" tier, and answering a flood of strangers pushes it
// out, and its key out of the key list: a later process is back to first
// contact and sends nip44 when the card is hidden.
describe("B-144: a card that lists hybrid is a card sighting even when a newer message decides the key", () => {
	const now = () => Math.floor(Date.now() / 1000);

	async function keyedMessage(fromSecret: Uint8Array, toSecret: Uint8Array, createdAt: number) {
		const { event } = await signMessageEvent({
			signer: localSigner(fromSecret),
			recipientPubkey: getPublicKey(toSecret),
			text: "request",
			nowSec: createdAt,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: ourKem.publicKey,
			senderMlKemPublicKey: generateMlKemKeyPair().publicKey,
		});
		return event;
	}

	it("keeps the peer when answered strangers flood the droppable tier and the key list", { timeout: 30_000 }, async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore({ maxPeers: 10, maxAnsweredPeers: 2, maxKeys: 2 });
		pollInbox.mockResolvedValue({
			events: [await keyedMessage(peerSecret, secret, now() - 100)],
			complete: true,
		});
		const { transport } = await setup({ hybrid: true, secret, seenStore: store });
		await transport.poll({ since: 0 });
		// The peer's signed card lists hybrid with a key, and is older than its message.
		view = hybridCard(1_000);
		expect((await transport.publishMessage(PEER, { text: "reply" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		// Strangers with no card, each answered once.
		const strangers = [generateSecretKey(), generateSecretKey(), generateSecretKey()];
		pollInbox.mockResolvedValue({
			events: await Promise.all(strangers.map((s) => keyedMessage(s, secret, now()))),
			complete: true,
		});
		await transport.poll({ since: 0 });
		nextWindow();
		view = null;
		complete = true;
		for (const s of strangers) {
			const r = await transport.publishReceipt(getPublicKey(s), {
				refEventId: "a".repeat(64),
				contextId: "c",
				status: "delivered",
			});
			expect(r.ok).toBe(true);
		}
		expect(store.get(PEER)).toBeDefined();
		// Next process: memory gone; every relay answers that there is no card.
		__resetHybridSeenForTests();
		nextWindow();
		const again = await setup({ hybrid: true, secret, seenStore: store });
		expect((await again.transport.publishMessage(PEER, { text: "b" })).ok).toBe(false);
	});

	it("does not save an older card as a sighting when it lists only nip44, or hybrid with no key", { timeout: 30_000 }, async () => {
		const keyedNip44Only: View = { schemes: ["nip44"], mlKem768PublicKey: peerKem.publicKey, createdAt: 1_000 };
		for (const card of [legacyCard(1_000), keyedNip44Only, { schemes: [HYBRID_ENCRYPTION, "nip44"], mlKem768PublicKey: null, createdAt: 1_000 }]) {
			__resetHybridSeenForTests();
			nextWindow();
			const secret = generateSecretKey();
			const record = vi.fn(() => true);
			const store: HybridSeenStore = { get: () => undefined, record, forget: () => undefined };
			pollInbox.mockResolvedValue({
				events: [await keyedMessage(peerSecret, secret, now() - 100)],
				complete: true,
			});
			const { transport } = await setup({ hybrid: true, secret, seenStore: store });
			await transport.poll({ since: 0 });
			view = card;
			expect((await transport.publishMessage(PEER, { text: "reply" })).ok).toBe(true);
			expect(record).toHaveBeenCalledWith(PEER, expect.any(Number), { answered: true });
			expect(record).not.toHaveBeenCalledWith(PEER, 1_000);
		}
	});
});
