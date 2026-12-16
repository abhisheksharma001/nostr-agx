import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	generateMlKemKeyPair,
	HYBRID_SEEN_MAX_PEERS,
	mlKemPublicKeyToBase64,
} from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandbox } from "../test/helpers.js";
import { __lockForTests, fileHybridSeenStore } from "./hybrid-seen-file.js";
import { hybridSeenPath } from "./paths.js";

// NOS-31 part B fix round 1 (review M1): the CLI keeps the "this peer uses
// hybrid" record in profiles/<name>/hybrid-seen.json, so each `agx send` (one
// process per send) still refuses to downgrade a peer an earlier one saw.
// Written like the other private files; merged with what is on disk on every
// write, so two processes cannot roll each other's record back; capped, and a
// full file refuses new peers instead of forgetting old ones.

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => box.restore());

const onDisk = () =>
	JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")) as {
		version: number;
		peers: Record<string, number>;
	};

describe("fileHybridSeenStore", () => {
	it("keeps the record in a private file another store (another process) reads", () => {
		const first = fileHybridSeenStore("default");
		expect(first.get(A)).toBeUndefined();
		expect(first.record(A, 2_000)).toBe(true);
		expect(statSync(hybridSeenPath("default")).mode & 0o777).toBe(0o600);
		expect(onDisk()).toEqual({ version: 1, peers: { [A]: 2_000 } });
		expect(fileHybridSeenStore("default").get(A)).toBe(2_000);
	});

	it("never lowers a time, its own or one another process wrote", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 2_000);
		store.record(A, 1_000);
		expect(store.get(A)).toBe(2_000);
		writeFileSync(hybridSeenPath("default"), JSON.stringify({ version: 1, peers: { [A]: 5_000 } }), {
			mode: 0o600,
		});
		store.record(A, 3_000);
		expect(onDisk().peers[A]).toBe(5_000);
	});

	it("keeps what another process added in the meantime", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 1);
		writeFileSync(
			hybridSeenPath("default"),
			JSON.stringify({ version: 1, peers: { [A]: 1, [B]: 7 } }),
			{ mode: 0o600 },
		);
		store.record(C, 3);
		expect(onDisk().peers).toEqual({ [A]: 1, [B]: 7, [C]: 3 });
	});

	it("forgets a peer only for a newer card", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 2_000);
		store.forget(A, 2_000);
		expect(store.get(A)).toBe(2_000);
		store.forget(A, 2_001);
		expect(store.get(A)).toBeUndefined();
		expect(onDisk().peers).toEqual({});
	});

	it("refuses a new peer when full and keeps every peer it has", () => {
		const store = fileHybridSeenStore("default", { maxPeers: 2 });
		store.record(A, 1);
		store.record(B, 1);
		expect(store.record(C, 1)).toBe(false);
		expect(onDisk().peers).toEqual({ [A]: 1, [B]: 1 });
		expect(store.record(A, 9)).toBe(true);
		expect(HYBRID_SEEN_MAX_PEERS).toBe(10_000);
	});

	it("refuses a file it cannot read, in words that do not quote it", () => {
		mkdirSync(dirname(hybridSeenPath("default")), { recursive: true });
		writeFileSync(hybridSeenPath("default"), "{not json SECRET-ISH", { mode: 0o600 });
		const store = fileHybridSeenStore("default");
		let message = "";
		try {
			store.get(A);
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).toMatch(/not a valid agx hybrid-seen file/);
		expect(message).not.toMatch(/SECRET-ISH/);
	});

	it("refuses a file with a bad entry", () => {
		mkdirSync(dirname(hybridSeenPath("default")), { recursive: true });
		writeFileSync(
			hybridSeenPath("default"),
			JSON.stringify({ version: 1, peers: { [A]: -5 } }),
			{ mode: 0o600 },
		);
		expect(() => fileHybridSeenStore("default").get(A)).toThrow(/not a valid agx hybrid-seen file/);
	});
});

