import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateMlKemKeyPair } from "@nostr-agx/nostr";
import { mlKemKeyPath, writePrivateJson } from "../lib/paths.js";

/**
 * Key files for the `agx identity hybrid-key` tests. The keys come straight
 * from the library, and the expected fingerprints from the public key it
 * returned with each one, so no test takes its expectation from the code it
 * checks.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface TestKey {
	secretKey: string;
	/** First 8 bytes (16 hex) of SHA-256 of the public encapsulation key. */
	fingerprint: string;
	publicKeySha256: string;
}

export function makeKey(): TestKey {
	const { publicKey, secretKey } = generateMlKemKeyPair();
	const publicKeySha256 = createHash("sha256").update(publicKey).digest("hex");
	return {
		secretKey: Buffer.from(secretKey).toString("base64"),
		fingerprint: publicKeySha256.slice(0, 16),
		publicKeySha256,
	};
}

export function daysAgo(days: number): string {
	return new Date(Date.now() - days * DAY_MS).toISOString();
}

export function writeKeyFile(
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

export interface StoredKeyFile {
	secretKey: string;
	createdAt: string;
	retired?: { secretKey: string; retiredAt: string }[];
	[k: string]: unknown;
}

export function readKeyFile(profile = "default"): StoredKeyFile {
	return JSON.parse(readFileSync(mlKemKeyPath(profile), "utf8"));
}

export function keyFileBytes(profile = "default"): string {
	return readFileSync(mlKemKeyPath(profile), "utf8");
}

/** Everything in the profile's folder: no temp file is ever left behind. */
export function profileFiles(profile = "default"): string[] {
	return readdirSync(dirname(mlKemKeyPath(profile))).sort();
}

/** Whether any 24-character stretch of `secret` appears in `shown`. */
export function leaks(shown: string, secret: string): boolean {
	for (let i = 0; i + 24 <= secret.length; i += 8) {
		if (shown.includes(secret.slice(i, i + 24))) {
			return true;
		}
	}
	return false;
}
