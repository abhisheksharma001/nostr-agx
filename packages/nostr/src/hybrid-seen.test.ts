import { describe, expect, it } from "vitest";
import {
	createMemoryHybridSeenStore,
	createRecentKeys,
	createRecentSightings,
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
