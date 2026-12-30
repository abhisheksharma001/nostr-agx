import * as fc from "fast-check";
import { nip19 } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { bytesToHex } from "./keys";
import { scrubSecretKeys } from "./secret-key-text";

// Properties of the scrub, checked on generated input. The examples in secret-key-scrub.test.ts pin the cases
// somebody thought of; these look for the ones nobody did. fast-check tries 100 inputs per property and, when
// one fails, shrinks it to a small one and prints the seed and path that bring it back.
//
// Every key here is random bytes made by the run: none is real and none is written to a file.

const MARK = "[redacted]";
const scrub = (text: string): string => scrubSecretKeys(text, MARK);

const bytes = (length: number) => fc.uint8Array({ minLength: length, maxLength: length });

/** An `nsec1…`, or an `ncryptsec1…` of the size NIP-49 gives it (91 bytes). */
const bech32Key = fc.oneof(
	bytes(32).map((key) => nip19.nsecEncode(key)),
	bytes(91).map((key) => nip19.encodeBytes("ncryptsec", key)),
);

/** Which characters to change, repeated over the text: none, all, or a pattern. */
const mask: fc.Arbitrary<readonly boolean[]> = fc.oneof(fc.constant([false]), fc.constant([true]), fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }));

/** One layer of `%xx` escaping: which characters, and the case of the two hex digits. */
const escapeLayer = fc.record({ picked: mask, capitals: fc.boolean() });

function escapeOnce(text: string, { picked, capitals }: { picked: readonly boolean[]; capitals: boolean }): string {
	return [...text]
		.map((ch, i) => {
			if (!picked[i % picked.length]) {
				return ch;
			}
			const hex = ch.charCodeAt(0).toString(16).padStart(2, "0");
			return `%${capitals ? hex.toUpperCase() : hex}`;
		})
		.join("");
}

/**
 * A key the way it may turn up in text: maybe mistyped (one data character changed to another letter or
 * digit), maybe cut short to as few as `minData` data characters, in any mix of cases, and `%xx`-escaped
 * in up to the four layers the scrub reads. `secret` is its data part: what must not come out.
 */
function writtenKey(minData: number) {
	return fc
		.record({
			key: bech32Key,
			typo: fc.option(fc.record({ at: fc.nat(), to: fc.constantFrom(..."0123456789abcdefghijklmnopqrstuvwxyz") })),
			keep: fc.option(fc.integer({ min: minData, max: 58 })),
			capitals: mask,
			layers: fc.array(escapeLayer, { maxLength: 4 }),
		})
		.map(({ key, typo, keep, capitals, layers }) => {
			const start = key.indexOf("1") + 1;
			let data = key.slice(start);
			if (typo) {
				const at = typo.at % data.length;
				data = data.slice(0, at) + typo.to + data.slice(at + 1);
			}
			data = data.slice(0, keep ?? data.length);
			const cased = [...(key.slice(0, start) + data)]
				.map((ch, i) => (capitals[i % capitals.length] ? ch.toUpperCase() : ch))
				.join("");
			return { written: layers.reduce(escapeOnce, cased), secret: data };
		});
}

const nostrPrefix = fc.constantFrom("", "nostr:", "NOSTR:", "nostr%3A");

/** Text made mostly of the pieces that keys and escapes are made of, so that it can run into a planted key. */
const noise = fc
	.array(
		fc.oneof(
			fc.constantFrom("nsec1", "NSEC1", "ncryptsec1", "nsec1abcd", "q", "1", " ", "\n", "%", "%2", "%25", "%6E", "%41", MARK),
			fc.string({ unit: "binary", maxLength: 6 }),
		),
		{ maxLength: 8 },
	)
	.map((parts) => parts.join(""));

/** One to three keys, each somewhere in noise. */
const textWithKeys = fc
	.record({
		planted: fc.array(fc.record({ before: noise, prefix: nostrPrefix, key: writtenKey(10) }), { minLength: 1, maxLength: 3 }),
		after: noise,
	})
	.map(({ planted, after }) => ({
		text: planted.map(({ before, prefix, key }) => before + prefix + key.written).join("") + after,
		secrets: planted.map(({ key }) => key.secret),
	}));

const anyText = fc.oneof(
	noise,
	textWithKeys.map(({ text }) => text),
);

/** `text` with its `%xx` escapes decoded, at most four times: a key left behind as escapes is a leak too. */
function decoded(text: string): string {
	let out = text;
	for (let round = 0; round < 4; round++) {
		out = out.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
	}
	return out;
}

/** The first ten-character stretch of `secret` that `shown` still holds, as written or decoded, in any case; null if none. */
function leakedPart(shown: string, secret: string): string | null {
	const texts = [shown.toLowerCase(), decoded(shown).toLowerCase()];
	for (let i = 0; i + 10 <= secret.length; i++) {
		const part = secret.slice(i, i + 10);
		if (texts.some((text) => text.includes(part))) {
			return part;
		}
	}
	return null;
}

describe("scrubSecretKeys, for any input", () => {
	it("leaves no part of a planted key, wherever it lands", async () => {
		await fc.assert(
			fc.asyncProperty(textWithKeys, async ({ text, secrets }) => {
				const out = scrub(text);
				for (const secret of secrets) {
					expect(leakedPart(out, secret)).toBeNull();
				}
			}),
		);
	});

	it("replaces a key that stands on its own, and nothing around it", async () => {
		// No `%` and no `sec1` around the key: nothing here can join it or be a second one.
		const around = fc.string({ unit: "binary" }).filter((text) => !text.includes("%") && !/sec1/i.test(text));
		// What stands right next to the key is not a letter or a digit, so it cannot be read as more of the key.
		const edge = fc.constantFrom(" ", "\n", '"', "'", "(", ")", ".", ",", "/", "\\", "=", "?", "_", "-", "…", "é");
		await fc.assert(
			fc.asyncProperty(around, edge, nostrPrefix, writtenKey(5), edge, around, async (before, left, prefix, key, right, after) => {
				expect(scrub(before + left + prefix + key.written + right + after)).toBe(before + left + prefix + MARK + right + after);
			}),
		);
	});

	it("returns text built from public material exactly as it was", async () => {
		const publicWord = fc.oneof(
			bytes(32).map((key) => nip19.npubEncode(bytesToHex(key))),
			bytes(32).map((id) => bytesToHex(id)), // a public key, an event id, a hash
			bytes(64).map((signature) => bytesToHex(signature)),
			fc.constantFrom("nsec1", "nsec1…", "nsec1abcd", "ncryptsec1", "nostr:", "100%", "%20", "%zz"),
			fc.string({ unit: "binary" }),
		);
		await fc.assert(
			// Joined with spaces, so `nsec1abcd` cannot grow into the five characters that make a key.
			fc.asyncProperty(fc.array(publicWord), async (words) => {
				const text = words.join(" ");
				expect(scrub(text)).toBe(text);
			}),
		);
	});

	it("changes nothing the second time", async () => {
		await fc.assert(
			fc.asyncProperty(anyText, async (text) => {
				const once = scrub(text);
				expect(scrub(once)).toBe(once);
			}),
		);
	});

	// The n8n node relies on this: a result that passed the size check still fits after the scrub.
	it("never makes a text longer", async () => {
		await fc.assert(
			fc.asyncProperty(anyText, async (text) => {
				expect(scrub(text).length).toBeLessThanOrEqual(text.length);
			}),
		);
	});
});
