import { createHash } from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mlKemPublicKeyFromSecretKey } from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIdentity } from "../lib/identity.js";
import { mlKemKeyPath } from "../lib/paths.js";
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
