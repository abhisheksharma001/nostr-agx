import { createHash } from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { generateMlKemKeyPair } from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mlKemKeyPath, writePrivateJson } from "../lib/paths.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, step 2: `agx identity hybrid-key list` shows the
// current key and every retired key by a short fingerprint, with the times
// that matter, and never anything secret.
//
// The fingerprint is the first 8 bytes (16 hex characters) of SHA-256 of the
// key's PUBLIC encapsulation key. The tests make the keys with the library
// themselves, so the expected fingerprints come from the public key the library
// returned, not from the code under test.

const DAY_MS = 24 * 60 * 60 * 1000;

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
});

afterEach(() => {
	box.restore();
});

interface TestKey {
	secretKey: string;
	fingerprint: string;
	publicKeySha256: string;
}

function makeKey(): TestKey {
	const { publicKey, secretKey } = generateMlKemKeyPair();
	const publicKeySha256 = createHash("sha256").update(publicKey).digest("hex");
	return {
		secretKey: Buffer.from(secretKey).toString("base64"),
		fingerprint: publicKeySha256.slice(0, 16),
		publicKeySha256,
	};
}

function daysAgo(days: number): string {
	return new Date(Date.now() - days * DAY_MS).toISOString();
}

function writeKeyFile(
	current: TestKey,
	createdAt: string,
	retired: { key: TestKey; retiredAt: string }[] = [],
	profile = "default",
): void {
	writePrivateJson(mlKemKeyPath(profile), {
		version: 1,
		scheme: "nip44+mlkem768",
		secretKey: current.secretKey,
		createdAt,
		...(retired.length > 0
			? { retired: retired.map((r) => ({ secretKey: r.key.secretKey, retiredAt: r.retiredAt })) }
			: {}),
	});
}

/** Whether any 24-character stretch of `secret` appears in `shown`. */
function leaks(shown: string, secret: string): boolean {
	for (let i = 0; i + 24 <= secret.length; i += 8) {
		if (shown.includes(secret.slice(i, i + 24))) {
			return true;
		}
	}
	return false;
}

interface ListDoc {
	enabled: boolean;
	scheme?: string;
	file?: string;
	current?: { fingerprint: string; createdAt: string };
	retired?: { fingerprint: string | null; retiredAt: string; expiresAt: string; expired: boolean }[];
}

async function listJson(...extra: string[]): Promise<{ code: number; doc: ListDoc; stdout: string; stderr: string }> {
	const run = await agx("identity", "hybrid-key", "list", "--json", ...extra);
	return { code: run.code, doc: jsonDocuments(run.stdout).at(-1) as ListDoc, stdout: run.stdout, stderr: run.stderr };
}

