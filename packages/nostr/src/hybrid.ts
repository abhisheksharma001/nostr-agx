import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import {
	concatBytes,
	hexToBytes,
	randomBytes,
	utf8ToBytes,
} from "@noble/hashes/utils.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { nip44 } from "nostr-tools";

/**
 * Hybrid post-quantum seal (NOS-31), the post-quantum layer of the
 * `nip44+mlkem768` scheme.
 *
 * Layout C (see "Hybrid post-quantum seal" in SPEC.md): the kind-13 seal's
 * content IS the payload this module produces, signed by the sender through
 * its {@link AgxSigner}; the gift wrap around the seal is today's NIP-44 v2
 * under a fresh one-time key, and that wrap layer is the classical half.
 * Reading the rumor off the network needs both broken: secp256k1 (the wrap)
 * and ML-KEM-768 (this layer). This module never sees the nsec or a NIP-44
 * conversation key, so remote signers (NIP-07 / NIP-46) keep working; the
 * signer only signs the seal.
 *
 *   sending: seal.content = sealInner({ ..., plaintext: rumor JSON })
 *   opening: rumor JSON   = openInner({ senderPubkey: VERIFIED seal.pubkey, ..., payload: seal.content })
 *
 * A seal outside its wrap (a log, a disk, a memory dump) is protected by
 * ML-KEM-768 alone.
 *
 * Payload:
 *
 *   "agx-hybrid-nip44-mlkem768-v1" ":" base64(ct) ":" NIP-44 v2 payload
 *
 * base64 is RFC 4648 standard alphabet with padding (ct: exactly 1452 chars);
 * the NIP-44 part is `nip44.encrypt(plaintext, k_pq)`, where
 *
 *   (ct, ss) = ML-KEM-768.Encaps(recipient ek)
 *   k_pq     = HKDF-SHA256(ikm  = ss (32),
 *                          salt = UTF-8 "agx-hybrid-nip44-mlkem768-v1",
 *                          info = ct (1088) || SHA3-256(ek) (32)
 *                                 || senderPubkey (32) || recipientPubkey (32),
 *                          L    = 32)
 *
 * Pubkeys are the raw 32-byte x-only keys (hex-decoded), sender first: they
 * bind the parties and the direction. SHA3-256(ek) is FIPS 203's H(ek); the
 * recipient reads it from its own dk at [2336, 2368) (dk = dkPKE || ek || H(ek)
 * || z, k = 3), which decapsulation's hash check has just validated. Every
 * field is fixed-length, so no separators are needed.
 *
 * The ML-KEM key pair is its own randomness, never derived from the nsec.
 * This is unaudited pure JavaScript (noble); see the notes on constant time
 * below.
 */

/** FIPS 203 Table 3, ML-KEM-768 encapsulation key. */
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
/** FIPS 203 Table 3, ML-KEM-768 decapsulation key. */
export const MLKEM768_SECRET_KEY_BYTES = 2400;
/** FIPS 203 Table 3, ML-KEM-768 ciphertext. */
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
/** Names the scheme: the inner payload's prefix and the HKDF salt. */
export const HYBRID_SCHEME = "agx-hybrid-nip44-mlkem768-v1";

const KEY_BYTES = 32;
/** Where H(ek) sits in an ML-KEM-768 dk: [768k + 32, 768k + 64) with k = 3. */
const DK_EK_HASH_START = 2336;
const DK_EK_HASH_END = 2368;
/** base64 length of a 1088-byte ct, with padding. */
const CT_BASE64_CHARS = 4 * Math.ceil(MLKEM768_CIPHERTEXT_BYTES / 3);
const PREFIX = `${HYBRID_SCHEME}:`;
const HEX64 = /^[0-9a-f]{64}$/;
/** Where ek sits in an ML-KEM-768 dk: [384k, 768k + 32) with k = 3. */
const DK_EK_START = 1152;

/** Bytes a payload carries in front of its NIP-44 part: `<scheme>:<base64 ct>:`
 * (28 + 1 + 1452 + 1 = 1,482). All ASCII, so characters are bytes. */
export const HYBRID_PREFIX_BYTES = PREFIX.length + CT_BASE64_CHARS + 1;

/**
 * The rumor tag a hybrid sender carries its own ML-KEM-768 encapsulation key
 * in: `["agx-mlkem768", <canonical padded base64 of the 1,184-byte ek>]`. Only
 * in rumors sealed with `nip44+mlkem768`, so the key is encrypted and bound to
 * the seal's verified signer (NOS-31 review N1).
 */
