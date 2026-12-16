import { createHash } from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mlKemPublicKeyFromSecretKey } from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bytesToHex, generateKeypair } from "@nostr-agx/nostr";
import { loadIdentity, MLKEM_RETIRED_KEEP_SEC, MLKEM_RETIRED_MAX } from "../lib/identity.js";
import { identityPath as identityPathFor, mlKemKeyPath } from "../lib/paths.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 part B: an agent opts in to the hybrid post-quantum scheme
// (`nip44+mlkem768`) by holding an ML-KEM-768 key, kept next to its identity
// with the same protection: `agx identity hybrid-key` makes one. Without the
// file nothing changes. The key is never printed.

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
});

afterEach(() => {
	box.restore();
});

function storedSecretBase64(): string {
	return JSON.parse(readFileSync(mlKemKeyPath("default"), "utf8")).secretKey as string;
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

describe("agx identity hybrid-key", () => {
	it("leaves hybrid off for a profile without the key", () => {
		expect(loadIdentity("default").mlKemSecretKey).toBeUndefined();
	});

	it("makes a key that loads with the identity, kept private", async () => {
		const run = await agx("identity", "hybrid-key", "--json");
		expect(run.code).toBe(0);
		const path = mlKemKeyPath("default");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
		const key = loadIdentity("default").mlKemSecretKey;
		expect(key?.length).toBe(2400);
		// What it prints names the public half only.
		const doc = jsonDocuments(run.stdout).at(-1) as Record<string, string>;
		expect(doc.scheme).toBe("nip44+mlkem768");
		expect(doc.publicKeySha256).toBe(
			createHash("sha256")
				.update(mlKemPublicKeyFromSecretKey(key as Uint8Array))
				.digest("hex"),
		);
	});

	it("never prints the secret key", async () => {
		const run = await agx("identity", "hybrid-key");
		const secret = storedSecretBase64();
		expect(leaks(run.stdout + run.stderr, secret)).toBe(false);
		const asJson = await agx("identity", "hybrid-key", "--force", "--json");
		expect(leaks(asJson.stdout + asJson.stderr, storedSecretBase64())).toBe(false);
	});

	it("will not replace a key without --force, because old messages need it", async () => {
		await agx("identity", "hybrid-key");
		const before = storedSecretBase64();
		const again = await agx("identity", "hybrid-key");
		expect(again.code).toBe(3);
		expect(storedSecretBase64()).toBe(before);
		const forced = await agx("identity", "hybrid-key", "--force");
		expect(forced.code).toBe(0);
		expect(storedSecretBase64()).not.toBe(before);
	});

	it("needs an identity first", async () => {
		const run = await agx("identity", "hybrid-key", "--profile", "empty");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/agx identity new/);
	});

	it("refuses a key file other users can read", async () => {
		await agx("identity", "hybrid-key");
		chmodSync(mlKemKeyPath("default"), 0o644);
		expect(() => loadIdentity("default")).toThrow(/readable by other users/);
	});

	it("refuses a key that fails the FIPS 203 check, without showing it", async () => {
		await agx("identity", "hybrid-key");
		const path = mlKemKeyPath("default");
		const file = JSON.parse(readFileSync(path, "utf8"));
		const bytes = Uint8Array.from(atob(file.secretKey), (c) => c.charCodeAt(0));
		bytes[2340] ^= 1;
		const broken = btoa(String.fromCharCode(...bytes));
		writeFileSync(path, JSON.stringify({ ...file, secretKey: broken }), { mode: 0o600 });
		let message = "";
		try {
			loadIdentity("default");
		} catch (err) {
			message = String((err as Error).message);
		}
		expect(message).toMatch(/not a valid agx ML-KEM key file/);
		expect(leaks(message, broken)).toBe(false);
	});

	it("refuses a key not written in standard base64", async () => {
		await agx("identity", "hybrid-key");
		const path = mlKemKeyPath("default");
		const file = JSON.parse(readFileSync(path, "utf8"));
		// Same bytes in the URL-safe alphabet: Node would decode it, agx does not
		// accept a second spelling of the key.
		let secretKey = file.secretKey as string;
		while (!/[+/]/.test(secretKey)) {
			await agx("identity", "hybrid-key", "--force");
			secretKey = JSON.parse(readFileSync(path, "utf8")).secretKey;
		}
		const urlSafe = secretKey.replace(/\+/g, "-").replace(/\//g, "_");
		writeFileSync(path, JSON.stringify({ ...file, secretKey: urlSafe }), { mode: 0o600 });
		expect(() => loadIdentity("default")).toThrow(/not a valid agx ML-KEM key file/);
	});

	it("refuses a key file that is not the expected shape", async () => {
		await agx("identity", "hybrid-key");
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ version: 1 }), { mode: 0o600 });
		expect(() => loadIdentity("default")).toThrow(/not a valid agx ML-KEM key file/);
	});
});

