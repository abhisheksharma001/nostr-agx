import { beforeEach, describe, expect, it, vi } from "vitest";

// A host-built rumor (a Buzz room key share) goes through the same encryption
// decision as a message: `wrapRumorFor` seals it with the scheme negotiation
// picks for the recipient (NOS-30's choice, NOS-31's hybrid and no-downgrade
// rule), and `openGiftWrap` opens a wrap the host fetched itself the way
// `poll` does (this agent's ML-KEM keys, and a hybrid seal that opens counts
// as a sighting of its sender). Relays and the card lookup are replaced, as in
// nostr-transport.hybrid.test.ts.

const publishToRelays = vi.fn();
const resolvePeerCard = vi.fn();
type View = {
	schemes?: string[];
	mlKem768PublicKey: Uint8Array | null;
	createdAt: number;
} | null;
let view: View = null;

vi.mock("nostr-tools/relay", () => ({ useWebSocketImplementation: vi.fn() }));
vi.mock("./relay-pool", () => ({
	publishToRelays: (...args: unknown[]) => publishToRelays(...args),
	pollInbox: async () => ({ events: [], complete: true }),
	listenEvents: async () => [],
}));
vi.mock("./discovery", async (importOriginal) => ({
	...(await importOriginal<typeof import("./discovery")>()),
	resolvePeerRelaysWithPins: async () => ({
		relays: [],
		pins: new Map<string, string[]>(),
	}),
	resolvePeerCardWithStatus: async (...args: unknown[]) => ({
		card: await resolvePeerCard(...args),
		reachable: true,
		encryption: view,
	}),
}));

import { type Event, generateSecretKey, getPublicKey, nip44 } from "nostr-tools";
import {
	AgxEncryptionDowngradeError,
	AgxNoCommonEncryptionError,
	HYBRID_ENCRYPTION,
} from "./encryption";
import { createRumor, type Rumor, unwrapRumorDetailed, wrapRumor } from "./giftwrap";
import { generateMlKemKeyPair, HYBRID_SCHEME } from "./hybrid";
import { createMemoryHybridSeenStore, type HybridSeenStore } from "./hybrid-seen";
import { MESSAGE_KIND } from "./kinds";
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
const NOW = Math.floor(Date.now() / 1000);

function countingSigner(secret: Uint8Array) {
	const inner = localSigner(secret);
	const calls = { sign: 0 };
	const signer: AgxSigner = {
		...inner,
		signEvent: (t) => {
			calls.sign++;
			return inner.signEvent(t);
		},
	};
	return { signer, calls };
}

async function setup(opts: {
	hybrid?: boolean;
	secret?: Uint8Array;
	seenStore?: HybridSeenStore;
	mlKem?: { secretKey: Uint8Array; retiredSecretKeys?: Uint8Array[] };
} = {}) {
	const secret = opts.secret ?? generateSecretKey();
	const { signer, calls } = countingSigner(secret);
	const transport = await NostrTransport.create({
		signer,
		relays: ["wss://ours.example"],
		...(opts.hybrid || opts.mlKem
			? {
					mlKem: {
						...(opts.mlKem ?? { secretKey: ourKem.secretKey }),
						...(opts.seenStore ? { seenStore: opts.seenStore } : {}),
					},
				}
			: {}),
	});
	return { transport, calls, secret, publicKey: getPublicKey(secret) };
}

/** A host rumor from `sender` to `recipient`, shaped like a room key share. */
function hostRumor(sender: string, recipient: string): Rumor {
	return createRumor({
		pubkey: sender,
		kind: MESSAGE_KIND,
		tags: [["t", "room-key-share"], ["h", "room-a"], ["p", recipient]],
		content: JSON.stringify({ v: 1, room: "room-a", key: "00".repeat(32) }),
		nowSec: NOW,
	});
}

