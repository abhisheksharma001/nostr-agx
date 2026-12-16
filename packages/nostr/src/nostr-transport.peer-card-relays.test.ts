import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 limit fix B: "the card is asked of the sender's own relays only". A
// sender with hybrid on whose own relays have no card for a peer also asks the
// relays the PEER writes to (its NIP-65 list, `write` or unmarked relays, at most
// MAX_PEER_CARD_RELAYS of them, never one the sender already asked). The relay
// list and the card come back through the same checks as ever (public wss://
// only, signed by the peer); here the discovery calls are replaced, as in
// nostr-transport.hybrid.test.ts, and record what they were asked.

const publishToRelays = vi.fn();
const pollInbox = vi.fn();
type View = {
	schemes?: string[];
	mlKem768PublicKey: Uint8Array | null;
	createdAt: number;
} | null;
/** What a peer's card says, wherever it is found. */
let view: View = null;
/** The relays that hold the card: a lookup that includes one of them finds it. */
let holders = new Set<string>();
/** Relays that do not answer: a lookup that includes one is not complete. */
let silent = new Set<string>();
/** Relays whose lookup fails outright: a lookup that includes one rejects. */
let failing = new Set<string>();
/** What the peer's NIP-65 list resolves to. */
let peerList: { relays: string[]; outbox?: string[] };
/** The addresses the SSRF check approved for each peer relay host. */
let peerPins = new Map<string, string[]>();
const cardLookups: Array<{
	relays: string[];
	options: { withEncryption?: boolean; wsForRelay?: (url: string) => unknown } | undefined;
}> = [];

vi.mock("nostr-tools/relay", () => ({ useWebSocketImplementation: vi.fn() }));
vi.mock("./relay-pool", () => ({
	publishToRelays: (...args: unknown[]) => publishToRelays(...args),
	pollInbox: (...args: unknown[]) => pollInbox(...args),
	listenEvents: vi.fn(async () => []),
}));
vi.mock("./discovery", async (importOriginal) => ({
	...(await importOriginal<typeof import("./discovery")>()),
	resolvePeerRelaysWithPins: async () => ({ ...peerList, pins: peerPins }),
	resolvePeerCardWithStatus: async (
		_pubkey: string,
		relays: string[],
		_signer: unknown,
		_ws: unknown,
		options: (typeof cardLookups)[number]["options"],
	) => {
		cardLookups.push({ relays: [...relays], options });
		if (relays.some((r) => failing.has(r))) {
			throw new Error("lookup failed");
		}
		const found = relays.some((r) => holders.has(r));
		return {
			card: found ? { displayName: "peer", capabilities: [], nip05: null } : null,
			reachable: relays.some((r) => !silent.has(r)),
			encryption: found ? view : null,
			complete: !relays.some((r) => silent.has(r)),
		};
	},
}));

import { type Event, generateSecretKey, getPublicKey, nip44 } from "nostr-tools";
import { HYBRID_ENCRYPTION } from "./encryption";
import { HYBRID_SCHEME, generateMlKemKeyPair } from "./hybrid";
import { createMemoryHybridSeenStore } from "./hybrid-seen";
import {
	__resetHybridSeenForTests,
	__resetPeerRelayCacheForTests,
	NostrTransport,
} from "./nostr-transport";
import { localSigner } from "./signer";

const peerSecret = generateSecretKey();
const PEER = getPublicKey(peerSecret);
const peerKem = generateMlKemKeyPair();
const ourKem = generateMlKemKeyPair();

const OURS = "wss://ours.example";
const PEER_OUT = "wss://peer-out.example";

async function setup(hybrid = true, extra: { ws?: unknown; relayProxy?: string } = {}) {
	return NostrTransport.create({
		signer: localSigner(generateSecretKey()),
		relays: [OURS],
		...extra,
		...(hybrid
			? { mlKem: { secretKey: ourKem.secretKey, seenStore: createMemoryHybridSeenStore() } }
			: {}),
	});
}

const hybridCard = (createdAt = 1_000): View => ({
	schemes: [HYBRID_ENCRYPTION, "nip44"],
	mlKem768PublicKey: peerKem.publicKey,
	createdAt,
});

