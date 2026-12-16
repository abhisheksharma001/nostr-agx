import { describe, expect, it } from "vitest";
import {
	createMemoryHybridSeenStore,
	createRecentKeys,
	createRecentSightings,
	HYBRID_SEEN_MAX_ANSWERED_PEERS,
	HYBRID_SEEN_MAX_KEYS,
	HYBRID_SEEN_MAX_PEERS,
} from "./hybrid-seen";

// NOS-31 part B fix round 1 (review M1): the "this peer uses hybrid" record is
// a store the host can supply (the CLI keeps it in a file), so a sender that
// starts afresh still refuses to downgrade. The in-memory store is the library
// default. Contract: a record never goes down, a withdrawal only removes what is
// older than the card that withdrew it, and a full store refuses new peers
// rather than forgetting old ones (forgetting is a downgrade).

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

describe("createMemoryHybridSeenStore", () => {
	it("keeps the newest time per peer and never lowers it", () => {
		const store = createMemoryHybridSeenStore();
		expect(store.get(A)).toBeUndefined();
		expect(store.record(A, 2_000)).toBe(true);
		expect(store.record(A, 1_000)).toBe(true);
		expect(store.get(A)).toBe(2_000);
		store.record(A, 3_000);
		expect(store.get(A)).toBe(3_000);
	});

	it("forgets a peer only when the withdrawing card is newer than the record", () => {
		const store = createMemoryHybridSeenStore();
		store.record(A, 2_000);
		store.forget(A, 2_000);
		expect(store.get(A)).toBe(2_000);
		store.forget(A, 1_500);
		expect(store.get(A)).toBe(2_000);
		store.forget(A, 2_001);
		expect(store.get(A)).toBeUndefined();
	});

	it("refuses a new peer when full, and keeps every peer it has", () => {
		const store = createMemoryHybridSeenStore({ maxPeers: 2 });
		expect(store.record(A, 1)).toBe(true);
		expect(store.record(B, 1)).toBe(true);
		expect(store.record(C, 1)).toBe(false);
		expect(store.get(C)).toBeUndefined();
		expect(store.get(A)).toBe(1);
		expect(store.get(B)).toBe(1);
		// A peer already there can still be raised.
		expect(store.record(A, 5)).toBe(true);
		expect(store.get(A)).toBe(5);
		// Room again once one is withdrawn.
		store.forget(B, 2);
		expect(store.record(C, 1)).toBe(true);
	});

	it("has a documented default cap", () => {
		expect(HYBRID_SEEN_MAX_PEERS).toBe(10_000);
	});

	it("ignores a time that is not a whole non-negative number", () => {
		const store = createMemoryHybridSeenStore();
		expect(store.record(A, Number.NaN)).toBe(false);
		expect(store.record(A, -1)).toBe(false);
		expect(store.record(A, 1.5)).toBe(false);
		expect(store.get(A)).toBeUndefined();
	});
});

describe("createRecentSightings (fix round 2)", () => {
	it("never lowers a time, and forgets only for a newer card", () => {
		const recent = createRecentSightings(2);
		recent.record("a", 2_000);
		recent.record("a", 1_000);
		expect(recent.get("a")).toBe(2_000);
		recent.forget("a", 2_000);
		expect(recent.get("a")).toBe(2_000);
		recent.forget("a", 2_001);
		expect(recent.get("a")).toBeUndefined();
	});

	it("drops the least recently recorded peer when full", () => {
		const recent = createRecentSightings(2);
		recent.record("a", 1);
		recent.record("b", 1);
		recent.record("a", 2);
		recent.record("c", 1);
		expect(recent.get("b")).toBeUndefined();
		expect(recent.get("a")).toBe(2);
		expect(recent.get("c")).toBe(1);
	});
});

