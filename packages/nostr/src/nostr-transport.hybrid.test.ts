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
import { unwrapRumor } from "./giftwrap";
import { generateMlKemKeyPair, HYBRID_SCHEME } from "./hybrid";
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

async function setup(opts: { hybrid?: boolean; secret?: Uint8Array; logger?: { warn: (...a: unknown[]) => void } } = {}) {
	const { signer, calls, secret } = countingSigner(opts.secret);
	const transport = await NostrTransport.create({
		signer,
		relays: ["wss://ours.example"],
		logger: opts.logger,
		...(opts.hybrid ? { mlKem: { secretKey: ourKem.secretKey } } : {}),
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
