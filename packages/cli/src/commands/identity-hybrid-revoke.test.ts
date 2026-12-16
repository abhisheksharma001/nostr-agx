import { chmodSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIdentity } from "../lib/identity.js";
import { mlKemKeyPath } from "../lib/paths.js";
import {
	daysAgo,
	keyFileBytes,
	leaks,
	makeKey,
	profileFiles,
	readKeyFile,
	type TestKey,
	writeKeyFile,
} from "../test/hybrid-key-fixtures.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, step 3: `agx identity hybrid-key revoke <fingerprint>`
// destroys ONE retired key now. It is the API-key kind of control: the file is
// rewritten without that key (the same atomic write as every other change) and
// the key is gone, not kept for its 31 days. It never touches the current key;
// that is `revoke --current`.

let box: ReturnType<typeof sandbox>;
let current: TestKey;
let newer: TestKey;
let older: TestKey;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	current = makeKey();
	newer = makeKey();
	older = makeKey();
	writeKeyFile(current, daysAgo(1), [
		{ key: newer, retiredAt: daysAgo(2) },
		{ key: older, retiredAt: daysAgo(10) },
	]);
});

afterEach(() => {
	box.restore();
});

interface RevokeDoc {
	revoked: string;
	current: string;
	retired: (string | null)[];
}

describe("agx identity hybrid-key revoke <fingerprint>", () => {
	it("removes that retired key from the file and keeps every other key as it was", async () => {
		const before = readKeyFile();
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint);
		expect(run.code).toBe(0);
		const after = readKeyFile();
		expect(after.secretKey).toBe(current.secretKey);
		expect(after.createdAt).toBe(before.createdAt);
		expect(after.retired).toEqual([before.retired?.[1]]);
		// The key is destroyed, not moved: its secret appears nowhere in the file.
		expect(keyFileBytes()).not.toContain(newer.secretKey);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("is the retired key that stops opening messages: the loader no longer returns it", async () => {
		await agx("identity", "hybrid-key", "revoke", older.fingerprint);
		const loaded = loadIdentity("default");
		expect(loaded.mlKemRetiredSecretKeys?.map((k) => Buffer.from(k).toString("base64"))).toEqual([newer.secretKey]);
		expect(Buffer.from(loaded.mlKemSecretKey as Uint8Array).toString("base64")).toBe(current.secretKey);
	});

	it("leaves a file with no retired keys when the last one is revoked", async () => {
		await agx("identity", "hybrid-key", "revoke", newer.fingerprint);
		await agx("identity", "hybrid-key", "revoke", older.fingerprint);
		expect(readKeyFile().retired ?? []).toEqual([]);
		expect(loadIdentity("default").mlKemRetiredSecretKeys ?? []).toEqual([]);
		const listed = await agx("identity", "hybrid-key", "list", "--json");
		expect((jsonDocuments(listed.stdout).at(-1) as { retired: unknown[] }).retired).toEqual([]);
	});

	it("warns that messages still sealed to the key can no longer be opened", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint);
		expect(run.stdout).toContain(newer.fingerprint);
		expect(run.stdout).toMatch(/still sealed to that key can no longer be opened/);
		// A running serve or gateway still holds the key it loaded at start.
		expect(run.stdout).toMatch(/restart/i);
	});

	it("also destroys a retired key that is past its 31 days", async () => {
		const stale = makeKey();
		writeKeyFile(current, daysAgo(1), [{ key: stale, retiredAt: daysAgo(40) }]);
		const run = await agx("identity", "hybrid-key", "revoke", stale.fingerprint);
		expect(run.code).toBe(0);
		expect(keyFileBytes()).not.toContain(stale.secretKey);
	});

	it("takes the fingerprint in capitals or with spaces around it", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", ` ${newer.fingerprint.toUpperCase()} `);
		expect(run.code).toBe(0);
		expect(keyFileBytes()).not.toContain(newer.secretKey);
	});

	it("--json names what was revoked and what is left", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint, "--json");
		expect(run.code).toBe(0);
		expect(jsonDocuments(run.stdout).at(-1)).toEqual({
			revoked: newer.fingerprint,
			current: current.fingerprint,
			retired: [older.fingerprint],
		} satisfies RevokeDoc);
	});

	it("never prints a secret key, or the public key", async () => {
		const runs = [
			await agx("identity", "hybrid-key", "revoke", newer.fingerprint),
			await agx("identity", "hybrid-key", "revoke", older.fingerprint, "--json"),
		];
		expect(runs.map((r) => r.code)).toEqual([0, 0]);
		const shown = runs.map((r) => r.stdout + r.stderr).join("\n");
		for (const key of [current, newer, older]) {
			expect(leaks(shown, key.secretKey)).toBe(false);
			expect(shown).not.toContain(key.publicKeySha256);
		}
	});

	it("reads the profile named with --profile, before or after the subcommand", async () => {
		expect((await agx("identity", "new", "--profile", "work")).code).toBe(0);
		const workCurrent = makeKey();
		const workOld = makeKey();
		writeKeyFile(workCurrent, daysAgo(1), [{ key: workOld, retiredAt: daysAgo(3) }], "work");
		const defaultBefore = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", workOld.fingerprint, "--profile", "work");
		expect(run.code).toBe(0);
		expect(keyFileBytes("work")).not.toContain(workOld.secretKey);
		expect(keyFileBytes()).toBe(defaultBefore);
		const workNew = makeKey();
		writeKeyFile(workCurrent, daysAgo(1), [{ key: workNew, retiredAt: daysAgo(3) }], "work");
		expect((await agx("-p", "work", "identity", "hybrid-key", "revoke", workNew.fingerprint)).code).toBe(0);
		expect(keyFileBytes("work")).not.toContain(workNew.secretKey);
	});

	it("rewrites a key file other users could read as private again", async () => {
		chmodSync(mlKemKeyPath("default"), 0o644);
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint);
		expect(run.code).toBe(0);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
	});
});