describe("agx identity hybrid-key list", () => {
	it("says hybrid is off, and how to turn it on, when the profile has no key", async () => {
		const run = await agx("identity", "hybrid-key", "list");
		expect(run.code).toBe(0);
		expect(run.stdout).toMatch(/hybrid is off/i);
		expect(run.stdout).toMatch(/agx identity hybrid-key/);
		const asJson = await listJson();
		expect(asJson.code).toBe(0);
		expect(asJson.doc).toEqual({ enabled: false });
	});

	it("does not make a key when there is none", async () => {
		await agx("identity", "hybrid-key", "list");
		const asJson = await listJson();
		expect(asJson.doc.enabled).toBe(false);
		expect(statSync(mlKemKeyPath("default"), { throwIfNoEntry: false })).toBeUndefined();
	});

	it("shows the current key by the first 8 bytes of SHA-256 of its public key", async () => {
		const current = makeKey();
		const createdAt = "2026-12-01T10:00:00.000Z";
		writeKeyFile(current, createdAt);
		const { code, doc } = await listJson();
		expect(code).toBe(0);
		expect(doc.enabled).toBe(true);
		expect(doc.scheme).toBe("nip44+mlkem768");
		expect(doc.file).toBe(mlKemKeyPath("default"));
		expect(doc.current).toEqual({ fingerprint: current.fingerprint, createdAt });
		expect(current.fingerprint).toMatch(/^[0-9a-f]{16}$/);
		expect(doc.retired).toEqual([]);
		const human = await agx("identity", "hybrid-key", "list");
		expect(human.stdout).toContain(current.fingerprint);
		expect(human.stdout).toContain(createdAt);
	});

	it("uses the same hash that hybrid-key prints, cut to 16 characters", async () => {
		const made = jsonDocuments((await agx("identity", "hybrid-key", "--json")).stdout).at(-1) as {
			publicKeySha256: string;
		};
		const { doc } = await listJson();
		expect(doc.current?.fingerprint).toBe(made.publicKeySha256.slice(0, 16));
	});

	it("lists each retired key with when it was retired and when it expires (31 days later)", async () => {
		const current = makeKey();
		const newer = makeKey();
		const older = makeKey();
		const newerAt = daysAgo(2);
		const olderAt = daysAgo(10);
		writeKeyFile(current, daysAgo(1), [
			{ key: newer, retiredAt: newerAt },
			{ key: older, retiredAt: olderAt },
		]);
		const { doc } = await listJson();
		expect(doc.retired).toEqual([
			{
				fingerprint: newer.fingerprint,
				retiredAt: newerAt,
				expiresAt: new Date(Date.parse(newerAt) + 31 * DAY_MS).toISOString(),
				expired: false,
			},
			{
				fingerprint: older.fingerprint,
				retiredAt: olderAt,
				expiresAt: new Date(Date.parse(olderAt) + 31 * DAY_MS).toISOString(),
				expired: false,
			},
		]);
		const human = await agx("identity", "hybrid-key", "list");
		for (const key of [current, newer, older]) {
			expect(human.stdout).toContain(key.fingerprint);
		}
		expect(human.stdout).toContain(newerAt);
		expect(human.stdout).toContain(doc.retired?.[0]?.expiresAt);
	});

	it("adds exactly 31 days to the time a key was retired", async () => {
		const retiredAt = "2026-12-01T10:00:00.000Z";
		writeKeyFile(makeKey(), daysAgo(1), [{ key: makeKey(), retiredAt }]);
		const { doc } = await listJson();
		expect(doc.retired?.[0]?.expiresAt).toBe("2027-01-01T10:00:00.000Z");
	});

	it("marks a retired key that is past its 31 days as expired, and still lists it", async () => {
		const stale = makeKey();
		const staleAt = daysAgo(40);
		writeKeyFile(makeKey(), daysAgo(1), [{ key: stale, retiredAt: staleAt }]);
		const { doc } = await listJson();
		expect(doc.retired).toHaveLength(1);
		expect(doc.retired?.[0]).toMatchObject({ fingerprint: stale.fingerprint, retiredAt: staleAt, expired: true });
		const human = await agx("identity", "hybrid-key", "list");
		expect(human.stdout).toContain(stale.fingerprint);
		expect(human.stdout).toMatch(/expired/);
	});

	it("never prints a secret key, or the public key", async () => {
		const current = makeKey();
		const retired = makeKey();
		writeKeyFile(current, daysAgo(1), [{ key: retired, retiredAt: daysAgo(3) }]);
		const runs = [
			await agx("identity", "hybrid-key", "list"),
			await agx("identity", "hybrid-key", "list", "--json"),
		];
		expect(runs.map((run) => run.code)).toEqual([0, 0]);
		const shown = runs.map((run) => run.stdout + run.stderr).join("\n");
		for (const key of [current, retired]) {
			expect(leaks(shown, key.secretKey)).toBe(false);
			// Not even the whole hash: only the short fingerprint is shown.
			expect(shown).not.toContain(key.publicKeySha256);
		}
	});

	it("leaves the key file exactly as it was", async () => {
		writeKeyFile(makeKey(), daysAgo(1), [{ key: makeKey(), retiredAt: daysAgo(3) }]);
		const before = readFileSync(mlKemKeyPath("default"), "utf8");
		expect((await agx("identity", "hybrid-key", "list")).code).toBe(0);
		expect((await agx("identity", "hybrid-key", "list", "--json")).code).toBe(0);
		expect(readFileSync(mlKemKeyPath("default"), "utf8")).toBe(before);
	});

	it("reads the profile named with --profile, before or after the subcommand", async () => {
		expect((await agx("identity", "new", "--profile", "work")).code).toBe(0);
		const work = makeKey();
		writeKeyFile(work, daysAgo(1), [], "work");
		const after = await agx("identity", "hybrid-key", "list", "--profile", "work", "--json");
		expect((jsonDocuments(after.stdout).at(-1) as ListDoc).current?.fingerprint).toBe(work.fingerprint);
		const before = await agx("--profile", "work", "identity", "hybrid-key", "list", "--json");
		expect((jsonDocuments(before.stdout).at(-1) as ListDoc).current?.fingerprint).toBe(work.fingerprint);
		// The default profile has no key.
		expect((await listJson()).doc).toEqual({ enabled: false });
	});

	it("refuses a key file other users can read, telling how to fix it", async () => {
		writeKeyFile(makeKey(), daysAgo(1));
		chmodSync(mlKemKeyPath("default"), 0o644);
		const run = await agx("identity", "hybrid-key", "list");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/readable by other users/);
		expect(run.stderr).toMatch(/chmod 600/);
	});

	it("reports a file that is not a key file, without quoting it", async () => {
		const secret = makeKey();
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1, secretKey: secret.secretKey }), {
			mode: 0o600,
		});
		const run = await agx("identity", "hybrid-key", "list");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/not a valid agx ML-KEM key file/);
		expect(leaks(run.stdout + run.stderr, secret.secretKey)).toBe(false);
	});
});

