import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { getPublicKey, nip44 } from "nostr-tools";

/**
 * Hybrid post-quantum seal key (NOS-31): ML-KEM-768 (FIPS 203) combined with
 * the NIP-44 v2 conversation key, so a seal stays confidential unless BOTH
 * secp256k1 ECDH and ML-KEM-768 are broken.
 *
 * Library code only: nothing here is wired into sealing, unsealing or the
 * Agent Card yet.
 *
 *   sender:    (ct, ss) = ML-KEM-768.Encaps(recipient's encapsulation key)
 *   both:      k = HKDF-SHA256(
 *                    ikm  = nip44ConversationKey (32) || ss (32),
 *                    salt = UTF-8 "agx-hybrid-v1" (13 bytes),
 *                    info = ct (1088) || senderPubkey (32) || recipientPubkey (32),
 *                    L    = 32)
 *   recipient: ss = ML-KEM-768.Decaps(ct, own decapsulation key), same k
 *
 * `nip44ConversationKey` is NIP-44 v2's `get_conversation_key` (HKDF-extract of
 * the secp256k1 ECDH x-coordinate, salt "nip44-v2"). The pubkeys enter `info`
 * as their raw 32-byte x-only form (hex-decoded), sender first. Every field is
 * fixed-length, so the concatenations need no separators. `k` replaces the
 * plain conversation key as the NIP-44 v2 `conversation_key` for the seal.
 *
 * Why each input is there: the NIP-44 key and `ss` are the two secrets (either
 * alone is not enough). `ct` binds the key to this one encapsulation. The two
 * pubkeys bind the direction and the parties: the NIP-44 key is symmetric
 * (conv(a, B) == conv(b, A)), so without them a seal from A to B and one from
 * B to A under the same `ct` would share a key.
 *
 * The ML-KEM key pair is its own randomness, never derived from the nsec: a
 * quantum attacker who recovers the nsec from its public key must not get the
 * ML-KEM secret with it.
 */

/** FIPS 203 Table 3, ML-KEM-768 encapsulation key. */
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
/** FIPS 203 Table 3, ML-KEM-768 decapsulation key. */
export const MLKEM768_SECRET_KEY_BYTES = 2400;
/** FIPS 203 Table 3, ML-KEM-768 ciphertext. */
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
/** HKDF salt of the hybrid KDF, as UTF-8. The `v1` names this exact KDF. */
export const HYBRID_KDF_SALT = "agx-hybrid-v1";

const KEY_BYTES = 32;
const HEX64 = /^[0-9a-f]{64}$/;

export type HybridInputField =
	| "senderSecret"
	| "recipientSecret"
	| "senderPubkey"
	| "recipientPubkey"
	| "recipientMlKemPublicKey"
	| "recipientMlKemSecretKey"
	| "ct"
	| "nip44ConversationKey"
	| "sharedSecret";

/**
 * Thrown when an input to the hybrid functions is the wrong type, the wrong
 * length, or fails a FIPS 203 / secp256k1 validity check. The message names the
 * field only; it never carries the underlying library's error text.
 *
 * Not thrown for a ciphertext that is well-formed but wrong: ML-KEM decapsulation
 * then returns an unrelated key (implicit rejection), and the failure shows up as
 * a NIP-44 MAC error when the seal is opened.
 */
export class AgxHybridInputError extends Error {
	readonly field: HybridInputField;
	constructor(field: HybridInputField, problem: string) {
		super(`hybrid seal key: ${field} ${problem}`);
		this.name = "AgxHybridInputError";
		this.field = field;
	}
}

function isBytes(value: unknown): value is Uint8Array {
	return (
		value instanceof Uint8Array ||
		(ArrayBuffer.isView(value) && value.constructor.name === "Uint8Array")
	);
}

function checkBytes(
	value: unknown,
	length: number,
	field: HybridInputField,
): Uint8Array {
	if (!isBytes(value)) {
		throw new AgxHybridInputError(field, "must be a Uint8Array");
	}
	if (value.length !== length) {
		throw new AgxHybridInputError(field, `must be ${length} bytes`);
	}
	return value;
}

function checkPubkeyHex(value: unknown, field: HybridInputField): string {
	if (typeof value !== "string" || !HEX64.test(value)) {
		throw new AgxHybridInputError(field, "must be 64 lowercase hex characters");
	}
	return value;
}

/** Own pubkey of a 32-byte secp256k1 secret; typed error if it is no valid scalar. */
function pubkeyOf(secret: unknown, field: HybridInputField): string {
	const bytes = checkBytes(secret, KEY_BYTES, field);
	try {
		return getPublicKey(bytes);
	} catch {
		throw new AgxHybridInputError(field, "is not a valid secp256k1 secret key");
	}
}

/** NIP-44 v2 conversation key; typed error if the peer is not on the curve. */
function nip44Key(
	secret: Uint8Array,
	peerPubkey: string,
	field: HybridInputField,
): Uint8Array {
	try {
		return nip44.getConversationKey(secret, peerPubkey);
	} catch {
		throw new AgxHybridInputError(field, "is not a valid secp256k1 public key");
	}
}

