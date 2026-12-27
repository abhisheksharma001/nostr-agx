import { generateKeypair } from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { holdsSecretKey, shown } from "../nodes/shared/secrets";

// The check the n8n nodes use before they quote a value in an error is the one
// the CLI uses (`holdsSecretKey` in `@nostr-agx/nostr`), so a key written as
// %xx escapes is seen too. The key is made when the test runs.

describe("the n8n nodes' secret key check", () => {
	const nsec = nip19.nsecEncode(generateKeypair().secretKey);
	const escaped = [...nsec].map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");

	it("sees a key written as %xx escapes", () => {
		expect(holdsSecretKey(escaped)).toBe(true);
		expect(shown(`https://example.com/?k=${escaped}`)).toBe("(a value with a secret key, not shown)");
	});

	it("leaves ordinary text as it is", () => {
		expect(shown("invoice.review%20now")).toBe("invoice.review%20now");
	});
});