// `hybrid-key` is a command with its own action AND subcommands, which
// commander makes easy to get wrong: a word that is not a subcommand must not
// quietly become "make a key", and `--force` must keep meaning what it meant.
describe("agx identity hybrid-key: every form still parses", () => {
	it("hybrid-key, hybrid-key --force and --json work as before", async () => {
		const made = await agx("identity", "hybrid-key");
		expect(made.code).toBe(0);
		expect(made.stdout).toMatch(/hybrid key created/);
		const first = readFileSync(mlKemKeyPath("default"), "utf8");
		expect((await agx("identity", "hybrid-key")).code).toBe(3);
		expect(readFileSync(mlKemKeyPath("default"), "utf8")).toBe(first);
		const forced = await agx("identity", "hybrid-key", "--force", "--json");
		expect(forced.code).toBe(0);
		expect(readFileSync(mlKemKeyPath("default"), "utf8")).not.toBe(first);
		expect((jsonDocuments(forced.stdout).at(-1) as { scheme: string }).scheme).toBe("nip44+mlkem768");
	});

	it("a word that is not a subcommand is an error and makes no key", async () => {
		for (const word of ["lisst", "show", "rotat"]) {
			const run = await agx("identity", "hybrid-key", word);
			expect(run.code).not.toBe(0);
			expect(statSync(mlKemKeyPath("default"), { throwIfNoEntry: false })).toBeUndefined();
		}
	});

	it("--force belongs to hybrid-key alone: with a subcommand it is an error that changes nothing", async () => {
		writeKeyFile(makeKey(), daysAgo(1));
		const before = readFileSync(mlKemKeyPath("default"), "utf8");
		for (const args of [
			["hybrid-key", "list", "--force"],
			["hybrid-key", "--force", "list"],
		]) {
			const run = await agx("identity", ...args);
			expect(run.code).toBe(2);
			expect(run.stderr).toMatch(/--force goes with `agx identity hybrid-key` on its own/);
			expect(readFileSync(mlKemKeyPath("default"), "utf8")).toBe(before);
		}
	});

	it("lists subcommands in its help", async () => {
		const run = await agx("identity", "hybrid-key", "--help");
		expect(run.stdout).toMatch(/\blist\b/);
	});
});