export const MLKEM_KEY_TAG = "agx-mlkem768";

/** base64 (RFC 4648, padded) length of a 1,184-byte ML-KEM-768 ek. */
const EK_BASE64_CHARS = 4 * Math.ceil(MLKEM768_PUBLIC_KEY_BYTES / 3);

/** FIPS 203 Table 2: q, the ML-KEM modulus. */
const MLKEM_Q = 3329;

/**
 * FIPS 203 section 7.2, the encapsulation key check: the type check (exactly
 * 1,184 bytes) and the modulus check (ByteEncode12(ByteDecode12(ek[0:1152]))
 * == ek[0:1152], that is: every 12-bit coefficient is below q).
 */
export function isValidMlKem768PublicKey(ek: unknown): ek is Uint8Array {
	if (!(ek instanceof Uint8Array) || ek.length !== MLKEM768_PUBLIC_KEY_BYTES) {
		return false;
	}
	for (let i = 0; i < DK_EK_START; i += 3) {
		const b0 = ek[i] as number;
		const b1 = ek[i + 1] as number;
		const b2 = ek[i + 2] as number;
		if ((b0 | ((b1 & 0x0f) << 8)) >= MLKEM_Q || ((b1 >> 4) | (b2 << 4)) >= MLKEM_Q) {
			return false;
		}
	}
	return true;
}

/** The canonical padded base64 of an ek, as carried in {@link MLKEM_KEY_TAG}. */
export function mlKemPublicKeyToBase64(ek: Uint8Array): string {
	return bytesToBase64(ek);
}

/**
 * A peer's ML-KEM-768 ek from its text form, or null. The same rules as a
 * card's key, plus the section 7.2 check up front so an invalid key is never
 * kept: the length is checked before anything is decoded, then canonical
 * padded base64 of exactly 1,184 bytes, then {@link isValidMlKem768PublicKey}.
 */
export function parseMlKemPublicKeyBase64(text: unknown): Uint8Array | null {
	if (typeof text !== "string" || text.length !== EK_BASE64_CHARS) {
		return null;
	}
	const ek = base64ToBytes(text, MLKEM768_PUBLIC_KEY_BYTES);
	return ek && isValidMlKem768PublicKey(ek) ? ek : null;
}

/** The family every AGX hybrid seal starts with, whatever its version. */
const HYBRID_FAMILY = "agx-hybrid-";

/** True when `content` is meant to be a hybrid payload: it names an AGX hybrid
 * scheme (this version or a later one, so a later version reads as "a scheme
 * this agent cannot open", not as junk). A NIP-44 v2 payload is plain base64
 * and can never start this way. Says nothing about whether it opens: only
 * this version's payload can. */
export function isHybridPayload(content: unknown): boolean {
	return typeof content === "string" && content.startsWith(HYBRID_FAMILY);
}

/**
 * The encapsulation key (public half, 1,184 bytes) inside an ML-KEM-768
 * decapsulation key, after the FIPS 203 §7.3 checks a dk must pass before
 * use: the length, and the hash check H(dk[1152:2336]) == dk[2336:2368].
 * Throws {@link AgxHybridInputError} for a dk that fails either. Returns a
 * copy, so the caller can never write into the secret key through it.
 */
export function mlKemPublicKeyFromSecretKey(secretKey: Uint8Array): Uint8Array {
	const dk = checkBytes(
		secretKey,
		MLKEM768_SECRET_KEY_BYTES,
		"recipientMlKemSecretKey",
	);
	const ek = dk.subarray(DK_EK_START, DK_EK_HASH_START);
	const stored = dk.subarray(DK_EK_HASH_START, DK_EK_HASH_END);
	const hash = sha3_256(ek);
	let diff = 0;
	for (let i = 0; i < KEY_BYTES; i++) {
		diff |= hash[i] ^ stored[i];
	}
	if (diff !== 0) {
		throw new AgxHybridInputError(
			"recipientMlKemSecretKey",
			"is not a valid ML-KEM-768 decapsulation key",
		);
	}
	return ek.slice();
}

export type HybridInputField =
	| "senderPubkey"
	| "recipientPubkey"
	| "recipientMlKemPublicKey"
	| "recipientMlKemSecretKey"
	| "plaintext"
	| "sharedSecret"
	| "ct"
	| "ekHash";