describe("ML-KEM keys learned from messages (fix round 3, review N1)", () => {
	const k1 = new Uint8Array([1]);
	const k2 = new Uint8Array([2]);

	it("the memory store keeps the newest key per peer, and forgets it for a newer card", () => {
		const store = createMemoryHybridSeenStore();
		store.recordKey?.("a", k1, 2_000);
		store.recordKey?.("a", k2, 1_000);
		expect(store.getKey?.("a")).toEqual({ key: k1, at: 2_000 });
		store.recordKey?.("a", k2, 3_000);
		expect(store.getKey?.("a")).toEqual({ key: k2, at: 3_000 });
		store.forget("a", 3_000);
		expect(store.getKey?.("a")).toEqual({ key: k2, at: 3_000 });
		store.forget("a", 3_001);
		expect(store.getKey?.("a")).toBeUndefined();
	});

	it("the memory store keeps at most HYBRID_SEEN_MAX_KEYS keys, dropping the oldest", () => {
		expect(HYBRID_SEEN_MAX_KEYS).toBe(1_000);
		const store = createMemoryHybridSeenStore({ maxKeys: 2 });
		store.recordKey?.("a", k1, 1);
		store.recordKey?.("b", k1, 3);
		store.recordKey?.("c", k1, 2);
		expect(store.getKey?.("a")).toBeUndefined();
		expect(store.getKey?.("b")).toBeDefined();
		expect(store.getKey?.("c")).toBeDefined();
	});

	it("the in-memory key list replaces only with a newer key and drops the least recent", () => {
		const recent = createRecentKeys(2);
		recent.record("a", k1, 2_000);
		recent.record("a", k2, 1_000);
		expect(recent.get("a")).toEqual({ key: k1, at: 2_000 });
		recent.record("b", k1, 1);
		recent.record("c", k1, 1);
		expect(recent.get("a")).toBeUndefined();
		recent.forget("b", 2);
		expect(recent.get("b")).toBeUndefined();
		expect(recent.get("c")).toEqual({ key: k1, at: 1 });
	});
});

describe("two tiers: answered peers may be dropped, card sightings never (final polish, review m-f)", () => {
	it("drops the oldest answered peer when that tier is full, and still records the new one", () => {
		expect(HYBRID_SEEN_MAX_ANSWERED_PEERS).toBe(10_000);
		const store = createMemoryHybridSeenStore({ maxPeers: 2, maxAnsweredPeers: 2 });
		expect(store.record("a", 1, { answered: true })).toBe(true);
		expect(store.record("b", 2, { answered: true })).toBe(true);
		expect(store.record("c", 3, { answered: true })).toBe(true);
		expect(store.get("a")).toBeUndefined();
		expect(store.get("b")).toBe(2);
		expect(store.get("c")).toBe(3);
	});

	it("never drops a card sighting for an answered peer, and refuses a new one when full", () => {
		const store = createMemoryHybridSeenStore({ maxPeers: 1, maxAnsweredPeers: 1 });
		expect(store.record("card", 5)).toBe(true);
		store.record("x", 1, { answered: true });
		store.record("y", 2, { answered: true });
		expect(store.get("card")).toBe(5);
		expect(store.record("card2", 5)).toBe(false);
	});

	it("moves an answered peer to the kept tier once its card is seen", () => {
		const store = createMemoryHybridSeenStore({ maxPeers: 5, maxAnsweredPeers: 1 });
		store.record("p", 7, { answered: true });
		store.record("p", 3);
		store.record("q", 1, { answered: true });
		expect(store.get("p")).toBe(7);
		store.forget("p", 8);
		expect(store.get("p")).toBeUndefined();
	});

	it("keeps an answered sighting of a peer already kept in the kept tier", () => {
		const store = createMemoryHybridSeenStore({ maxPeers: 5, maxAnsweredPeers: 1 });
		store.record("p", 3);
		store.record("p", 9, { answered: true });
		store.record("q", 1, { answered: true });
		store.record("r", 1, { answered: true });
		expect(store.get("p")).toBe(9);
	});
});

describe("two tiers, gap tests from the final-polish break run", () => {
	it("frees the answered slot of a peer that moved to the kept tier (break F5)", () => {
		const store = createMemoryHybridSeenStore({ maxPeers: 5, maxAnsweredPeers: 1 });
		store.record("p", 7, { answered: true });
		store.record("p", 3);
		store.record("q", 1, { answered: true });
		expect(store.get("q")).toBe(1);
	});

	it("keeps the larger time of an answered peer (break T1b)", () => {
		const store = createMemoryHybridSeenStore();
		store.record("a", 5, { answered: true });
		store.record("a", 3, { answered: true });
		expect(store.get("a")).toBe(5);
	});
});
