import { chmodSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIdentity, MLKEM_RETIRED_MAX } from "../lib/identity.js";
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

// NOS-31 key lifecycle, step 5: `agx identity hybrid-key rotate` does what
// `hybrid-key --force` does (a new key; the old one is kept as a retired key
// for 31 days, to open messages already sealed to it) under a name that says
// what it is for. `hybrid-key` and `hybrid-key --force` stay as they were.

let box: ReturnType<typeof sandbox>;
let current: TestKey;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	current = makeKey();
	writeKeyFile(current, daysAgo(5));
});

afterEach(() => {
	box.restore();
});

interface ListDoc {
	current: { fingerprint: string };
	retired: { fingerprint: string; expiresAt: string }[];
}

async function listed(profile = "default"): Promise<ListDoc> {
	const run = await agx("identity", "hybrid-key", "list", "--json", "--profile", profile);
	return jsonDocuments(run.stdout).at(-1) as ListDoc;
}

describe("agx identity hybrid-key rotate", () => {
	it("makes a new current key and keeps the old one as the newest retired key", async () => {
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.code).toBe(0);
		const file = readKeyFile();
		expect(file.secretKey).not.toBe(current.secretKey);
		expect(file.retired?.map((r) => r.secretKey)).toEqual([current.secretKey]);
		const loaded = loadIdentity("default");
		expect(loaded.mlKemSecretKey?.length).toBe(2400);
		expect(loaded.mlKemRetiredSecretKeys?.map((k) => Buffer.from(k).toString("base64"))).toEqual([
			current.secretKey,
		]);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("keeps at most 3 retired keys, newest first, as --force does", async () => {
		const seen: string[] = [current.secretKey];
		for (let i = 0; i < 5; i++) {
			expect((await agx("identity", "hybrid-key", "rotate")).code).toBe(0);
			seen.push(readKeyFile().secretKey);
		}
		expect(MLKEM_RETIRED_MAX).toBe(3);
		// seen = [first, ..., latest]; the retired keys are the 3 before the latest.
		expect(readKeyFile().retired?.map((r) => r.secretKey)).toEqual(seen.slice(-4, -1).reverse());
	});

	it("drops a retired key that is past its 31 days, as --force does", async () => {
		const stale = makeKey();
		writeKeyFile(current, daysAgo(50), [{ key: stale, retiredAt: daysAgo(40) }]);
		expect((await agx("identity", "hybrid-key", "rotate")).code).toBe(0);
		expect(keyFileBytes()).not.toContain(stale.secretKey);
		expect(readKeyFile().retired?.map((r) => r.secretKey)).toEqual([current.secretKey]);
	});

	it("leaves the same kind of file as --force does", async () => {
		expect((await agx("identity", "new", "--profile", "other")).code).toBe(0);
		writeKeyFile(current, daysAgo(5), [], "other");
		expect((await agx("identity", "hybrid-key", "rotate")).code).toBe(0);
		expect((await agx("identity", "hybrid-key", "--force", "--profile", "other")).code).toBe(0);
		const rotated = readKeyFile("default");
		const forced = readKeyFile("other");
		expect(Object.keys(rotated).sort()).toEqual(Object.keys(forced).sort());
		expect(rotated.retired?.length).toBe(forced.retired?.length);
		expect(rotated.retired?.[0]?.secretKey).toBe(current.secretKey);
		expect(forced.retired?.[0]?.secretKey).toBe(current.secretKey);
	});

	it("says what is new, what is kept and until when, and how to destroy it sooner", async () => {
		const run = await agx("identity", "hybrid-key", "rotate");
		const after = await listed();
		expect(run.stdout).toMatch(/hybrid key rotated/);
		expect(run.stdout).toContain(after.current.fingerprint);
		expect(run.stdout).toContain(current.fingerprint);
		expect(run.stdout).toContain(after.retired[0]?.expiresAt);
		expect(run.stdout).toMatch(/31 days/);
		expect(run.stdout).toMatch(new RegExp(`agx identity hybrid-key revoke ${current.fingerprint}`));
	});

	it("says how the new key reaches peers, and that a running serve or gateway must restart", async () => {
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.stdout).toMatch(/every hybrid message this agent sends from now on/);
		expect(run.stdout).toMatch(/Agent Card/);
		expect(run.stdout).toMatch(/agx serve --advertise/);
		expect(run.stdout).toMatch(/restart/i);
	});

	it("--json prints the public key hash, the new fingerprint and the retired ones", async () => {
		const run = await agx("identity", "hybrid-key", "rotate", "--json");
		expect(run.code).toBe(0);
		const doc = jsonDocuments(run.stdout).at(-1) as {
			scheme: string;
			publicKeySha256: string;
			current: string;
			retired: string[];
			file: string;
		};
		expect(doc.scheme).toBe("nip44+mlkem768");
		expect(doc.file).toBe(mlKemKeyPath("default"));
		expect(doc.publicKeySha256).toMatch(/^[0-9a-f]{64}$/);
		expect(doc.current).toBe(doc.publicKeySha256.slice(0, 16));
		expect(doc.retired).toEqual([current.fingerprint]);
		expect((await listed()).current.fingerprint).toBe(doc.current);
	});

	it("never prints a secret key", async () => {
		const run = await agx("identity", "hybrid-key", "rotate");
		const asJson = await agx("identity", "hybrid-key", "rotate", "--json");
		expect([run.code, asJson.code]).toEqual([0, 0]);
		const shown = run.stdout + run.stderr + asJson.stdout + asJson.stderr;
		expect(leaks(shown, current.secretKey)).toBe(false);
		expect(leaks(shown, readKeyFile().secretKey)).toBe(false);
	});

	it("reads the profile named with --profile, before or after the subcommand", async () => {
		expect((await agx("identity", "new", "--profile", "work")).code).toBe(0);
		const workKey = makeKey();
		writeKeyFile(workKey, daysAgo(1), [], "work");
		const defaultBefore = keyFileBytes();
		expect((await agx("identity", "hybrid-key", "rotate", "--profile", "work")).code).toBe(0);
		expect(readKeyFile("work").retired?.map((r) => r.secretKey)).toEqual([workKey.secretKey]);
		expect((await agx("-p", "work", "identity", "hybrid-key", "rotate")).code).toBe(0);
		expect(readKeyFile("work").retired).toHaveLength(2);
		expect(keyFileBytes()).toBe(defaultBefore);
	});

	it("rotates a key file other users could read, and the new file is private", async () => {
		chmodSync(mlKemKeyPath("default"), 0o644);
		expect((await agx("identity", "hybrid-key", "rotate")).code).toBe(0);
		expect(statSync(mlKemKeyPath("default")).mode & 0o777).toBe(0o600);
	});

	// Was: "replaces a key file that is not readable ... exit 0". That lost the
	// keys of a file that was only unreadable for a moment (senior review finding
	// 1), so rotate now refuses; identity-hybrid-unreadable.test.ts has the cases.
	it("refuses a key file that is not readable, and changes nothing", async () => {
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1 }), { mode: 0o600 });
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/revoke --current --yes/);
		expect(keyFileBytes()).toBe(before);
	});
});