/**
 * A caller-supplied input (own keys, pubkeys, plaintext) is the wrong type, the
 * wrong length, or fails a FIPS 203 check. The message names the field only;
 * it never carries the underlying library's error text.
 */
export class AgxHybridInputError extends Error {
	readonly field: HybridInputField;
	constructor(field: HybridInputField, problem: string) {
		super(`hybrid seal: ${field} ${problem}`);
		this.name = "AgxHybridInputError";
		this.field = field;
	}
}

/**
 * An inner payload did not open: malformed, wrong scheme, wrong ct, wrong key,
 * wrong parties, or a failed NIP-44 MAC. One message for all of them, so the
 * sender of a payload learns nothing about which check failed.
 */
export class AgxHybridOpenError extends Error {
	constructor() {
		super("hybrid seal: inner payload did not open");
		this.name = "AgxHybridOpenError";
	}
}

/** Exactly a Uint8Array (a Node Buffer is one); no other typed-array views. */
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

/** The KDF (see the module comment). Inputs are re-checked here as well. */
function hybridKdf(params: {
	sharedSecret: Uint8Array;
	ct: Uint8Array;
	ekHash: Uint8Array;
	senderPubkey: string;
	recipientPubkey: string;
}): Uint8Array {
	const ss = checkBytes(params.sharedSecret, KEY_BYTES, "sharedSecret");
	const ct = checkBytes(params.ct, MLKEM768_CIPHERTEXT_BYTES, "ct");
	const ekHash = checkBytes(params.ekHash, KEY_BYTES, "ekHash");
	const sender = hexToBytes(checkPubkeyHex(params.senderPubkey, "senderPubkey"));
	const recipient = hexToBytes(
		checkPubkeyHex(params.recipientPubkey, "recipientPubkey"),
	);
	return hkdf(
		sha256,
		ss,
		utf8ToBytes(HYBRID_SCHEME),
		concatBytes(ct, ekHash, sender, recipient),
		KEY_BYTES,
	);
}

/** Test seam for the KDF known answer. Not part of the API. */
export function __hybridKdfForTests(params: {
	sharedSecret: Uint8Array;
	ct: Uint8Array;
	ekHash: Uint8Array;
	senderPubkey: string;
	recipientPubkey: string;
}): Uint8Array {
	return hybridKdf(params);
}

/** Recipient side: decapsulate and derive k_pq. Never throws because of `ct`'s
 * content (ML-KEM implicit rejection gives an unrelated key instead). */
function openInnerKey(params: {
	senderPubkey: string;
	recipientPubkey: string;
	recipientMlKemSecretKey: Uint8Array;
	ct: Uint8Array;
}): Uint8Array {
	const dk = params.recipientMlKemSecretKey;
	let ss: Uint8Array;
	try {
		// FIPS 203 §7.3: noble re-checks the lengths and runs the hash check
		// H(dk[1152:2336]) == dk[2336:2368]; with the lengths already checked by
		// the caller, a throw here can only be a bad dk. A ct it did not issue is
		// implicitly rejected (pseudo-random ss, no throw); noble makes no
		// constant-time claim for that, or for anything else.
		ss = ml_kem768.decapsulate(params.ct, dk);
	} catch {
		throw new AgxHybridInputError(
			"recipientMlKemSecretKey",
			"is not a valid ML-KEM-768 decapsulation key",
		);
	}
	try {
		return hybridKdf({
			sharedSecret: ss,
			ct: params.ct,
			ekHash: dk.subarray(DK_EK_HASH_START, DK_EK_HASH_END),
			senderPubkey: params.senderPubkey,
			recipientPubkey: params.recipientPubkey,
		});
	} finally {
		ss.fill(0);
	}
}

/** Test seam: the recipient's k_pq for a given ct, so implicit rejection can be
 * checked without the NIP-44 layer. Not part of the API. */
export function __openInnerKeyForTests(params: {
	senderPubkey: string;
	recipientPubkey: string;
	recipientMlKemSecretKey: Uint8Array;
	ct: Uint8Array;
}): Uint8Array {
	checkPubkeyHex(params.senderPubkey, "senderPubkey");
	checkPubkeyHex(params.recipientPubkey, "recipientPubkey");
	checkBytes(params.recipientMlKemSecretKey, MLKEM768_SECRET_KEY_BYTES, "recipientMlKemSecretKey");
	checkBytes(params.ct, MLKEM768_CIPHERTEXT_BYTES, "ct");
	return openInnerKey(params);
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary);
}