function sentHybrid(): boolean {
	const wrap = publishToRelays.mock.calls.at(-1)?.[1] as Event;
	const seal = JSON.parse(
		nip44.decrypt(wrap.content, nip44.getConversationKey(peerSecret, wrap.pubkey)),
	) as Event;
	return seal.content.startsWith(`${HYBRID_SCHEME}:`);
}

/** The relays each card lookup asked, in order. */
const asked = () => cardLookups.map((l) => l.relays);

beforeEach(() => {
	vi.clearAllMocks();
	cardLookups.length = 0;
	view = hybridCard();
	holders = new Set();
	silent = new Set();
	failing = new Set();
	peerList = { relays: [PEER_OUT], outbox: [PEER_OUT] };
	peerPins = new Map();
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

describe("a card that is not on the sender's relays", () => {
	it("is asked of the relays the peer writes to, and a hybrid card found there is used", async () => {
		holders = new Set([PEER_OUT]);
		peerList = {
			relays: ["wss://inbox.example", PEER_OUT],
			outbox: [PEER_OUT],
		};
		const transport = await setup();

		const res = await transport.publishMessage(PEER, { text: "hi" });

		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		// Own relays first; then the peer's write relay, and not its read relay.
		expect(asked()).toEqual([[OURS], [PEER_OUT]]);
		expect(cardLookups[1]?.options?.withEncryption).toBe(true);
	});

	it("is asked per relay on the socket the transport picks for a peer relay", async () => {
		holders = new Set([PEER_OUT]);
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		const select = cardLookups[1]?.options?.wsForRelay;
		expect(typeof select).toBe("function");
		// No relay proxy here, so no relay needs a pinned socket.
		expect(select?.(PEER_OUT)).toBeUndefined();
	});

	it("is dialled on the pinned-DNS socket when a relay proxy is in use, as any peer relay is", async () => {
		class FakeWebSocket {}
		peerPins.set("peer-out.example", ["1.1.1.1"]);
		holders = new Set([PEER_OUT]);
		const transport = await setup(true, {
			ws: FakeWebSocket,
			relayProxy: "socks5://127.0.0.1:1080",
		});

		await transport.publishMessage(PEER, { text: "hi" });

		const select = cardLookups[1]?.options?.wsForRelay;
		expect(select?.(OURS)).toBeUndefined();
		expect(select?.(PEER_OUT)).toBeDefined();
		expect(select?.(PEER_OUT)).not.toBe(FakeWebSocket);
	});

	it("is asked of at most three of the peer's relays, the first three it lists", async () => {
		const many = Array.from({ length: 6 }, (_, i) => `wss://out${i}.example`);
		peerList = { relays: many, outbox: many };
		holders = new Set([many[4] as string]);
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS], many.slice(0, 3)]);
		// The card sits on the fifth: out of reach, so this reads as legacy.
		expect(sentHybrid()).toBe(false);
	});

	it("is not asked again of a relay the sender already asked", async () => {
		peerList = {
			relays: ["wss://OURS.example/", PEER_OUT],
			outbox: ["wss://OURS.example/", PEER_OUT],
		};
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS], [PEER_OUT]]);
	});

	it("is not asked of the peer's relays when they are all ones the sender asked", async () => {
		peerList = { relays: [OURS], outbox: [OURS] };
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS]]);
	});

	it("is not asked of a relay the peer lists only for reading", async () => {
		holders = new Set(["wss://inbox.example"]);
		peerList = { relays: ["wss://inbox.example"], outbox: [] };
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS]]);
		expect(sentHybrid()).toBe(false);
	});

	it("is not asked of the peer's relays when the resolver reports no write relays", async () => {
		holders = new Set([PEER_OUT]);
		peerList = { relays: [PEER_OUT] };
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS]]);
	});

	it("is not asked of the peer's relays at all by an agent with hybrid off", async () => {
		holders = new Set([PEER_OUT]);
		const transport = await setup(false);

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS]]);
		expect(sentHybrid()).toBe(false);
	});

	it("is looked for on the peer's relays for a receipt too", async () => {
		holders = new Set([PEER_OUT]);
		const transport = await setup();

		const res = await transport.publishReceipt(PEER, {
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
		});

		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
		expect(asked()).toEqual([[OURS], [PEER_OUT]]);
	});
});