describe("fileHybridSeenStore, fix round 2", () => {
	it("refuses a file other users can read, like the key file", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 1);
		chmodSync(hybridSeenPath("default"), 0o644);
		expect(() => store.get(A)).toThrow(/readable by other users/);
	});

	it("writes under a lock file, and leaves none behind (review m-a)", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 1);
		store.forget(A, 2);
		expect(existsSync(`${hybridSeenPath("default")}.lock`)).toBe(false);
	});

	it("waits for a lock another process holds, then gives up with an error", () => {
		const store = fileHybridSeenStore("default", { lockTimeoutMs: 50 });
		store.record(A, 1);
		writeFileSync(`${hybridSeenPath("default")}.lock`, "4242", { mode: 0o600 });
		expect(() => store.record(B, 1)).toThrow(/locked/);
		expect(onDisk().peers).toEqual({ [A]: 1 });
	});

	it("takes over a lock left behind by a process that died", () => {
		const store = fileHybridSeenStore("default", { lockTimeoutMs: 50 });
		store.record(A, 1);
		const lock = `${hybridSeenPath("default")}.lock`;
		writeFileSync(lock, "4242", { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		expect(store.record(B, 1)).toBe(true);
		expect(onDisk().peers).toEqual({ [A]: 1, [B]: 1 });
		expect(existsSync(lock)).toBe(false);
	});
});

describe("fileHybridSeenStore, keys learned from messages (fix round 3, review N1)", () => {
	const k1 = generateMlKemKeyPair().publicKey;
	const k2 = generateMlKemKeyPair().publicKey;

	it("keeps the newest key per peer in the file, for another process", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 2_000);
		store.recordKey?.(A, k1, 2_000);
		store.recordKey?.(A, k2, 1_000);
		const other = fileHybridSeenStore("default");
		expect(other.getKey?.(A)).toEqual({ key: k1, at: 2_000 });
		expect(
			(JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")) as { keys: unknown }).keys,
		).toEqual({ [A]: { ek: mlKemPublicKeyToBase64(k1), at: 2_000 } });
		store.recordKey?.(A, k2, 3_000);
		expect(other.getKey?.(A)).toEqual({ key: k2, at: 3_000 });
	});

	it("forgets the key with the peer, for a newer card", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 2_000);
		store.recordKey?.(A, k1, 2_000);
		store.forget(A, 2_001);
		expect(store.getKey?.(A)).toBeUndefined();
	});

	it("keeps at most maxKeys keys, dropping the oldest", () => {
		const store = fileHybridSeenStore("default", { maxKeys: 2 });
		store.recordKey?.(A, k1, 1);
		store.recordKey?.(B, k1, 3);
		store.recordKey?.(C, k1, 2);
		expect(store.getKey?.(A)).toBeUndefined();
		expect(store.getKey?.(B)?.at).toBe(3);
		expect(store.getKey?.(C)?.at).toBe(2);
	});

	it("records a key under the same lock", () => {
		const store = fileHybridSeenStore("default", { lockTimeoutMs: 50 });
		store.record(A, 1);
		writeFileSync(`${hybridSeenPath("default")}.lock`, "4242", { mode: 0o600 });
		expect(() => store.recordKey?.(A, k1, 1)).toThrow(/locked/);
		expect(fileHybridSeenStore("default").getKey?.(A)).toBeUndefined();
	});

	it("refuses a file whose key fails the card key's checks", () => {
		const bad = k1.slice();
		bad[0] = 0xff;
		bad[1] = 0x0f | (bad[1] & 0xf0);
		mkdirSync(dirname(hybridSeenPath("default")), { recursive: true });
		writeFileSync(
			hybridSeenPath("default"),
			JSON.stringify({ version: 1, peers: {}, keys: { [A]: { ek: mlKemPublicKeyToBase64(bad), at: 1 } } }),
			{ mode: 0o600 },
		);
		expect(() => fileHybridSeenStore("default").getKey?.(A)).toThrow(/not a valid agx hybrid-seen file/);
	});
});

