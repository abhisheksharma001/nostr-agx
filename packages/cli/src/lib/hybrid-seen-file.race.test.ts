import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Races between agx processes on the lock file, played out in one process by
// running "the other process" inside a file-system call (final polish, m-g).
const hooks = vi.hoisted(() => ({
	onReadFile: undefined as ((path: string) => void) | undefined,
	onStat: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		readFileSync: ((path: string, ...rest: unknown[]) => {
			const hook = hooks.onReadFile;
			if (hook) {
				hook(String(path));
			}
			return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
		}) as typeof fs.readFileSync,
		statSync: ((path: string, ...rest: unknown[]) => {
			const result = (fs.statSync as (...a: unknown[]) => unknown)(path, ...rest);
			const hook = hooks.onStat;
			if (hook) {
				hook(String(path));
			}
			return result;
		}) as typeof fs.statSync,
	};
});

const { __lockForTests } = await import("./hybrid-seen-file.js");

let dir: string;
let lockPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "agx-lock-race-"));
	lockPath = join(dir, "hybrid-seen.json.lock");
});

afterEach(() => {
	hooks.onReadFile = undefined;
	hooks.onStat = undefined;
	rmSync(dir, { recursive: true, force: true });
});

describe("hybrid-seen lock races (final polish, review m-g)", () => {
	it("never replaces a lock made while a moved lock is being put back", () => {
		writeFileSync(lockPath, "a".repeat(32), { mode: 0o600 });
		hooks.onReadFile = (path) => {
			if (path.startsWith(`${lockPath}.`)) {
				hooks.onReadFile = undefined;
				// A third process makes a new lock while ours is moved aside.
				writeFileSync(lockPath, "b".repeat(32), { mode: 0o600 });
			}
		};
		expect(__lockForTests.takeOverStale(lockPath, "0".repeat(32))).toBe(false);
		expect(readFileSync(lockPath, "utf8")).toBe("b".repeat(32));
	});

	it("does not take over a stale lock that another waiter replaced after it was checked", () => {
		writeFileSync(lockPath, "0".repeat(32), { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath, old, old);
		hooks.onStat = (path) => {
			if (path === lockPath) {
				hooks.onStat = undefined;
				// Another waiter took the stale lock over first and holds a fresh one.
				writeFileSync(lockPath, "c".repeat(32), { mode: 0o600 });
			}
		};
		const fn = vi.fn(() => 1);
		expect(() => __lockForTests.withLock(lockPath, 50, fn)).toThrow(/locked by another agx process/);
		expect(fn).not.toHaveBeenCalled();
		expect(readFileSync(lockPath, "utf8")).toBe("c".repeat(32));
	});
});
