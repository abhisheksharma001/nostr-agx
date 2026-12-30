import { bytesToHex, hexToBytes, publicKeyFromSecret } from "@nostr-agx/nostr";
import * as fc from "fast-check";
import { nip19 } from "nostr-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandbox } from "../test/helpers.js";
import { createIdentity, identityFromSecret, loadIdentityFile, saveIdentity } from "./identity.js";
import { scrubbedJson, scrubOutput } from "./scrub.js";

// Properties of the last net before output, checked on generated input. The examples in scrub.test.ts pin the
// cases somebody thought of; these look for the ones nobody did. How the matcher reads mistyped, cut and partly
// escaped keys has its own properties, in packages/nostr/src/secret-key-text.property.test.ts.
//
// Every key here is made by the run, from throwaway bytes: none is real.

const own = createIdentity();

/** The profile's own key in each form `redactSecrets` learns when the identity file is read. */
const OWN_FORMS = [own.secretKeyHex, nip19.nsecEncode(hexToBytes(own.secretKeyHex)), nip19.npubEncode(own.secretKeyHex)].flatMap(
	(form) => [form, form.toUpperCase()],
);

let box: ReturnType<typeof sandbox>;

beforeAll(() => {
	box = sandbox();
	saveIdentity("default", own);
	loadIdentityFile("default");
});

afterAll(() => {
	box.restore();
});

const bytes = (length: number) => fc.uint8Array({ minLength: length, maxLength: length });
const hex = (length: number) => bytes(length).map((value) => bytesToHex(value));

/** What must not come out of a written key: the data part of a bech32 form, or all of a hex one. */
const secretPart = (key: string): string => key.replace(/^(nsec|npub|ncryptsec)1/i, "").toLowerCase();

function escapeAll(text: string): string {
	return [...text].map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
}

/** Another key than the profile's: `nsec1…` or `ncryptsec1…`, maybe in capitals, maybe `%xx`-escaped up to four times. */
const otherKey = fc
	.record({
		key: fc.oneof(
			bytes(32).map((key) => nip19.nsecEncode(key)),
			bytes(91).map((key) => nip19.encodeBytes("ncryptsec", key)),
		),
		capitals: fc.boolean(),
		layers: fc.integer({ min: 0, max: 4 }),
	})
	.map(({ key, capitals, layers }) => {
		let written: string = capitals ? key.toUpperCase() : key;
		for (let layer = 0; layer < layers; layer++) {
			written = escapeAll(written);
		}
		return { written, secret: secretPart(key) };
	});

const anyKey = fc.oneof(
	fc.constantFrom(...OWN_FORMS).map((written) => ({ written, secret: secretPart(written) })),
	otherKey,
);

/** Text made mostly of the pieces that keys, escapes and JSON are made of, so that it can run into a planted key. */
const noise = fc
	.array(
		fc.oneof(
			fc.constantFrom("nsec1", "ncryptsec1", "\nsec1qqqqqq", "q", "1", " ", "\n", "\\", '"', "%", "%2", "%25", "%6E", "[redacted]"),
			fc.constantFrom(own.publicKey, own.npub),
			fc.string({ unit: "binary", maxLength: 6 }),
		),
		{ maxLength: 6 },
	)
	.map((parts) => parts.join(""));

/** A key somewhere in noise, and what of it must not come out. */
const textWithKey = fc
	.record({ before: noise, prefix: fc.constantFrom("", "nostr:"), key: anyKey, after: noise })
	.map(({ before, prefix, key, after }) => ({ text: before + prefix + key.written + after, secret: key.secret }));

const anyText = fc.oneof(
	noise,
	textWithKey.map(({ text }) => text),
);

/** What is public and looks like a key or comes close: it must come out as it went in. */
const publicWord = fc.oneof(
	hex(32).map((key) => nip19.npubEncode(key)),
	hex(32), // a public key, an event id, a hash
	hex(64), // a signature
	fc.constantFrom(own.publicKey, own.npub, "nsec1", "nsec1…", "nsec1abcd", "first line\nsec1abcdef", "100%", "%20"),
	fc.string({ unit: "binary" }),
);

