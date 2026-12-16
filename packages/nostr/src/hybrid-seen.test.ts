import { describe, expect, it } from "vitest";
import {
	createMemoryHybridSeenStore,
	createRecentSightings,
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
