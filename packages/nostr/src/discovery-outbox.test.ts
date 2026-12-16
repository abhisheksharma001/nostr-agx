import type { Event } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 limit fix B. A peer's card is read from the relays the PEER writes to:
// NIP-65 (kind 10002) marks each `r` tag `write`, `read`, or neither (both),
// and says a client downloading events FROM a user should use that user's
// write relays (https://github.com/nostr-protocol/nips/blob/master/65.md, read
// 2026-12-16). `resolvePeerRelaysWithPins` keeps routing messages by every relay
// the peer lists, as before, and also reports the `outbox` among them.

const mockFetchByAuthor = vi.fn();
const mockFetchByAuthorWithStatus = vi.fn();
const mockAssertPublicUrl = vi.fn();

vi.mock("./relay-pool", () => ({
	fetchByAuthor: (...a: unknown[]) => mockFetchByAuthor(...a),
	fetchByAuthorWithStatus: (...a: unknown[]) => mockFetchByAuthorWithStatus(...a),
}));
vi.mock("./ssrf", () => ({
	assertPublicUrl: (...a: unknown[]) => mockAssertPublicUrl(...a),
}));

import { resolvePeerCardWithStatus, resolvePeerRelaysWithPins } from "./discovery";
import { RELAY_LIST_KIND } from "./kinds";

const PUBKEY = "a".repeat(64);

function relayListEvent(tags: string[][]): Event {
	return {
		id: "relaylist",
		pubkey: PUBKEY,
		kind: RELAY_LIST_KIND,
		created_at: 1000,
		tags,
		content: "",
		sig: "s",
	} as Event;
}

beforeEach(() => {
	vi.clearAllMocks();
	mockAssertPublicUrl.mockResolvedValue({ ok: true, addresses: ["1.1.1.1"] });
});

describe("resolvePeerRelaysWithPins: the peer's write (outbox) relays", () => {
	it("lists the relays marked write or left unmarked, and not those marked read", async () => {
		mockFetchByAuthor.mockResolvedValue([
			relayListEvent([
				["r", "wss://both.example"],
				["r", "wss://write.example", "write"],
				["r", "wss://read.example", "read"],
			]),
		]);

		const resolved = await resolvePeerRelaysWithPins(PUBKEY, ["wss://seed"]);

		expect(resolved.outbox).toEqual(["wss://both.example", "wss://write.example"]);
		// Routing is unchanged: every relay the peer lists is still in `relays`.
		expect(resolved.relays).toEqual([
			"wss://both.example",
			"wss://write.example",
			"wss://read.example",
		]);
	});

	it("does not count a marker that is not read or write", async () => {
		mockFetchByAuthor.mockResolvedValue([
			relayListEvent([
				["r", "wss://odd.example", "inbox"],
				["r", "wss://empty.example", ""],
			]),
		]);

		const resolved = await resolvePeerRelaysWithPins(PUBKEY, ["wss://seed"]);

		expect(resolved.outbox).toEqual([]);
		expect(resolved.relays).toHaveLength(2);
	});

	it("counts a relay listed twice as outbox when one of the tags says write", async () => {
		mockFetchByAuthor.mockResolvedValue([
			relayListEvent([
				["r", "wss://dup.example", "read"],
				["r", "wss://dup.example", "write"],
			]),
		]);

		const resolved = await resolvePeerRelaysWithPins(PUBKEY, ["wss://seed"]);

		expect(resolved.relays).toEqual(["wss://dup.example"]);
		expect(resolved.outbox).toEqual(["wss://dup.example"]);
		expect(mockAssertPublicUrl).toHaveBeenCalledTimes(1);
	});

	it("keeps only relays that passed the public wss:// check", async () => {
		mockFetchByAuthor.mockResolvedValue([
			relayListEvent([
				["r", "ws://plain.example", "write"],
				["r", "wss://private.example", "write"],
				["r", "wss://public.example", "write"],
			]),
		]);
		mockAssertPublicUrl.mockImplementation(async (url: string) =>
			url.startsWith("wss://public")
				? { ok: true, addresses: ["1.1.1.1"] }
				: { ok: false },
		);

		const resolved = await resolvePeerRelaysWithPins(PUBKEY, ["wss://seed"]);

		expect(resolved.outbox).toEqual(["wss://public.example"]);
		expect(mockAssertPublicUrl).toHaveBeenCalledWith(
			"wss://public.example",
			{ protocols: ["wss:"] },
		);
	});

	it("is empty, not missing, when the peer has no relay list on those relays", async () => {
		mockFetchByAuthor.mockResolvedValue([]);

		const resolved = await resolvePeerRelaysWithPins(PUBKEY, ["wss://seed"]);

		expect(resolved.relays).toEqual([]);
		expect(resolved.outbox ?? []).toEqual([]);
	});
});

describe("resolvePeerCardWithStatus: a socket per relay", () => {
	it("hands the per-relay socket selector to the relay lookup", async () => {
		mockFetchByAuthorWithStatus.mockResolvedValue({ events: [], answered: 1 });
		const wsForRelay = () => undefined;

		await resolvePeerCardWithStatus(PUBKEY, ["wss://peer.example"], undefined, undefined, {
			withEncryption: true,
			wsForRelay,
		});

		expect(mockFetchByAuthorWithStatus).toHaveBeenCalledWith(
			expect.objectContaining({ wsForRelay }),
		);
	});

	it("leaves the selector out when none is given", async () => {
		mockFetchByAuthorWithStatus.mockResolvedValue({ events: [], answered: 1 });

		await resolvePeerCardWithStatus(PUBKEY, ["wss://peer.example"]);

		const params = mockFetchByAuthorWithStatus.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(params.wsForRelay).toBeUndefined();
	});
});
