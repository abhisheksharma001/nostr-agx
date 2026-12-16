import { describe, expect, it } from "vitest";
import { generateMlKemKeyPair, mlKemPublicKeyFromSecretKey } from "./hybrid";

// Review nit R7: the public half handed out for the Agent Card is a copy, so a
// caller that changes it cannot change the secret key it came from.

describe("mlKemPublicKeyFromSecretKey", () => {
	it("returns the encapsulation key as a copy, not a view into the secret key", () => {
		const { publicKey, secretKey } = generateMlKemKeyPair();
		const before = secretKey.slice();
		const ek = mlKemPublicKeyFromSecretKey(secretKey);
		expect(ek).toEqual(publicKey);
		ek.fill(0);
		expect(secretKey).toEqual(before);
		expect(ek.buffer).not.toBe(secretKey.buffer);
	});
});