describe("agx identity hybrid-key rotate: what it refuses", () => {
	it("does not turn hybrid on: with no key it makes none and says how to turn it on", async () => {
		const run = await agx("identity", "hybrid-key", "rotate", "--profile", "empty");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/no ML-KEM key/i);
		expect(run.stderr).toMatch(/agx identity hybrid-key/);
		expect(statSync(mlKemKeyPath("empty"), { throwIfNoEntry: false })).toBeUndefined();
	});

	it("takes no --force: that belongs to hybrid-key alone", async () => {
		const before = keyFileBytes();
		for (const args of [
			["rotate", "--force"],
			["--force", "rotate"],
		]) {
			const run = await agx("identity", "hybrid-key", ...args);
			expect(run.code).toBe(2);
		}
		expect(keyFileBytes()).toBe(before);
	});

	it("a word next to rotate is an error and changes nothing", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key", "rotate", "now");
		expect(run.code).not.toBe(0);
		expect(keyFileBytes()).toBe(before);
	});
});

describe("agx identity hybrid-key and --force are exactly as before", () => {
	it("hybrid-key still refuses to replace a key without --force (exit 3)", async () => {
		const before = keyFileBytes();
		const run = await agx("identity", "hybrid-key");
		expect(run.code).toBe(3);
		expect(keyFileBytes()).toBe(before);
	});

	it("hybrid-key --force still replaces it and keeps the old one as retired", async () => {
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(run.stdout).toMatch(/hybrid key created/);
		expect(readKeyFile().retired?.map((r) => r.secretKey)).toEqual([current.secretKey]);
	});

	it("help lists list, revoke and rotate", async () => {
		const run = await agx("identity", "hybrid-key", "--help");
		for (const name of ["list", "revoke", "rotate"]) {
			expect(run.stdout).toMatch(new RegExp(`\\b${name}\\b`));
		}
	});
});
