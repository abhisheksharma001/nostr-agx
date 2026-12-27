import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// B-145 (S-PQT-4 gap 2, SPEC: the lock wait is at most 2 s): every pass of the
// lock wait must check its deadline. A lock path that exists but cannot be read
// (a directory, a file with no read permission), or a stale lock that cannot be
// moved aside, must end in the "locked" error once the deadline passes, not
// spin forever.
//
// The wait is synchronous, so a wait that never ends would hang this worker.
// A watchdog in `openSync` (whose errors withLock does not swallow) ends such a
// wait after WATCHDOG_MS with its own error, which fails the test instead.
const WATCHDOG_MS = 3_000;
const hooks = vi.hoisted(() => ({
	lockPath: "",
	start: 0,
	renameFails: false,
}));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		openSync: ((path: string, ...rest: unknown[]) => {
			if (hooks.lockPath && String(path) === hooks.lockPath && Date.now() - hooks.start > WATCHDOG_MS) {
				throw new Error("watchdog: the lock wait ran far past its deadline");
			}
			return (fs.openSync as (...a: unknown[]) => unknown)(path, ...rest);
		}) as typeof fs.openSync,
		renameSync: ((from: string, to: string) => {
			if (hooks.renameFails && String(from) === hooks.lockPath) {
				throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
			}
			return fs.renameSync(from, to);
		}) as typeof fs.renameSync,
	};
});

const { __lockForTests } = await import("./hybrid-seen-file.js");

let dir: string;
let lockPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "agx-lock-deadline-"));
	lockPath = join(dir, "hybrid-seen.json.lock");
	hooks.lockPath = lockPath;
	hooks.start = Date.now();
	hooks.renameFails = false;
});

afterEach(() => {
	hooks.lockPath = "";
	hooks.renameFails = false;
	try {
		chmodSync(lockPath, 0o600);
	} catch {
		// not there, or a directory already removable
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("the hybrid-seen lock wait ends at its deadline (B-145)", () => {
	it("gives up when the lock path is a directory, which cannot be read", () => {
		mkdirSync(lockPath);
		const fn = vi.fn(() => 1);
		expect(() => __lockForTests.withLock(lockPath, 50, fn)).toThrow(/locked by another agx process/);
		expect(fn).not.toHaveBeenCalled();
	});

	it.skipIf(process.getuid?.() === 0)("gives up when the lock file cannot be read (mode 000)", () => {
		writeFileSync(lockPath, "a".repeat(32), { mode: 0o600 });
		chmodSync(lockPath, 0o000);
		const fn = vi.fn(() => 1);
		expect(() => __lockForTests.withLock(lockPath, 50, fn)).toThrow(/locked by another agx process/);
		expect(fn).not.toHaveBeenCalled();
	});

	it("gives up when a stale lock cannot be moved aside", () => {
		writeFileSync(lockPath, "a".repeat(32), { mode: 0o600 });
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath, old, old);
		hooks.renameFails = true;
		const fn = vi.fn(() => 1);
		expect(() => __lockForTests.withLock(lockPath, 50, fn)).toThrow(/locked by another agx process/);
		expect(fn).not.toHaveBeenCalled();
	});
});
