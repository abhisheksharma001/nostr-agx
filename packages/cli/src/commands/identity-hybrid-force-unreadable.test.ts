import { chmodSync, writeFileSync } from "node:fs";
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
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, Opus re-check leftover A: `agx identity hybrid-key
// --force` on a key file it cannot read (chmod 000, not JSON, a newer format,
// one bad retired key) replaces it, exit 0, as it always did: that is the
// documented way to repair a broken key on purpose. But it did so without a
// word, and the keys that were in the file are gone. It now says so in one
// warning line, in the words `revoke --current --yes` uses. What it prints for
// a file it can read, or for no file, does not change.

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
	try {
		chmodSync(mlKemKeyPath("default"), 0o600);
	} catch {
		// no file in this test
	}
	box.restore();
});

const BREAKS: [string, () => void][] = [
	["not JSON", () => writeFileSync(mlKemKeyPath("default"), "this is not json", { mode: 0o600 })],
	[
		"not the expected shape",
		() => writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1 }), { mode: 0o600 }),
	],
	[
		"a newer file format",
		() => {
			const file = readKeyFile();
			writeFileSync(mlKemKeyPath("default"), JSON.stringify({ ...file, version: 2 }), { mode: 0o600 });
		},
	],
	[
		"one retired key that fails the FIPS 203 check",
		() => {
			const file = readKeyFile();
			const bytes = Buffer.from(file.retired?.[0]?.secretKey ?? "", "base64");
			bytes[2340] ^= 1;
			writeFileSync(
				mlKemKeyPath("default"),
				JSON.stringify({ ...file, retired: [{ ...file.retired?.[0], secretKey: bytes.toString("base64") }] }),
				{ mode: 0o600 },
			);
		},
	],
];

/** The lines of a run's text output that carry the warning. */
function warningLines(text: string): string[] {
	return text.split("\n").filter((line) => /could not be read/.test(line));
}

describe("agx identity hybrid-key --force on a key file it cannot read", () => {
	describe.each(BREAKS)("%s", (_name, breakIt) => {
		beforeEach(() => {
			breakIt();
		});

		it("still replaces it and exits 0, and says once that no old keys were kept", async () => {
			const run = await agx("identity", "hybrid-key", "--force");
			expect(run.code).toBe(0);
			expect(loadIdentity("default").mlKemSecretKey?.length).toBe(2400);
			expect(readKeyFile().retired).toBeUndefined();
			const lines = warningLines(run.stdout + run.stderr);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatch(/old key file could not be read/);
			expect(lines[0]).toMatch(/no old keys were kept/);
			expect(lines[0]).toMatch(/can no longer be opened/);
			expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
		});

		it("shows nothing of the old file or keys", async () => {
			const run = await agx("identity", "hybrid-key", "--force");
			expect(leaks(run.stdout + run.stderr, current.secretKey)).toBe(false);
			expect(leaks(run.stdout + run.stderr, retired.secretKey)).toBe(false);
		});

		it("--json: the same fields as ever, nothing else on stdout", async () => {
			const run = await agx("identity", "hybrid-key", "--force", "--json");
			expect(run.code).toBe(0);
			expect(run.stdout.trim().startsWith("{")).toBe(true);
			const doc = jsonDocuments(run.stdout).at(-1) as Record<string, unknown>;
			expect(Object.keys(doc).sort()).toEqual(["file", "publicKeySha256", "scheme"]);
		});
	});

	// root can read a file whatever its mode, so there is nothing it cannot read.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"chmod 000 (EACCES): replaces it and says so",
		async () => {
			chmodSync(mlKemKeyPath("default"), 0o000);
			const run = await agx("identity", "hybrid-key", "--force");
			expect(run.code).toBe(0);
			expect(warningLines(run.stdout + run.stderr)).toHaveLength(1);
			expect(readKeyFile().secretKey).not.toBe(current.secretKey);
			expect(readKeyFile().retired).toBeUndefined();
		},
	);
});

describe("what --force prints for a file it can read, or for none, has no such line", () => {
	it("a readable key file: the old key is kept, and no warning", async () => {
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(warningLines(run.stdout + run.stderr)).toEqual([]);
		expect(readKeyFile().retired?.[0]?.secretKey).toBe(current.secretKey);
	});

	it("no key file: --force makes one, and no warning", async () => {
		const { rmSync } = await import("node:fs");
		rmSync(mlKemKeyPath("default"));
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(warningLines(run.stdout + run.stderr)).toEqual([]);
	});

	it("a key file that is too open but readable: replaced with the old key kept, no warning", async () => {
		chmodSync(mlKemKeyPath("default"), 0o644);
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(warningLines(run.stdout + run.stderr)).toEqual([]);
		expect(readKeyFile().retired?.[0]?.secretKey).toBe(current.secretKey);
	});
});
