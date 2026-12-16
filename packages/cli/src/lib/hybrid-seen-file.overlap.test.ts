import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A holder that stalls past the 10 s lock timeout can overlap with the next
// writer, and the other writer's file can replace ours. The write of a sighting
// reads the file again after its rename, while it still holds the lock, and
// writes once more if the sighting is gone (NOS-31 limit fix A).
//
// The other process is played out inside the file-system call, like the lock
// races in hybrid-seen-file.race.test.ts: right after our rename onto the data
// file, "the other process" renames its own file over it.
const hooks = vi.hoisted(() => ({
	afterRename: undefined as ((to: string) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		renameSync: ((from: unknown, to: unknown) => {
			(fs.renameSync as (...a: unknown[]) => unknown)(from, to);
			hooks.afterRename?.(String(to));
		}) as typeof fs.renameSync,
	};
});

const { generateMlKemKeyPair, mlKemPublicKeyToBase64 } = await import("@nostr-agx/nostr");
const { sandbox } = await import("../test/helpers.js");
const { fileHybridSeenStore } = await import("./hybrid-seen-file.js");
const { hybridSeenPath } = await import("./paths.js");

const A = "a".repeat(64);
const B = "b".repeat(64);

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
});
afterEach(() => {
	hooks.afterRename = undefined;
	box.restore();
});

const dataPath = () => hybridSeenPath("default");
const onDisk = () =>
	JSON.parse(readFileSync(dataPath(), "utf8")) as {
		version: number;
		peers: Record<string, number>;
		answered?: Record<string, number>;
		keys?: Record<string, { ek: string; at: number }>;
	};

/** The other process's file replaces the data file right after our rename. */
function otherWriterReplaces(content: unknown, times = 1): { renames: () => number } {
	let renames = 0;
	hooks.afterRename = (to) => {
		if (to !== dataPath()) {
			return;
		}
		renames += 1;
		if (renames <= times) {
			writeFileSync(dataPath(), JSON.stringify(content), { mode: 0o600 });
		}
	};
	return { renames: () => renames };
}

describe("fileHybridSeenStore: a sighting another writer's file replaced", () => {
	it("writes it again, merged with what the other writer saved", () => {
		const ek = mlKemPublicKeyToBase64(generateMlKemKeyPair().publicKey);
		otherWriterReplaces({
			version: 1,
			peers: { [B]: 3_000 },
			keys: { [B]: { ek, at: 2_500 } },
		});
		const store = fileHybridSeenStore("default");

		expect(store.record(A, 2_000)).toBe(true);

		const saved = onDisk();
		expect(saved.peers).toEqual({ [A]: 2_000, [B]: 3_000 });
		expect(saved.keys?.[B]).toEqual({ ek, at: 2_500 });
		expect(store.get(A)).toBe(2_000);
	});

	it("does the same for a peer saved only because this agent answered it", () => {
		otherWriterReplaces({ version: 1, peers: { [B]: 3_000 } });
		const store = fileHybridSeenStore("default");

		expect(store.record(A, 2_000, { answered: true })).toBe(true);

		const saved = onDisk();
		expect(saved.peers).toEqual({ [B]: 3_000 });
		expect(saved.answered).toEqual({ [A]: 2_000 });
	});

	it("writes once more at most, then reports the sighting as not saved", () => {
		const overwrites = otherWriterReplaces({ version: 1, peers: { [B]: 3_000 } }, 5);
		const store = fileHybridSeenStore("default");

		expect(() => store.record(A, 2_000)).toThrow(/another agx process/);

		// The first write and one more: not a loop.
		expect(overwrites.renames()).toBe(2);
		// Never torn: the file is the other writer's whole file, and the lock is released.
		expect(onDisk().peers).toEqual({ [B]: 3_000 });
		expect(readdirSync(dirname(dataPath())).filter((f) => f.endsWith(".lock"))).toEqual([]);
		expect(existsSync(`${dataPath()}.lock`)).toBe(false);
	});

	it.each([
		["the same time", 2_000],
		["a newer time", 5_000],
	])("does not write again when the other writer saved %s", (_name, time) => {
		const overwrites = otherWriterReplaces({ version: 1, peers: { [A]: time } });
		const store = fileHybridSeenStore("default");

		expect(store.record(A, 2_000)).toBe(true);

		expect(overwrites.renames()).toBe(1);
		expect(onDisk().peers).toEqual({ [A]: time });
	});
});