/** The seal inside a wrap addressed to the peer, as the peer opens it. */
function sealOf(wrap: Event): Event {
	return JSON.parse(
		nip44.decrypt(wrap.content, nip44.getConversationKey(peerSecret, wrap.pubkey)),
	) as Event;
}

const isHybridSeal = (wrap: Event) => sealOf(wrap).content.startsWith(`${HYBRID_SCHEME}:`);

beforeEach(() => {
	vi.clearAllMocks();
	view = null;
	resolvePeerCard.mockResolvedValue(null);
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

describe("wrapRumorFor: a host rumor is sealed with the negotiated scheme", () => {
	it("seals hybrid to a peer whose card lists nip44+mlkem768 with a key, and records the sighting", async () => {
		const store = createMemoryHybridSeenStore();
		view = { schemes: [HYBRID_ENCRYPTION, "nip44"], mlKem768PublicKey: peerKem.publicKey, createdAt: 1_000 };
		const { transport, publicKey } = await setup({ hybrid: true, seenStore: store });
		const rumor = hostRumor(publicKey, PEER);
		const wrap = await transport.wrapRumorFor(PEER, rumor, NOW);
		expect(wrap.kind).toBe(1059);
		expect(isHybridSeal(wrap)).toBe(true);
		const opened = await unwrapRumorDetailed({
			signer: localSigner(peerSecret),
			event: wrap,
			mlKemSecretKeys: [peerKem.secretKey],
		});
		expect(opened.ok).toBe(true);
		if (opened.ok) {
			expect(opened.unwrapped.scheme).toBe(HYBRID_ENCRYPTION);
			expect(opened.unwrapped.rumor.id).toBe(rumor.id);
			expect(opened.unwrapped.from).toBe(publicKey);
		}
		expect(store.get(PEER)).toBe(1_000);
		// Wrapping is not publishing: the host publishes the wrap itself.
		expect(publishToRelays).not.toHaveBeenCalled();
	});

	it("refuses (no seal signed) a peer seen with hybrid whose card is gone", async () => {
		const store = createMemoryHybridSeenStore();
		store.record(PEER, 1_000);
		view = null;
		const { transport, calls, publicKey } = await setup({ hybrid: true, seenStore: store });
		await expect(transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW)).rejects.toBeInstanceOf(
			AgxEncryptionDowngradeError,
		);
		expect(calls.sign).toBe(0);
	});

	it("refuses (no seal signed) a peer whose card lists nip44+mlkem768 with no usable key, with no nip44 fallback", async () => {
		const store = createMemoryHybridSeenStore();
		view = { schemes: [HYBRID_ENCRYPTION, "nip44"], mlKem768PublicKey: null, createdAt: 1_000 };
		const { transport, calls, publicKey } = await setup({ hybrid: true, seenStore: store });
		const err = await transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(err).not.toBeInstanceOf(AgxEncryptionDowngradeError);
		expect(calls.sign).toBe(0);
		// A card without a usable key is no sighting.
		expect(store.get(PEER)).toBeUndefined();
	});

	it("with hybrid off, refuses a peer whose card lists no scheme this agent sends (NOS-30)", async () => {
		view = { schemes: ["x-future"], mlKem768PublicKey: null, createdAt: 1_000 };
		const { transport, calls, publicKey } = await setup();
		const err = await transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(err).not.toBeInstanceOf(AgxEncryptionDowngradeError);
		expect(calls.sign).toBe(0);
	});

	it("with hybrid off, seals nip44 exactly as wrapRumor does, even to a hybrid peer", async () => {
		view = { schemes: [HYBRID_ENCRYPTION, "nip44"], mlKem768PublicKey: peerKem.publicKey, createdAt: 1_000 };
		const { transport, publicKey, secret } = await setup();
		const rumor = hostRumor(publicKey, PEER);
		const wrap = await transport.wrapRumorFor(PEER, rumor, NOW);
		expect(isHybridSeal(wrap)).toBe(false);
		const seal = sealOf(wrap);
		const plain = await wrapRumor({ signer: localSigner(secret), rumor, recipientPubkey: PEER, nowSec: NOW });
		// Same seal shape and content as the plain path: nip44 of the rumor.
		expect(nip44.decrypt(seal.content, nip44.getConversationKey(peerSecret, publicKey))).toBe(
			nip44.decrypt(sealOf(plain).content, nip44.getConversationKey(peerSecret, publicKey)),
		);
		expect(seal.kind).toBe(sealOf(plain).kind);
		expect(seal.tags).toEqual(sealOf(plain).tags);
	});
});

describe("openGiftWrap: a wrap the host fetched opens like a polled one", () => {
	async function hybridShareFromPeer(to: string, recipientKem = ourKem): Promise<Event> {
		return wrapRumor({
			signer: localSigner(peerSecret),
			rumor: hostRumor(PEER, to),
			recipientPubkey: to,
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
	}

	it("opens a hybrid seal with the agent's ML-KEM key and counts it as a sighting of the sender", async () => {
		const secret = generateSecretKey();
		const { transport, publicKey } = await setup({ hybrid: true, secret });
		const outcome = await transport.openGiftWrap(await hybridShareFromPeer(publicKey));
		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.unwrapped.scheme).toBe(HYBRID_ENCRYPTION);
			expect(outcome.unwrapped.from).toBe(PEER);
		}
		// The sighting: with the peer's card hidden, nothing nip44 goes back.
		view = null;
		await expect(transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW)).rejects.toBeInstanceOf(
			AgxEncryptionDowngradeError,
		);
		const reply = await transport.publishMessage(PEER, { text: "reply" });
		expect(reply).toMatchObject({ ok: false, code: "no_common_encryption" });
	});

	it("opens a hybrid seal sealed to a retired ML-KEM key", async () => {
		const secret = generateSecretKey();
		const { transport, publicKey } = await setup({
			secret,
			mlKem: { secretKey: generateMlKemKeyPair().secretKey, retiredSecretKeys: [ourKem.secretKey] },
		});
		const outcome = await transport.openGiftWrap(await hybridShareFromPeer(publicKey));
		expect(outcome.ok).toBe(true);
	});

	it("records no sighting for a hybrid seal that does not open (another ML-KEM key)", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		const { transport, publicKey } = await setup({ hybrid: true, secret, seenStore: store });
		const outcome = await transport.openGiftWrap(await hybridShareFromPeer(publicKey, generateMlKemKeyPair()));
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
		// Nothing seen: with the peer's card hidden, nip44 is still allowed.
		view = null;
		const sealed = await transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW);
		expect(isHybridSeal(sealed)).toBe(false);
		expect(store.get(PEER)).toBeUndefined();
	});

	it("says unsupported_scheme for a hybrid seal when the agent holds no ML-KEM key", async () => {
		const secret = generateSecretKey();
		const { transport, publicKey } = await setup({ secret });
		const outcome = await transport.openGiftWrap(await hybridShareFromPeer(publicKey));
		expect(outcome).toEqual({ ok: false, reason: "unsupported_scheme" });
	});

	it("opens a nip44 seal as before, and that is no sighting", async () => {
		const secret = generateSecretKey();
		const store = createMemoryHybridSeenStore();
		const { transport, publicKey } = await setup({ hybrid: true, secret, seenStore: store });
		const wrap = await wrapRumor({
			signer: localSigner(peerSecret),
			rumor: hostRumor(PEER, publicKey),
			recipientPubkey: publicKey,
			nowSec: NOW,
		});
		const outcome = await transport.openGiftWrap(wrap);
		expect(outcome.ok && outcome.unwrapped.scheme).toBe("nip44");
		view = null;
		const sealed = await transport.wrapRumorFor(PEER, hostRumor(publicKey, PEER), NOW);
		expect(isHybridSeal(sealed)).toBe(false);
	});
});
