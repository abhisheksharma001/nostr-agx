import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex, generateKeypair } from "@nostr-agx/nostr";
import { agx, sandbox } from "../test/helpers.js";

// B-146 (S-PQT-4 gap 3, SPEC: a new Nostr identity MUST NOT advertise the
// ML-KEM key of an earlier one). Replacing the identity of a profile with
// hybrid on is two writes: identity.json and mlkem768.json. A run that stops
// between them (a crash, a full disk, a write that throws) must never leave
// the NEW identity next to the OLD identity's ML-KEM key, and running the
// same command again must end with a fresh key. Here one write is made to
// throw, as a stand-in for the run stopping at that point.
const fail = vi.hoisted(() => ({ next: undefined as undefined | "mlkem768.json" | "identity.json" }));

vi.mock("../lib/paths.js", async (importActual) => {
	const actual = await importActual<typeof import("../lib/paths.js")>();
	return {
		...actual,
		writePrivateJson: (...args: Parameters<typeof actual.writePrivateJson>) => {
			if (fail.next !== undefined && String(args[0]).endsWith(fail.next)) {
				fail.next = undefined;
				throw new Error("simulated stop between the two writes");
			}
			return actual.writePrivateJson(...args);
		},
	};
});

const { identityPath, mlKemKeyPath } = await import("../lib/paths.js");

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	fail.next = undefined;
	expect((await agx("identity", "new")).code).toBe(0);
	expect((await agx("identity", "hybrid-key")).code).toBe(0);
});

afterEach(() => {
	fail.next = undefined;
	box.restore();
});

const pubkey = (): string => JSON.parse(readFileSync(identityPath("default"), "utf8")).publicKey as string;
/** A hash of the stored ML-KEM secret key, so a failing test never prints the key. */
const mlKemSecret = (): string =>
	createHash("sha256")
		.update(JSON.parse(readFileSync(mlKemKeyPath("default"), "utf8")).secretKey as string)
		.digest("hex");

/** The pair on disk never puts identity `pub` next to ML-KEM key `oldKey`. */
function notLinked(pub: string, oldKey: string): void {
	if (pubkey() === pub) {
		expect(mlKemSecret()).not.toBe(oldKey);
	}
}

describe("a stop between the identity write and the ML-KEM key write (B-146)", () => {
	for (const stopAt of ["mlkem768.json", "identity.json"] as const) {
		it(`identity import --force: the new identity never gets the old key (write of ${stopAt} fails)`, async () => {
			const oldPub = pubkey();
			const oldKey = mlKemSecret();
			const next = generateKeypair();
			const nextHex = bytesToHex(next.secretKey);
			fail.next = stopAt;
			expect((await agx("identity", "import", nextHex, "--force")).code).not.toBe(0);
			expect(fail.next).toBeUndefined();
			notLinked(next.publicKey, oldKey);
			const between = mlKemSecret();
			// Run again: it ends with the new identity and a key neither earlier state had.
			expect((await agx("identity", "import", nextHex, "--force")).code).toBe(0);
			expect(pubkey()).toBe(next.publicKey);
			expect(pubkey()).not.toBe(oldPub);
			expect(mlKemSecret()).not.toBe(oldKey);
			if (between !== oldKey) {
				// The old identity may have advertised that key meanwhile.
				expect(mlKemSecret()).not.toBe(between);
			}
		});

		it(`identity new --force: the new identity never gets the old key (write of ${stopAt} fails)`, async () => {
			const oldPub = pubkey();
			const oldKey = mlKemSecret();
			fail.next = stopAt;
			expect((await agx("identity", "new", "--force")).code).not.toBe(0);
			expect(fail.next).toBeUndefined();
			if (pubkey() !== oldPub) {
				expect(mlKemSecret()).not.toBe(oldKey);
			}
		});
	}
});
