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

// NOS-31 key lifecycle, step 4: `agx identity hybrid-key revoke --current --yes`
// makes a NEW current key and destroys the old one at once. The old key is NOT
// kept as a retired key (that is what `rotate` does). It does not turn hybrid
// off. Without --yes it refuses, because it cannot be undone.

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
	box.restore();
});

interface ListDoc {
	current: { fingerprint: string };
	retired: { fingerprint: string }[];
}

async function listed(): Promise<ListDoc> {
	return jsonDocuments((await agx("identity", "hybrid-key", "list", "--json")).stdout).at(-1) as ListDoc;
}

describe("agx identity hybrid-key revoke --current --yes", () => {
	it("makes a new current key and destroys the old one: its secret is nowhere in the file", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		expect(run.code).toBe(0);
		const file = readKeyFile();
		expect(file.secretKey).not.toBe(current.secretKey);
		expect(keyFileBytes()).not.toContain(current.secretKey);
		expect((await listed()).current.fingerprint).not.toBe(current.fingerprint);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("leaves the retired keys exactly as they were, and adds none", async () => {
		const before = readKeyFile();
		expect((await agx("identity", "hybrid-key", "revoke", "--current", "--yes")).code).toBe(0);
		expect(readKeyFile().retired).toEqual(before.retired);
		expect((await listed()).retired.map((r) => r.fingerprint)).toEqual([retired.fingerprint]);
	});

	it("keeps all three retired keys when there are three", async () => {
		const three = [makeKey(), makeKey(), makeKey()];
		writeKeyFile(
			current,
			daysAgo(5),
			three.map((key, i) => ({ key, retiredAt: daysAgo(i + 1) })),
		);
		expect((await agx("identity", "hybrid-key", "revoke", "--current", "--yes")).code).toBe(0);
		expect((await listed()).retired.map((r) => r.fingerprint)).toEqual(three.map((k) => k.fingerprint));
	});

	it("leaves no retired entry at all when there were none", async () => {
		writeKeyFile(current, daysAgo(5));
		expect((await agx("identity", "hybrid-key", "revoke", "--current", "--yes")).code).toBe(0);
		expect(keyFileBytes()).not.toContain(current.secretKey);
		expect(readKeyFile().retired ?? []).toEqual([]);
	});

	it("keeps hybrid on: the loader returns the new key, 2,400 bytes, and the retired key", async () => {
		await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		const loaded = loadIdentity("default");
		expect(loaded.mlKemSecretKey?.length).toBe(2400);
		expect(Buffer.from(loaded.mlKemSecretKey as Uint8Array).toString("base64")).not.toBe(current.secretKey);
		expect(loaded.mlKemRetiredSecretKeys?.map((k) => Buffer.from(k).toString("base64"))).toEqual([
			retired.secretKey,
		]);
	});

	it("says what was destroyed, what is new, and how the new key reaches peers", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		const now = (await listed()).current.fingerprint;
		expect(run.stdout).toContain(current.fingerprint);
		expect(run.stdout).toContain(now);
		expect(run.stdout).toMatch(/old key is destroyed/i);
		expect(run.stdout).toMatch(/can no longer be opened/);
		// In every hybrid message from now on, and in the card when serve publishes it.
		expect(run.stdout).toMatch(/every hybrid message this agent sends from now on/);
		expect(run.stdout).toMatch(/Agent Card/);
		expect(run.stdout).toMatch(/agx serve --advertise/);
		// A running serve or gateway still holds the key it loaded at start.
		expect(run.stdout).toMatch(/restart/i);
	});

	it("--json names the key destroyed, the new current key and the retired ones", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes", "--json");
		expect(run.code).toBe(0);
		const after = await listed();
		expect(jsonDocuments(run.stdout).at(-1)).toEqual({
			revoked: current.fingerprint,
			current: after.current.fingerprint,
			retired: [retired.fingerprint],
		});
	});

	it("never prints a secret key, or a public key hash", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		const asJson = await agx("identity", "hybrid-key", "revoke", "--current", "--yes", "--json");
		expect([run.code, asJson.code]).toEqual([0, 0]);
		const shown = run.stdout + run.stderr + asJson.stdout + asJson.stderr;
		for (const key of [current, retired]) {
			expect(leaks(shown, key.secretKey)).toBe(false);
			expect(shown).not.toContain(key.publicKeySha256);
		}
		expect(leaks(shown, readKeyFile().secretKey)).toBe(false);
	});

	it("replaces a key file that is not readable, which is the point of a revoke", async () => {
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1, secretKey: current.secretKey }), {
			mode: 0o600,
		});
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		expect(run.code).toBe(0);
		expect(run.stdout).toMatch(/could not be read/);
		expect(keyFileBytes()).not.toContain(current.secretKey);
		expect(loadIdentity("default").mlKemSecretKey?.length).toBe(2400);
	});

	it("rewrites a key file other users could read as private", async () => {
		chmodSync(mlKemKeyPath("default"), 0o644);
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes");
		expect(run.code).toBe(0);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
		expect(keyFileBytes()).not.toContain(current.secretKey);
	});

	it("reads the profile named with --profile, before or after the subcommand", async () => {
		expect((await agx("identity", "new", "--profile", "work")).code).toBe(0);
		const workKey = makeKey();
		writeKeyFile(workKey, daysAgo(1), [], "work");
		const defaultBefore = keyFileBytes();
		expect((await agx("identity", "hybrid-key", "revoke", "--current", "--yes", "-p", "work")).code).toBe(0);
		expect(keyFileBytes("work")).not.toContain(workKey.secretKey);
		expect(keyFileBytes()).toBe(defaultBefore);
		const second = makeKey();
		writeKeyFile(second, daysAgo(1), [], "work");
		expect((await agx("--profile", "work", "identity", "hybrid-key", "revoke", "--yes", "--current")).code).toBe(0);
		expect(keyFileBytes("work")).not.toContain(second.secretKey);
	});
});

