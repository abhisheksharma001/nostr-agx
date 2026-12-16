import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { HYBRID_SEEN_MAX_PEERS } from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandbox } from "../test/helpers.js";
import { fileHybridSeenStore } from "./hybrid-seen-file.js";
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