function keyFile(): {
	secretKey: string;
	retired?: { secretKey: string; retiredAt: string }[];
	[k: string]: unknown;
} {
	return JSON.parse(readFileSync(mlKemKeyPath("default"), "utf8"));
}

function publicKeyHash(): string {
	const key = loadIdentity("default").mlKemSecretKey as Uint8Array;
	return createHash("sha256").update(mlKemPublicKeyFromSecretKey(key)).digest("hex");
}

describe("fix round 1 (review m4): the ML-KEM key's life", () => {
	it("--force keeps the old key as a retired key, so messages sealed to it still open", async () => {
		await agx("identity", "hybrid-key");
		const old = storedSecretBase64();
		expect((await agx("identity", "hybrid-key", "--force")).code).toBe(0);
		expect(keyFile().retired?.map((r) => r.secretKey)).toEqual([old]);
		const identity = loadIdentity("default");
		expect(identity.mlKemRetiredSecretKeys?.map((k) => Buffer.from(k).toString("base64"))).toEqual([old]);
	});

	it("keeps at most 3 retired keys, newest first", async () => {
		await agx("identity", "hybrid-key");
		const replaced: string[] = [];
		for (let i = 0; i < 5; i++) {
			replaced.unshift(storedSecretBase64());
			await agx("identity", "hybrid-key", "--force");
		}
		expect(MLKEM_RETIRED_MAX).toBe(3);
		expect(keyFile().retired?.map((r) => r.secretKey)).toEqual(replaced.slice(0, 3));
	});

	it("stops using a retired key once every wrap sealed to it has expired", async () => {
		await agx("identity", "hybrid-key");
		await agx("identity", "hybrid-key", "--force");
		const file = keyFile();
		const old = new Date(Date.now() - (MLKEM_RETIRED_KEEP_SEC + 60) * 1000).toISOString();
		writeFileSync(
			mlKemKeyPath("default"),
			JSON.stringify({ ...file, retired: file.retired?.map((r) => ({ ...r, retiredAt: old })) }),
			{ mode: 0o600 },
		);
		expect(loadIdentity("default").mlKemRetiredSecretKeys ?? []).toEqual([]);
		expect(MLKEM_RETIRED_KEEP_SEC).toBe(31 * 24 * 60 * 60);
	});

	it("refuses a retired key that fails the FIPS 203 check", async () => {
		await agx("identity", "hybrid-key");
		await agx("identity", "hybrid-key", "--force");
		const file = keyFile();
		const bytes = Buffer.from(file.retired?.[0]?.secretKey ?? "", "base64");
		bytes[2340] ^= 1;
		const retired = [{ ...file.retired?.[0], secretKey: bytes.toString("base64") }];
		writeFileSync(mlKemKeyPath("default"), JSON.stringify({ ...file, retired }), { mode: 0o600 });
		expect(() => loadIdentity("default")).toThrow(/not a valid agx ML-KEM key file/);
	});

	it("gives a new identity a new ML-KEM key (identity new --force), keeping none of the old", async () => {
		await agx("identity", "hybrid-key");
		const before = publicKeyHash();
		const run = await agx("identity", "new", "--force");
		expect(run.code).toBe(0);
		expect(run.stdout).toMatch(/ML-KEM/);
		expect(publicKeyHash()).not.toBe(before);
		expect(keyFile().retired ?? []).toEqual([]);
	});

	it("does the same on identity import --force with another key", async () => {
		await agx("identity", "hybrid-key");
		const before = publicKeyHash();
		const other = bytesToHex(generateKeypair().secretKey);
		expect((await agx("identity", "import", other, "--force")).code).toBe(0);
		expect(publicKeyHash()).not.toBe(before);
	});

	it("keeps the ML-KEM key when the same identity is imported again", async () => {
		const own = JSON.parse(readFileSync(identityPathFor("default"), "utf8")).secretKeyHex as string;
		await agx("identity", "hybrid-key");
		const before = publicKeyHash();
		expect((await agx("identity", "import", own, "--force")).code).toBe(0);
		expect(publicKeyHash()).toBe(before);
	});

	it("leaves a profile without an ML-KEM key without one after identity new --force", async () => {
		expect((await agx("identity", "new", "--force")).code).toBe(0);
		expect(loadIdentity("default").mlKemSecretKey).toBeUndefined();
	});
});

describe("fix round 2: what a requester without a card should know (review N1)", () => {
	it("hybrid-key warns that replies need the published card", async () => {
		const run = await agx("identity", "hybrid-key");
		expect(run.code).toBe(0);
		expect(run.stderr).toMatch(/Agent Card/);
		expect(run.stderr).toMatch(/refuse/);
	});
});