/**
 * A fresh ML-KEM-768 key pair from the system CSPRNG. Takes no input on
 * purpose: it must not be derivable from the Nostr secret key.
 */
export function generateMlKemKeyPair(): {
	publicKey: Uint8Array;
	secretKey: Uint8Array;
} {
	const { publicKey, secretKey } = ml_kem768.keygen();
	return { publicKey, secretKey };
}

/**
 * The hybrid KDF itself (see the module comment for the exact encoding).
 * Exported for the known-answer test and for part B; callers normally use
 * {@link hybridEncapsulate} / {@link hybridDecapsulate}.
 */
export function deriveHybridConversationKey(params: {
	nip44ConversationKey: Uint8Array;
	sharedSecret: Uint8Array;
	ct: Uint8Array;
	senderPubkey: string;
	recipientPubkey: string;
}): Uint8Array {
	const convKey = checkBytes(
		params.nip44ConversationKey,
		KEY_BYTES,
		"nip44ConversationKey",
	);
	const ss = checkBytes(params.sharedSecret, KEY_BYTES, "sharedSecret");
	const ct = checkBytes(params.ct, MLKEM768_CIPHERTEXT_BYTES, "ct");
	const sender = hexToBytes(checkPubkeyHex(params.senderPubkey, "senderPubkey"));
	const recipient = hexToBytes(
		checkPubkeyHex(params.recipientPubkey, "recipientPubkey"),
	);
	const ikm = concatBytes(convKey, ss);
	try {
		return hkdf(
			sha256,
			ikm,
			utf8ToBytes(HYBRID_KDF_SALT),
			concatBytes(ct, sender, recipient),
			KEY_BYTES,
		);
	} finally {
		ikm.fill(0);
	}
}

/**
 * Sender side: encapsulate to the recipient's ML-KEM-768 key and derive the
 * 32-byte key to use as the seal's NIP-44 v2 conversation key. `ct` (1088
 * bytes) must travel with the seal.
 */
export function hybridEncapsulate(params: {
	senderSecret: Uint8Array;
	recipientPubkey: string;
	recipientMlKemPublicKey: Uint8Array;
}): { conversationKey: Uint8Array; ct: Uint8Array } {
	const senderPubkey = pubkeyOf(params.senderSecret, "senderSecret");
	const recipientPubkey = checkPubkeyHex(
		params.recipientPubkey,
		"recipientPubkey",
	);
	const ek = checkBytes(
		params.recipientMlKemPublicKey,
		MLKEM768_PUBLIC_KEY_BYTES,
		"recipientMlKemPublicKey",
	);
	const convKey = nip44Key(params.senderSecret, recipientPubkey, "recipientPubkey");
	let encapsulated: { cipherText: Uint8Array; sharedSecret: Uint8Array };
	try {
		// FIPS 203 §7.2 type and modulus checks happen inside.
		encapsulated = ml_kem768.encapsulate(ek);
	} catch {
		convKey.fill(0);
		throw new AgxHybridInputError(
			"recipientMlKemPublicKey",
			"is not a valid ML-KEM-768 encapsulation key",
		);
	}
	const { cipherText: ct, sharedSecret: ss } = encapsulated;
	try {
		const conversationKey = deriveHybridConversationKey({
			nip44ConversationKey: convKey,
			sharedSecret: ss,
			ct,
			senderPubkey,
			recipientPubkey,
		});
		return { conversationKey, ct };
	} finally {
		convKey.fill(0);
		ss.fill(0);
	}
}

/**
 * Recipient side: decapsulate `ct` with the own ML-KEM-768 secret key and
 * recompute the sender's key. A wrong-but-well-formed `ct`, ML-KEM key or
 * sender gives a different key (no throw here); opening the seal with it then
 * fails NIP-44's MAC check.
 */
export function hybridDecapsulate(params: {
	recipientSecret: Uint8Array;
	senderPubkey: string;
	recipientMlKemSecretKey: Uint8Array;
	ct: Uint8Array;
}): Uint8Array {
	const recipientPubkey = pubkeyOf(params.recipientSecret, "recipientSecret");
	const senderPubkey = checkPubkeyHex(params.senderPubkey, "senderPubkey");
	const dk = checkBytes(
		params.recipientMlKemSecretKey,
		MLKEM768_SECRET_KEY_BYTES,
		"recipientMlKemSecretKey",
	);
	const ct = checkBytes(params.ct, MLKEM768_CIPHERTEXT_BYTES, "ct");
	const convKey = nip44Key(params.recipientSecret, senderPubkey, "senderPubkey");
	let ss: Uint8Array;
	try {
		// FIPS 203 §7.3 type and hash checks happen inside; a bad ct is
		// implicitly rejected (pseudo-random ss, no throw), in constant time.
		ss = ml_kem768.decapsulate(ct, dk);
	} catch {
		convKey.fill(0);
		throw new AgxHybridInputError(
			"recipientMlKemSecretKey",
			"is not a valid ML-KEM-768 decapsulation key",
		);
	}
	try {
		return deriveHybridConversationKey({
			nip44ConversationKey: convKey,
			sharedSecret: ss,
			ct,
			senderPubkey,
			recipientPubkey,
		});
	} finally {
		convKey.fill(0);
		ss.fill(0);
	}
}