/** Canonical base64 of exactly `length` bytes, or null. */
function base64ToBytes(text: string, length: number): Uint8Array | null {
	let binary: string;
	try {
		binary = atob(text);
	} catch {
		return null;
	}
	if (binary.length !== length) {
		return null;
	}
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	// atob tolerates missing padding and non-zero trailing bits; re-encoding
	// rejects both, so every ct has exactly one accepted spelling.
	return bytesToBase64(bytes) === text ? bytes : null;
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
 * Sender side: encrypt `plaintext` (the rumor JSON) under a fresh ML-KEM-768
 * encapsulation to the recipient's `ek`, and return the inner payload string
 * for the signer's NIP-44 layer. `senderPubkey` is the signer's own pubkey.
 */
export function sealInner(params: {
	senderPubkey: string;
	recipientPubkey: string;
	recipientMlKemPublicKey: Uint8Array;
	plaintext: string;
}): string {
	const senderPubkey = checkPubkeyHex(params.senderPubkey, "senderPubkey");
	const recipientPubkey = checkPubkeyHex(
		params.recipientPubkey,
		"recipientPubkey",
	);
	const ek = checkBytes(
		params.recipientMlKemPublicKey,
		MLKEM768_PUBLIC_KEY_BYTES,
		"recipientMlKemPublicKey",
	);
	if (typeof params.plaintext !== "string") {
		throw new AgxHybridInputError("plaintext", "must be a string");
	}
	// FIPS 203 Encaps randomness, drawn here rather than inside noble's call, so
	// a failing CSPRNG surfaces as itself and not as "bad recipient key".
	const m = randomBytes(32);
	let encapsulated: { cipherText: Uint8Array; sharedSecret: Uint8Array };
	try {
		// FIPS 203 §7.2 type and modulus checks happen inside; with `m` supplied
		// and its length fixed, a throw here can only be a bad ek.
		encapsulated = ml_kem768.encapsulate(ek, m);
	} catch {
		throw new AgxHybridInputError(
			"recipientMlKemPublicKey",
			"is not a valid ML-KEM-768 encapsulation key",
		);
	} finally {
		m.fill(0);
	}
	const { cipherText: ct, sharedSecret: ss } = encapsulated;
	let key: Uint8Array | undefined;
	try {
		key = hybridKdf({
			sharedSecret: ss,
			ct,
			ekHash: sha3_256(ek),
			senderPubkey,
			recipientPubkey,
		});
		return `${PREFIX}${bytesToBase64(ct)}:${nip44.encrypt(params.plaintext, key)}`;
	} finally {
		ss.fill(0);
		key?.fill(0);
	}
}

/**
 * Recipient side: open an inner payload from `senderPubkey` (the VERIFIED seal
 * signer) to `recipientPubkey` (our own pubkey) with our ML-KEM-768 secret key.
 *
 * Throws {@link AgxHybridInputError} for our own bad inputs and
 * {@link AgxHybridOpenError} for anything wrong with the payload.
 */
export function openInner(params: {
	senderPubkey: string;
	recipientPubkey: string;
	recipientMlKemSecretKey: Uint8Array;
	payload: string;
}): string {
	const senderPubkey = checkPubkeyHex(params.senderPubkey, "senderPubkey");
	const recipientPubkey = checkPubkeyHex(
		params.recipientPubkey,
		"recipientPubkey",
	);
	const dk = checkBytes(
		params.recipientMlKemSecretKey,
		MLKEM768_SECRET_KEY_BYTES,
		"recipientMlKemSecretKey",
	);
	const payload = params.payload;
	const sep = PREFIX.length + CT_BASE64_CHARS;
	if (
		typeof payload !== "string" ||
		!payload.startsWith(PREFIX) ||
		payload[sep] !== ":"
	) {
		throw new AgxHybridOpenError();
	}
	const ct = base64ToBytes(
		payload.slice(PREFIX.length, sep),
		MLKEM768_CIPHERTEXT_BYTES,
	);
	if (!ct) {
		throw new AgxHybridOpenError();
	}
	const key = openInnerKey({
		senderPubkey,
		recipientPubkey,
		recipientMlKemSecretKey: dk,
		ct,
	});
	try {
		return nip44.decrypt(payload.slice(sep + 1), key);
	} catch {
		throw new AgxHybridOpenError();
	} finally {
		key.fill(0);
	}
}