describe("agx identity hybrid-key revoke <fingerprint>: what it refuses", () => {
	it("refuses the current key, and points to revoke --current", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", current.fingerprint);
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/current key/);
		expect(run.stderr).toMatch(/agx identity hybrid-key revoke --current --yes/);
		expect(keyFileBytes()).toBe(before);
	});

	it("says so when no key has that fingerprint, and changes nothing", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", "0123456789abcdef");
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/No key with fingerprint 0123456789abcdef/);
		expect(run.stderr).toMatch(/agx identity hybrid-key list/);
		expect(keyFileBytes()).toBe(before);
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("does not take a prefix of a fingerprint", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint.slice(0, 8));
		expect(run.code).toBe(2);
		expect(keyFileBytes()).toBe(before);
	});

	it("rejects something that is not a fingerprint without repeating it", async () => {
		const before = keyFileBytes();
		// Someone pastes a secret key where the fingerprint goes.
		const run = await agx("identity", "hybrid-key", "revoke", newer.secretKey);
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/16 hex characters/);
		expect(leaks(run.stdout + run.stderr, newer.secretKey)).toBe(false);
		expect(keyFileBytes()).toBe(before);
	});

	it("needs a fingerprint (or --current)", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke");
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/revoke <fingerprint>/);
		expect(keyFileBytes()).toBe(before);
	});

	it("says hybrid is off when the profile has no key, and makes none", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint, "--profile", "empty");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/no ML-KEM key/i);
		expect(run.stderr).toMatch(/agx identity hybrid-key/);
		expect(statSync(mlKemKeyPath("empty"), { throwIfNoEntry: false })).toBeUndefined();
	});

	it("will not guess at a file that is not a key file", async () => {
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1 }), { mode: 0o600 });
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", newer.fingerprint);
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/not a valid agx ML-KEM key file/);
		expect(keyFileBytes()).toBe(before);
	});
});

describe("agx identity hybrid-key revoke: the list points to it", () => {
	it("list tells how to destroy a retired key", async () => {
		const run = await agx("identity", "hybrid-key", "list");
		expect(run.stdout).toMatch(/agx identity hybrid-key revoke <fingerprint>/);
	});

	it("help names the subcommand", async () => {
		const run = await agx("identity", "hybrid-key", "--help");
		expect(run.stdout).toMatch(/\brevoke\b/);
	});
});
