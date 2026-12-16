import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MLKEM_RETIRED_MAX } from "../lib/identity.js";
import {
	daysAgo,
	leaks,
	makeKey,
	readKeyFile,
	type TestKey,
	writeKeyFile,
} from "../test/hybrid-key-fixtures.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, senior review finding 5: a new key file keeps at most 3
// retired keys, so `rotate` (and `hybrid-key --force`) with 3 already kept drops
// the oldest one, and used to say nothing. A key that was dropped can no longer
// open messages sealed to it, so it is said once, by fingerprint, in the text
// output. The JSON output already lists the keys that are kept and stays as it
// was.

let box: ReturnType<typeof sandbox>;
let current: TestKey;
let newest: TestKey;
let middle: TestKey;
let oldest: TestKey;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	current = makeKey();
	newest = makeKey();
	middle = makeKey();
	oldest = makeKey();
});

afterEach(() => {
	box.restore();
});

function threeKept(oldestRetiredDaysAgo = 20): void {
	expect(MLKEM_RETIRED_MAX).toBe(3);
	writeKeyFile(current, daysAgo(5), [
		{ key: newest, retiredAt: daysAgo(3) },
		{ key: middle, retiredAt: daysAgo(10) },
		{ key: oldest, retiredAt: daysAgo(oldestRetiredDaysAgo) },
	]);
}

function times(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

describe.each([
	["rotate", ["identity", "hybrid-key", "rotate"]],
	["hybrid-key --force", ["identity", "hybrid-key", "--force"]],
])("agx %s with 3 old keys already kept", (_name, args) => {
	it("says the oldest one was dropped, by fingerprint, and that nothing sealed to it can be opened", async () => {
		threeKept();
		const run = await agx(...args);
		expect(run.code).toBe(0);
		const out = run.stdout + run.stderr;
		// Once, on one line that says what it means.
		expect(times(out, oldest.fingerprint)).toBe(1);
		const line = out.split("\n").find((l) => l.includes(oldest.fingerprint)) ?? "";
		expect(line).toMatch(/dropped/);
		expect(line).toMatch(/only 3 old keys are kept/);
		expect(line).toMatch(/can no longer be opened/);
		// The keys that are kept are not reported as dropped.
		expect(out).not.toContain(newest.fingerprint);
		expect(out).not.toContain(middle.fingerprint);
		// And it really is gone from the file, with the other two kept.
		const file = readKeyFile();
		expect(file.retired?.map((r) => r.secretKey)).toEqual([
			current.secretKey,
			newest.secretKey,
			middle.secretKey,
		]);
		expect(leaks(out, oldest.secretKey)).toBe(false);
	});

	it("names only the fingerprint: never the key", async () => {
		threeKept();
		const run = await agx(...args);
		for (const key of [current, newest, middle, oldest]) {
			expect(leaks(run.stdout + run.stderr, key.secretKey)).toBe(false);
		}
	});

	it("says nothing about it when fewer than 3 are kept", async () => {
		writeKeyFile(current, daysAgo(5), [
			{ key: newest, retiredAt: daysAgo(3) },
			{ key: middle, retiredAt: daysAgo(10) },
		]);
		const run = await agx(...args);
		expect(run.code).toBe(0);
		expect(run.stdout + run.stderr).not.toMatch(/dropped/);
		expect(readKeyFile().retired).toHaveLength(3);
	});

	it("says nothing about it when the oldest one is past its 31 days (it opened nothing already)", async () => {
		threeKept(40);
		const run = await agx(...args);
		expect(run.code).toBe(0);
		expect(run.stdout + run.stderr).not.toMatch(/dropped/);
		expect(run.stdout + run.stderr).not.toContain(oldest.fingerprint);
	});

	it("says nothing about it when there was only the current key", async () => {
		writeKeyFile(current, daysAgo(5));
		const run = await agx(...args);
		expect(run.code).toBe(0);
		expect(run.stdout + run.stderr).not.toMatch(/dropped/);
	});
});

describe("the JSON output stays as it was", () => {
	it("rotate --json has the same fields and no extra line", async () => {
		threeKept();
		const run = await agx("identity", "hybrid-key", "rotate", "--json");
		expect(run.code).toBe(0);
		expect(run.stdout.trim().startsWith("{")).toBe(true);
		const doc = jsonDocuments(run.stdout).at(-1) as Record<string, unknown>;
		expect(Object.keys(doc).sort()).toEqual(["current", "file", "publicKeySha256", "retired", "scheme"]);
		expect((doc.retired as string[]).length).toBe(3);
		expect(doc.retired).not.toContain(oldest.fingerprint);
	});
});

describe("revoke --current does not drop a kept key, so it says nothing of the kind", () => {
	it("with 3 kept", async () => {
		threeKept();
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		expect(run.code).toBe(0);
		expect(run.stdout + run.stderr).not.toMatch(/dropped/);
		expect(readKeyFile().retired).toHaveLength(3);
	});
});
