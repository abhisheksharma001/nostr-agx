import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 limit fix A, second guard. A holder that reads the file and then stalls
// past the 10 s lock age (here: inside the flush of its temp file, just before
// its rename) finds on waking that another writer took its lock over and
// finished. Renaming its stale file over the newer one would lose that
// writer's entry without anyone noticing, and the re-read after the rename
// cannot see an entry this writer never read. So just before the rename it
// checks that the lock file still holds ITS token, and if not it does not
// rename: it reads again, merges and writes under a fresh lock.
//
// The other writer is played out inside the flush, like the races in
// hybrid-seen-file.race.test.ts: it runs once the stalled writer has read.
const hooks = vi.hoisted(() => ({
	onFsync: undefined as (() => void) | undefined,
	fsyncs: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		fsyncSync: ((fd: number) => {
			hooks.fsyncs += 1;
			hooks.onFsync?.();
			return fs.fsyncSync(fd);
		}) as typeof fs.fsyncSync,
	};
});

const { sandbox } = await import("../test/helpers.js");
const { fileHybridSeenStore } = await import("./hybrid-seen-file.js");
const { hybridSeenPath } = await import("./paths.js");

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const OTHER_TOKEN = "f".repeat(32);

let box: ReturnType<typeof sandbox>;
beforeEach(() => {
	box = sandbox();
	hooks.fsyncs = 0;
});
afterEach(() => {
	hooks.onFsync = undefined;
	box.restore();
});

const dataPath = () => hybridSeenPath("default");
const lockPath = () => `${dataPath()}.lock`;
const onDisk = () =>
	JSON.parse(readFileSync(dataPath(), "utf8")) as { peers: Record<string, number> };
const leftovers = () =>
	readdirSync(dirname(dataPath())).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"));

/**
 * While the stalled writer flushes, another writer takes its lock over, writes
 * `content` and (unless `stillHolding`) releases its own lock. `times`: how
 * many flushes it does this for.
 */
function otherWriterTakesOver(
	content: unknown,
	{ stillHolding = false, times = 1 } = {},
): void {
	let seen = 0;
	hooks.onFsync = () => {
		seen += 1;
		if (seen > times) {
			return;
		}
		rmSync(lockPath(), { force: true });
		if (stillHolding) {
			writeFileSync(lockPath(), OTHER_TOKEN, { mode: 0o600 });
		}
		writeFileSync(dataPath(), JSON.stringify(content), { mode: 0o600 });
	};
}

describe("fileHybridSeenStore: a lock taken over while the write was being made", () => {
	it("does not rename its stale file over the other writer's: it reads, merges and writes again", () => {
		const store = fileHybridSeenStore("default");
		expect(store.record(C, 1_000)).toBe(true);
		hooks.fsyncs = 0;
		otherWriterTakesOver({ version: 1, peers: { [C]: 1_000, [B]: 3_000 } });

		expect(store.record(A, 2_000)).toBe(true);

		// Both the other writer's entry and ours, and nothing else left behind.
		expect(onDisk().peers).toEqual({ [C]: 1_000, [B]: 3_000, [A]: 2_000 });
		expect(hooks.fsyncs).toBe(2);
		expect(leftovers()).toEqual([]);
	});

	it("leaves the file and the other writer's lock alone while that writer still holds it", () => {
		const store = fileHybridSeenStore("default", { lockTimeoutMs: 50 });
		expect(store.record(C, 1_000)).toBe(true);
		otherWriterTakesOver({ version: 1, peers: { [C]: 1_000, [B]: 3_000 } }, { stillHolding: true });

		expect(() => store.record(A, 2_000)).toThrow(/another agx process/);

		expect(onDisk().peers).toEqual({ [C]: 1_000, [B]: 3_000 });
		expect(readFileSync(lockPath(), "utf8")).toBe(OTHER_TOKEN);
		expect(leftovers()).toEqual([`${dataPath().split("/").at(-1)}.lock`]);
	});

	it("tries once more at most, then reports the sighting as not saved", () => {
		const store = fileHybridSeenStore("default");
		expect(store.record(C, 1_000)).toBe(true);
		hooks.fsyncs = 0;
		otherWriterTakesOver({ version: 1, peers: { [C]: 1_000, [B]: 3_000 } }, { times: 5 });

		expect(() => store.record(A, 2_000)).toThrow(/another agx process/);

		expect(hooks.fsyncs).toBe(2);
		expect(onDisk().peers).toEqual({ [C]: 1_000, [B]: 3_000 });
		expect(existsSync(lockPath())).toBe(false);
		expect(leftovers()).toEqual([]);
	});
});
