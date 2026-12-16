import type { Event, Filter } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 limit fix B. The Agent Card of a peer is asked of relays the PEER
// advertises, which are dialled like any peer relay: through the per-relay
// socket selector (a transport with a remote-DNS proxy dials peer relays on a
// pinned-DNS socket), and with the same checks on what comes back. The relay is
// replaced by a mock that answers with what the test says.

const mockVerify = vi.fn();
let answer: (url: string, filter: Filter) => Event[] = () => [];
const { connectRelay } = vi.hoisted(() => ({ connectRelay: vi.fn() }));

vi.mock("nostr-tools", () => ({
	verifyEvent: (ev: Event) => mockVerify(ev),
	getEventHash: (ev: Event) => ev.id,
	finalizeEvent: (ev: unknown) => ev,
}));
vi.mock("nostr-tools/relay", () => ({ Relay: { connect: connectRelay } }));

import { CARD_KIND } from "./kinds";
import { fetchByAuthorWithStatus } from "./relay-pool";

const PEER = "b".repeat(64);
const OTHER = "c".repeat(64);

function cardEvent(overrides: Partial<Event> = {}): Event {
	return {
		id: Math.random().toString(36).slice(2),
		pubkey: PEER,
		kind: CARD_KIND,
		created_at: 1000,
		tags: [],
		content: "{}",
		sig: "sig",
		...overrides,
	} as Event;
}

beforeEach(() => {
	mockVerify.mockReset();
	mockVerify.mockReturnValue(true);
	connectRelay.mockReset();
	connectRelay.mockImplementation(async (url: string) => ({
		onauth: undefined,
		close: vi.fn(),
		subscribe(
			filters: Filter[],
			h: { onevent: (e: Event) => void; oneose?: () => void },
		) {
			queueMicrotask(() => {
				for (const e of answer(url, filters[0] as Filter)) {
					h.onevent(e);
				}
				h.oneose?.();
			});
			return { close: vi.fn() };
		},
	}));
	answer = () => [];
});

describe("fetchByAuthorWithStatus: a socket per relay", () => {
	class OperatorSocket {}
	class PinnedSocket {}

	it("dials each relay on the socket the selector picks, and the rest on `ws`", async () => {
		await fetchByAuthorWithStatus({
			relays: ["wss://peer.example", "wss://operator.example"],
			author: PEER,
			kinds: [CARD_KIND],
			ws: OperatorSocket,
			wsForRelay: (url) => (url.includes("peer") ? PinnedSocket : undefined),
		});

		const socketFor = (url: string) =>
			(
				connectRelay.mock.calls.find(([u]) => u === url)?.[1] as {
					websocketImplementation?: unknown;
				}
			).websocketImplementation;
		expect(socketFor("wss://peer.example")).toBe(PinnedSocket);
		expect(socketFor("wss://operator.example")).toBe(OperatorSocket);
	});
});

describe("fetchByAuthorWithStatus: only what the peer signed counts", () => {
	it("drops a card whose signature does not verify, another author's, and another kind", async () => {
		mockVerify.mockImplementation((e: Event) => e.id !== "forged");
		answer = () => [
			cardEvent({ id: "forged" }),
			cardEvent({ id: "impostor", pubkey: OTHER }),
			cardEvent({ id: "wrong-kind", kind: 1 }),
			cardEvent({ id: "genuine" }),
		];

		const { events, answered } = await fetchByAuthorWithStatus({
			relays: ["wss://peer.example"],
			author: PEER,
			kinds: [CARD_KIND],
		});

		expect(events.map((e) => e.id)).toEqual(["genuine"]);
		expect(answered).toBe(1);
	});
});
