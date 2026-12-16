import { describe, expect, it } from "vitest";
import {
	AgxEncryptionDowngradeError,
	AgxNoCommonEncryptionError,
	allowedAfterHybridSeen,
	chooseEncryption,
	HYBRID_ENCRYPTION,
	SUPPORTED_ENCRYPTION,
	supportedEncryption,
} from "./encryption";

// NOS-31 part B: `nip44+mlkem768` is offered only by a sender that has hybrid
// turned on, and a sender that has once seen a peer advertise it does not fall
// back to `nip44` for that peer unless the peer withdrew it in a NEWER card.

describe("the sender's list with hybrid on or off", () => {
	it("is the plain list when hybrid is off", () => {
		expect([...supportedEncryption(false)]).toEqual([...SUPPORTED_ENCRYPTION]);
	});

	it("puts nip44+mlkem768 first when hybrid is on", () => {
		expect([...supportedEncryption(true)]).toEqual([HYBRID_ENCRYPTION, "nip44"]);
	});

	it("names the scheme exactly", () => {
		expect(HYBRID_ENCRYPTION).toBe("nip44+mlkem768");
	});

	it("picks hybrid for a hybrid peer only when the sender has it on", () => {
		const peer = [HYBRID_ENCRYPTION, "nip44"];
		expect(chooseEncryption(peer, supportedEncryption(true))).toBe(HYBRID_ENCRYPTION);
		expect(chooseEncryption(peer, supportedEncryption(false))).toBe("nip44");
	});
});

describe("allowedAfterHybridSeen: no silent downgrade", () => {
	const SEEN_AT = 1_000;

	it("allows anything for a peer never seen with hybrid", () => {
		expect(allowedAfterHybridSeen("nip44", undefined, null)).toBe(true);
	});

	it("allows hybrid itself", () => {
		expect(allowedAfterHybridSeen(HYBRID_ENCRYPTION, SEEN_AT, SEEN_AT)).toBe(true);
	});

	it("refuses nip44 when the card is gone (withheld, or no relay answered)", () => {
		expect(allowedAfterHybridSeen("nip44", SEEN_AT, null)).toBe(false);
	});

	it("refuses nip44 for an older card (a rollback)", () => {
		expect(allowedAfterHybridSeen("nip44", SEEN_AT, SEEN_AT - 1)).toBe(false);
	});

	it("refuses nip44 for the same card", () => {
		expect(allowedAfterHybridSeen("nip44", SEEN_AT, SEEN_AT)).toBe(false);
	});

	it("allows nip44 for a newer signed card that withdrew hybrid", () => {
		expect(allowedAfterHybridSeen("nip44", SEEN_AT, SEEN_AT + 1)).toBe(true);
	});
});

describe("the downgrade refusal", () => {
	it("is a kind of no-common-scheme refusal, so callers already handle it", () => {
		const err = new AgxEncryptionDowngradeError(supportedEncryption(true));
		expect(err).toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(err.name).toBe("AgxEncryptionDowngradeError");
	});

	it("says what happened and that nothing was sent, in fixed words", () => {
		const err = new AgxEncryptionDowngradeError(supportedEncryption(true));
		expect(err.message).toMatch(/nip44\+mlkem768/);
		expect(err.message).toMatch(/Nothing was sent/);
	});
});

describe("AgxEncryptionRecordUnavailableError (fix round 2, review m-d)", () => {
	it("is a no-common-encryption refusal in fixed words", async () => {
		const { AgxEncryptionRecordUnavailableError, AgxNoCommonEncryptionError } = await import(
			"./encryption"
		);
		const err = new AgxEncryptionRecordUnavailableError(["nip44+mlkem768", "nip44"]);
		expect(err).toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(err.name).toBe("AgxEncryptionRecordUnavailableError");
		expect(err.message).toMatch(/nip44\+mlkem768/);
		expect(err.message).toMatch(/Nothing was sent\.$/);
	});
});