describe("a card that is on the sender's relays", () => {
	it("leaves the peer's relays alone", async () => {
		holders = new Set([OURS]);
		const transport = await setup();

		await transport.publishMessage(PEER, { text: "hi" });

		expect(asked()).toEqual([[OURS]]);
		expect(sentHybrid()).toBe(true);
	});
});

describe("the answer is remembered only when every relay asked answered", () => {
	it("remembers that nobody has a card, and does not ask again within the window", async () => {
		const transport = await setup();
		await transport.publishMessage(PEER, { text: "one" });
		await transport.publishMessage(PEER, { text: "two" });

		expect(asked()).toEqual([[OURS], [PEER_OUT]]);
	});

	it("asks again on the next send when a relay of the peer did not answer", async () => {
		silent = new Set([PEER_OUT]);
		const transport = await setup();
		await transport.publishMessage(PEER, { text: "one" });
		silent = new Set();
		holders = new Set([PEER_OUT]);
		await transport.publishMessage(PEER, { text: "two" });

		expect(asked()).toEqual([[OURS], [PEER_OUT], [OURS], [PEER_OUT]]);
		expect(sentHybrid()).toBe(true);
	});
});

describe("the answer is not remembered when a lookup was incomplete or failed", () => {
	it("asks again when the sender's own relays did not all answer, whatever the peer's relays said", async () => {
		silent = new Set([OURS]);
		const transport = await setup();
		await transport.publishMessage(PEER, { text: "one" });
		silent = new Set();
		holders = new Set([OURS]);
		await transport.publishMessage(PEER, { text: "two" });

		expect(asked()).toEqual([[OURS], [PEER_OUT], [OURS]]);
		expect(sentHybrid()).toBe(true);
	});

	it("asks again when the lookup on the peer's relays failed, and sends nip44 meanwhile", async () => {
		failing = new Set([PEER_OUT]);
		const transport = await setup();
		expect((await transport.publishMessage(PEER, { text: "one" })).ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		failing = new Set();
		holders = new Set([PEER_OUT]);
		await transport.publishMessage(PEER, { text: "two" });

		expect(asked()).toEqual([[OURS], [PEER_OUT], [OURS], [PEER_OUT]]);
		expect(sentHybrid()).toBe(true);
	});
});

describe("where the peer's relays are not asked", () => {
	it("never for the sender's own card", async () => {
		const transport = await setup();

		await transport.resolvePeer(transport.whoami());

		expect(asked()).toEqual([[OURS]]);
	});

	it("when the lookup on the sender's relays failed outright", async () => {
		failing = new Set([OURS]);
		const transport = await setup();

		const res = await transport.publishMessage(PEER, { text: "hi" });

		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(false);
		expect(asked()).toEqual([[OURS]]);
	});
});

describe("the no-downgrade rule with a card on the peer's relays", () => {
	it("keeps sending hybrid when the card is gone from the sender's relays but on the peer's", async () => {
		holders = new Set([OURS]);
		const transport = await setup();
		expect((await transport.publishMessage(PEER, { text: "first" })).ok).toBe(true);
		expect(sentHybrid()).toBe(true);

		// A new window: the sender's relays lost the card; the peer's relay has it.
		__resetPeerRelayCacheForTests();
		holders = new Set([PEER_OUT]);
		const res = await transport.publishMessage(PEER, { text: "second" });

		expect(res.ok).toBe(true);
		expect(sentHybrid()).toBe(true);
	});

	it("still refuses nip44 when the card is on neither the sender's relays nor the peer's", async () => {
		holders = new Set([OURS]);
		const transport = await setup();
		await transport.publishMessage(PEER, { text: "first" });
		publishToRelays.mockClear();

		__resetPeerRelayCacheForTests();
		holders = new Set();
		const res = await transport.publishMessage(PEER, { text: "second" });

		expect(res).toMatchObject({ ok: false, code: "no_common_encryption" });
		expect(publishToRelays).not.toHaveBeenCalled();
	});
});

describe("resolvePeer", () => {
	it("returns a card found on the peer's own relays", async () => {
		holders = new Set([PEER_OUT]);
		const transport = await setup();

		const peer = await transport.resolvePeer(PEER);

		expect(peer.card).toMatchObject({ displayName: "peer" });
		expect(asked()).toEqual([[OURS], [PEER_OUT]]);
	});
});