/** `text` with its `%xx` escapes decoded, at most four times: a key left behind as escapes is a leak too. */
function decoded(text: string): string {
	let out = text;
	for (let round = 0; round < 4; round++) {
		out = out.replace(/%([0-9a-f]{2})/gi, (_all, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)));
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

/** 32 random bytes that can be a secret key: not all zeros, and below the curve order. */
const usableSecret = bytes(32).filter((secret) => {
	try {
		publicKeyFromSecret(secret);
		return true;
	} catch {
		return false;
	}
});

/** Which characters of a form are written in capitals. 64 covers the longest, the hex. */
const caseMask = fc.array(fc.boolean(), { minLength: 64, maxLength: 64 });

const cased = (form: string, mask: boolean[]): string => [...form].map((ch, i) => (mask[i] ? ch.toUpperCase() : ch)).join("");

/** `doc` with `text` somewhere inside it, as a value or as a name. `path` picks the way down. */
function plant(doc: unknown, path: number[], text: string, asName: boolean): unknown {
	const [step, ...rest] = path;
	if (typeof doc === "object" && doc !== null && step !== undefined) {
		const names = Object.keys(doc);
		const name = names[step % names.length];
		if (name !== undefined) {
			const inner = plant((doc as Record<string, unknown>)[name], rest, text, asName);
			return Array.isArray(doc) ? doc.map((item, i) => (i === Number(name) ? inner : item)) : { ...doc, [name]: inner };
		}
	}
	const planted = asName ? { [text]: 1 } : text;
	return Array.isArray(doc) ? [...doc, planted] : [doc, planted];
}

describe("scrubOutput, for any input", () => {
	it("leaves no part of a planted key, the profile's own as hex included", async () => {
		await fc.assert(
			fc.asyncProperty(textWithKey, async ({ text, secret }) => {
				expect(leakedPart(scrubOutput(text), secret)).toBeNull();
			}),
		);
	});

	it("leaves no part of the profile's own key, as hex or npub1, in any mix of cases", async () => {
		await fc.assert(
			fc.asyncProperty(usableSecret, caseMask, caseMask, noise, noise, async (secret, hexMask, npubMask, before, after) => {
				const key = identityFromSecret(secret, "imported");
				saveIdentity("cased", key, { replace: true });
				loadIdentityFile("cased");
				for (const [form, mask] of [
					[key.secretKeyHex, hexMask],
					[nip19.npubEncode(key.secretKeyHex), npubMask],
				] as const) {
					expect(leakedPart(scrubOutput(before + cased(form, mask) + after), secretPart(form))).toBeNull();
				}
			}),
		);
	});

	it("returns text built from public material exactly as it was", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(publicWord), async (words) => {
				const text = words.join(" ");
				expect(scrubOutput(text)).toBe(text);
			}),
		);
	});

	it("changes nothing the second time", async () => {
		await fc.assert(
			fc.asyncProperty(anyText, async (text) => {
				const once = scrubOutput(text);
				expect(scrubOutput(once)).toBe(once);
			}),
		);
	});

	it("never makes a text longer", async () => {
		await fc.assert(
			fc.asyncProperty(anyText, async (text) => {
				expect(scrubOutput(text).length).toBeLessThanOrEqual(text.length);
			}),
		);
	});
});

describe("scrubbedJson, for any input", () => {
	const space = fc.constantFrom(undefined, 2);

	it("leaves no part of a key planted as a value or a name, stays valid JSON, and changes nothing the second time", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.jsonValue(),
				fc.array(fc.nat(), { maxLength: 4 }),
				textWithKey,
				fc.boolean(),
				space,
				async (doc, path, { text, secret }, asName, indent) => {
					const out = scrubbedJson(plant(doc, path, text, asName), indent);
					expect(leakedPart(out, secret)).toBeNull();
					expect(scrubbedJson(JSON.parse(out), indent)).toBe(out);
				},
			),
		);
	});

	it("writes public material exactly as JSON.stringify does", async () => {
		const publicValue = fc.oneof(publicWord, fc.jsonValue());
		await fc.assert(
			fc.asyncProperty(fc.dictionary(publicWord, publicValue), space, async (value, indent) => {
				expect(scrubbedJson(value, indent)).toBe(JSON.stringify(value, null, indent));
			}),
		);
	});

	// A document this deep, with a key as a name, cannot be walked: the written text is scrubbed instead,
	// which is where a match could cut a JSON escape in half. Each case is slow, so there are ten.
	it("stays valid JSON, with no key left, on a document too deep to walk", async () => {
		const name = nip19.nsecEncode(hexToBytes(own.secretKeyHex));
		await fc.assert(
			fc.asyncProperty(noise, textWithKey, async (leafNoise, { text, secret }) => {
				// The first string is the trap: written as JSON it reads backslash, `nsec1…`.
				let doc: unknown = ["\nsec1qqqqqq", leafNoise, text];
				for (let level = 0; level < 3000; level++) {
					doc = { [name]: doc };
				}
				const out = scrubbedJson(doc);
				expect(() => JSON.parse(out)).not.toThrow();
				// The walk writes a line feed as `\n`, the text scrub as `\u000a`: this is the deep path.
				expect(out).toContain("\\u000asec1qqqqqq");
				expect(leakedPart(out, secret)).toBeNull();
				expect(leakedPart(out, secretPart(name))).toBeNull();
			}),
			{ numRuns: 10 },
		);
	}, 30_000);
});