describe("fileHybridSeenStore, final polish: answered tier (review m-f)", () => {
	it("keeps answered peers in their own tier, dropping the oldest, and never drops a card sighting", () => {
		const store = fileHybridSeenStore("default", { maxPeers: 1, maxAnsweredPeers: 2 });
		expect(store.record(A, 5)).toBe(true);
		expect(store.record(B, 1, { answered: true })).toBe(true);
		expect(store.record(C, 2, { answered: true })).toBe(true);
		const D = "d".repeat(64);
		expect(store.record(D, 3, { answered: true })).toBe(true);
		const other = fileHybridSeenStore("default");
		expect(other.get(A)).toBe(5);
		expect(other.get(B)).toBeUndefined();
		expect(other.get(C)).toBe(2);
		expect(other.get(D)).toBe(3);
		const disk = JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")) as {
			peers: Record<string, number>;
			answered: Record<string, number>;
		};
		expect(disk.peers).toEqual({ [A]: 5 });
		expect(disk.answered).toEqual({ [C]: 2, [D]: 3 });
		// Full kept tier: a new card sighting is still refused, not evicted into.
		expect(store.record("e".repeat(64), 1)).toBe(false);
	});

	it("moves an answered peer to the kept tier when its card is seen, and forgets both", () => {
		const store = fileHybridSeenStore("default");
		store.record(A, 7, { answered: true });
		store.record(A, 3);
		const disk = JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")) as {
			peers: Record<string, number>;
			answered?: Record<string, number>;
		};
		expect(disk.peers).toEqual({ [A]: 7 });
		expect(disk.answered ?? {}).toEqual({});
		store.record(B, 4, { answered: true });
		store.forget(B, 5);
		expect(store.get(B)).toBeUndefined();
	});
});

describe("fileHybridSeenStore, final polish: the lock (review m-g)", () => {
	const lockPath = () => `${hybridSeenPath("default")}.lock`;

	it("writes a random token into the lock", () => {
		const seen: string[] = [];
		for (let i = 0; i < 2; i++) {
			__lockForTests.withLock(lockPath(), 50, () => {
				seen.push(readFileSync(lockPath(), "utf8"));
			});
		}
		expect(seen[0]).toMatch(/^[0-9a-f]{32}$/);
		expect(seen[1]).toMatch(/^[0-9a-f]{32}$/);
		expect(seen[0]).not.toBe(seen[1]);
		expect(existsSync(lockPath())).toBe(false);
	});

	it("does not remove a lock another process took over while it held it", () => {
		const out = __lockForTests.withLock(lockPath(), 50, () => {
			writeFileSync(lockPath(), "f".repeat(32));
			return 1;
		});
		expect(out).toBe(1);
		expect(readFileSync(lockPath(), "utf8")).toBe("f".repeat(32));
	});

	it("reports a good write even when its lock is gone at release", () => {
		const out = __lockForTests.withLock(lockPath(), 50, () => {
			unlinkSync(lockPath());
			return 7;
		});
		expect(out).toBe(7);
	});

	it("takes over a stale lock by renaming it, and leaves nothing behind", () => {
		mkdirSync(dirname(lockPath()), { recursive: true });
		writeFileSync(lockPath(), "0".repeat(32), { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath(), old, old);
		expect(__lockForTests.withLock(lockPath(), 50, () => 3)).toBe(3);
		expect(readdirSync(dirname(lockPath())).filter((f) => f.includes(".lock"))).toEqual([]);
	});

	it("puts back a fresh lock it renamed by mistake (another waiter took over first)", () => {
		mkdirSync(dirname(lockPath()), { recursive: true });
		writeFileSync(lockPath(), "a".repeat(32), { mode: 0o600 });
		// We saw a stale lock holding "0...0"; by the time we rename, it holds
		// another waiter's fresh token.
		expect(__lockForTests.takeOverStale(lockPath(), "0".repeat(32))).toBe(false);
		expect(readFileSync(lockPath(), "utf8")).toBe("a".repeat(32));
		expect(readdirSync(dirname(lockPath())).filter((f) => f.includes(".lock"))).toEqual([
			"hybrid-seen.json.lock",
		]);
	});

	it("takes over the stale lock it saw", () => {
		mkdirSync(dirname(lockPath()), { recursive: true });
		writeFileSync(lockPath(), "0".repeat(32), { mode: 0o600 });
		expect(__lockForTests.takeOverStale(lockPath(), "0".repeat(32))).toBe(true);
		expect(existsSync(lockPath())).toBe(false);
	});
});