describe("agx identity hybrid-key revoke --current: without --yes", () => {
	it("refuses, explains what would be lost, and changes nothing", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", "--current");
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/Messages already sent to it/);
		expect(run.stderr).toMatch(/peers who have not yet seen the new key/);
		expect(run.stderr).toMatch(/unreadable/);
		expect(run.stderr).toMatch(/agx identity hybrid-key revoke --current --yes/);
		// It also says what it does not do.
		expect(run.stderr).toMatch(/Hybrid stays on/);
		expect(keyFileBytes()).toBe(before);
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});
});

describe("agx identity hybrid-key revoke --current: what it refuses", () => {
	it("does not turn hybrid on: with no key it makes none", async () => {
		for (const args of [["--current", "--yes"], ["--current"]]) {
			const run = await agx("identity", "hybrid-key", "revoke", ...args, "--profile", "empty");
			expect(run.code).toBe(3);
			expect(run.stderr).toMatch(/no ML-KEM key/i);
			expect(statSync(mlKemKeyPath("empty"), { throwIfNoEntry: false })).toBeUndefined();
		}
	});

	it("takes a fingerprint or --current, not both", async () => {
		const before = keyFileBytes();
		for (const args of [
			[retired.fingerprint, "--current"],
			[retired.fingerprint, "--current", "--yes"],
			[current.fingerprint, "--current", "--yes"],
		]) {
			const run = await agx("identity", "hybrid-key", "revoke", ...args);
			expect(run.code).toBe(2);
			expect(run.stderr).toMatch(/not both/);
		}
		expect(keyFileBytes()).toBe(before);
	});

	it("--yes alone confirms nothing: it still needs a fingerprint or --current", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "revoke", "--yes");
		expect(run.code).toBe(2);
		expect(keyFileBytes()).toBe(before);
	});

	it("--force is not a confirmation", async () => {
		const before = keyFileBytes();
		for (const args of [
			["revoke", "--current", "--force"],
			["--force", "revoke", "--current"],
		]) {
			const run = await agx("identity", "hybrid-key", ...args);
			expect(run.code).toBe(2);
		}
		expect(keyFileBytes()).toBe(before);
	});

	it("help shows --current and --yes", async () => {
		const run = await agx("identity", "hybrid-key", "revoke", "--help");
		expect(run.stdout).toMatch(/--current/);
		expect(run.stdout).toMatch(/--yes/);
	});
});
