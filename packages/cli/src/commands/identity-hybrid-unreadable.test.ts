import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIdentity } from "../lib/identity.js";
import { mlKemKeyPath } from "../lib/paths.js";
import {
	daysAgo,
	leaks,
	makeKey,
	profileFiles,
	readKeyFile,
	type TestKey,
	writeKeyFile,
} from "../test/hybrid-key-fixtures.js";
import { agx, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, senior review finding 1 (major): `rotate` used to
// replace a key file it could not read and exit 0, so a file that was only
// unreadable for a moment (`chmod 000`, a disk error, a newer agx's format, one
// bad retired entry) lost its keys. Now `rotate` and `revoke <fingerprint>`
// refuse such a file (exit 3) and say how to replace it on purpose:
// `revoke --current --yes`. `revoke --current --yes` and `hybrid-key --force`
// still replace it, because that is what they are for.

let box: ReturnType<typeof sandbox>;
let current: TestKey;
let retired: TestKey;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	current = makeKey();
	retired = makeKey();
	writeKeyFile(current, daysAgo(5), [{ key: retired, retiredAt: daysAgo(4) }]);
});

afterEach(() => {
	chmodSync(mlKemKeyPath("default"), 0o600);
	box.restore();
});

/** Ways the file can fail to read, each as a way to break the good file just written. */
const BREAKS: [string, () => void, { readableByUs: boolean }][] = [
	[
		"not JSON",
		() => writeFileSync(mlKemKeyPath("default"), "this is not json", { mode: 0o600 }),
		{ readableByUs: true },
	],
	[
		"not the expected shape",
		() => writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1 }), { mode: 0o600 }),
		{ readableByUs: true },
	],
	[
		"a newer file format",
		() => {
			const file = readKeyFile();
			writeFileSync(mlKemKeyPath("default"), JSON.stringify({ ...file, version: 2, extra: "later" }), {
				mode: 0o600,
			});
		},
		{ readableByUs: true },
	],
	[
		"one retired key that fails the FIPS 203 check",
		() => {
			const file = readKeyFile();
			const bytes = Buffer.from(file.retired?.[0]?.secretKey ?? "", "base64");
			bytes[2340] ^= 1;
			const retiredEntries = [{ ...file.retired?.[0], secretKey: bytes.toString("base64") }];
			writeFileSync(mlKemKeyPath("default"), JSON.stringify({ ...file, retired: retiredEntries }), {
				mode: 0o600,
			});
		},
		{ readableByUs: true },
	],
];

function bytesNow(): string {
	chmodSync(mlKemKeyPath("default"), 0o600);
	return readFileSync(mlKemKeyPath("default"), "utf8");
}

describe("a key file that cannot be read is not replaced by rotate or revoke <fingerprint>", () => {
	describe.each(BREAKS)("%s", (_name, breakIt) => {
		beforeEach(() => {
			breakIt();
		});

		it("rotate refuses (exit 3), changes nothing and says how to replace it on purpose", async () => {
			const before = bytesNow();
			const run = await agx("identity", "hybrid-key", "rotate");
			expect(run.code).toBe(3);
			expect(run.stderr).toMatch(/not changed/);
			expect(run.stderr).toMatch(/agx identity hybrid-key revoke --current --yes/);
			expect(bytesNow()).toBe(before);
			expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
			// Never the file's own words.
			expect(leaks(run.stdout + run.stderr, current.secretKey)).toBe(false);
			expect(leaks(run.stdout + run.stderr, retired.secretKey)).toBe(false);
		});

		it("revoke <fingerprint> refuses the same way", async () => {
			const before = bytesNow();
			const run = await agx("identity", "hybrid-key", "revoke", retired.fingerprint);
			expect(run.code).toBe(3);
			expect(run.stderr).toMatch(/not a valid agx ML-KEM key file/);
			expect(run.stderr).toMatch(/agx identity hybrid-key revoke --current --yes/);
			expect(bytesNow()).toBe(before);
		});

		it("revoke --current --yes replaces it on purpose, and hybrid stays on", async () => {
			const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
			expect(run.code).toBe(0);
			expect(loadIdentity("default").mlKemSecretKey?.length).toBe(2400);
		});

		it("hybrid-key --force still replaces it, as it always did", async () => {
			const run = await agx("identity", "hybrid-key", "--force");
			expect(run.code).toBe(0);
			expect(loadIdentity("default").mlKemSecretKey?.length).toBe(2400);
		});
	});

	// root can read a file whatever its mode, so there is nothing to refuse.
	describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("chmod 000 (EACCES)", () => {
		beforeEach(() => {
			chmodSync(mlKemKeyPath("default"), 0o000);
		});

		it("rotate refuses and the old key is still there afterwards", async () => {
			const run = await agx("identity", "hybrid-key", "rotate");
			expect(run.code).toBe(3);
			expect(run.stderr).toMatch(/agx identity hybrid-key revoke --current --yes/);
			expect(bytesNow()).toContain(current.secretKey);
			expect(readKeyFile().retired?.map((r) => r.secretKey)).toEqual([retired.secretKey]);
		});

		it("revoke <fingerprint> refuses", async () => {
			const run = await agx("identity", "hybrid-key", "revoke", retired.fingerprint);
			expect(run.code).toBe(3);
			expect(bytesNow()).toContain(retired.secretKey);
		});
	});

	it("an expired retired key that is broken does not stop rotate: it is not used, and is dropped", async () => {
		const stale = makeKey();
		writeKeyFile(current, daysAgo(60), [{ key: stale, retiredAt: daysAgo(40) }]);
		const file = readKeyFile();
		const bytes = Buffer.from(file.retired?.[0]?.secretKey ?? "", "base64");
		bytes[2340] ^= 1;
		writeFileSync(
			mlKemKeyPath("default"),
			JSON.stringify({ ...file, retired: [{ ...file.retired?.[0], secretKey: bytes.toString("base64") }] }),
			{ mode: 0o600 },
		);
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.code).toBe(0);
		expect(readKeyFile().retired?.map((r) => r.secretKey)).toEqual([current.secretKey]);
	});
});
