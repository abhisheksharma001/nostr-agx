import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
	type AgxSigner,
	bytesToHex,
	generateKeypair,
	generateMlKemKeyPair,
	HYBRID_ENCRYPTION,
	hexToBytes,
	localSigner,
	MAX_EXPIRATION_SEC,
	MLKEM768_SECRET_KEY_BYTES,
	mlKemPublicKeyFromSecretKey,
	publicKeyFromSecret,
	toNpub,
} from "@nostr-agx/nostr";
import { nip19 } from "nostr-tools";
import { z } from "zod";
import { AgxCliError, configError, EXIT, usageError } from "./errors.js";
import {
	identityPath,
	isTooPermissive,
	mlKemKeyPath,
	writePrivateJson,
} from "./paths.js";

/**
 * The agent's secp256k1 identity. Stored as hex — that is the form every call
 * site wants, and it keeps the file diffable; `agx identity export --nsec`
 * produces the portable NIP-19 form on demand. `@nostr-agx/core`/`@nostr-agx/nostr`
 * deliberately expose no nsec codec, so `nostr-tools`' `nip19` is used directly.
 */

const identityFileSchema = z.object({
	version: z.literal(1),
	secretKeyHex: z.string().length(64),
	publicKey: z.string().length(64),
	npub: z.string(),
	createdAt: z.string(),
	source: z.enum(["generated", "imported"]),
});

export type IdentityFile = z.infer<typeof identityFileSchema>;

export interface Identity {
	/** Everything that signs or decrypts goes through this; the raw key stays in
	 * the identity file and is only read back out by `agx identity export`. */
	signer: AgxSigner;
	publicKey: string;
	npub: string;
	/** The ML-KEM-768 secret key, only when this profile has hybrid
	 * (`nip44+mlkem768`) turned on. */
	mlKemSecretKey?: Uint8Array;
	/** ML-KEM keys this one replaced, newest first, still kept to open wraps
	 * sealed to them. Never advertised. */
	mlKemRetiredSecretKeys?: Uint8Array[];
}

/**
 * The ML-KEM-768 key that turns hybrid on for a profile, kept next to the
 * identity with the same protection (0600 file, 0700 folder, atomic write,
 * refused when other users can read it). Not part of `agx identity export`:
 * a profile moved to another machine has hybrid off until `agx identity
 * hybrid-key` is run there (and its peers see the new key).
 *
 * Stored as the full 2,400-byte FIPS 203 decapsulation key, base64 (3,200
 * characters), not the 64-byte seed (d, z). Both are allowed by FIPS 203
 * (§3.3 and §7.1: the seed "can be stored for later expansion" and "shall be
 * treated with the same safeguards as a decapsulation key"). The full key is
 * chosen because it checks itself on load (the §7.3 hash check, which the seed
 * cannot give) and because `@nostr-agx/nostr` keeps key generation free of any
 * seed input, so no code path can rebuild an ML-KEM key from caller bytes.
 * Never derived from the Nostr secret key.
 *
 * Replacing the key (`agx identity hybrid-key rotate`, or `--force`) keeps the
 * old one in `retired`, newest first: at most {@link MLKEM_RETIRED_MAX}, each for
 * {@link MLKEM_RETIRED_KEEP_SEC} after it was replaced. That is the longest a
 * gift wrap may live (`MAX_EXPIRATION_SEC`), so by then every wrap sealed to
 * it has expired. A retired key only opens; it is never advertised.
 * `agx identity hybrid-key revoke` destroys a key sooner: one retired key by
 * fingerprint, or the current key (a new one is made and the old one is not
 * kept), at the price that what was sealed to it can no longer be opened.
 */
const KEY_CHARS = 4 * Math.ceil(MLKEM768_SECRET_KEY_BYTES / 3);
export const MLKEM_RETIRED_MAX = 3;
export const MLKEM_RETIRED_KEEP_SEC = MAX_EXPIRATION_SEC;

const isoTime = z.string().refine((t) => !Number.isNaN(Date.parse(t)));

const mlKemKeyFileSchema = z.object({
	version: z.literal(1),
	scheme: z.literal(HYBRID_ENCRYPTION),
	secretKey: z.string().length(KEY_CHARS),
	createdAt: z.string(),
	retired: z
		.array(z.object({ secretKey: z.string().length(KEY_CHARS), retiredAt: isoTime }))
		.max(MLKEM_RETIRED_MAX)
		.optional(),
});

export type MlKemKeyFile = z.infer<typeof mlKemKeyFileSchema>;
type RetiredEntry = NonNullable<MlKemKeyFile["retired"]>[number];

/** The retired entries still inside their keep window. */
function liveRetired(retired: MlKemKeyFile["retired"], nowMs = Date.now()): RetiredEntry[] {
	return (retired ?? []).filter(
		(r) => nowMs - Date.parse(r.retiredAt) < MLKEM_RETIRED_KEEP_SEC * 1000,
	);
}

/** A new key file; given the file it replaces, that file's key (and its own
 * retired keys still in their window) are kept as retired keys. */
export function createMlKemKeyFile(replacing?: MlKemKeyFile): MlKemKeyFile {
	const { secretKey } = generateMlKemKeyPair();
	const now = new Date().toISOString();
	const retired = replacing
		? [
				{ secretKey: replacing.secretKey, retiredAt: now },
				...liveRetired(replacing.retired),
			].slice(0, MLKEM_RETIRED_MAX)
		: [];
	return {
		version: 1,
		scheme: HYBRID_ENCRYPTION,
		secretKey: Buffer.from(secretKey).toString("base64"),
		createdAt: now,
		...(retired.length > 0 ? { retired } : {}),
	};
}

/** The fingerprints of the keys a new key file made from `replacing` does not
 * keep: the oldest retired key, when {@link MLKEM_RETIRED_MAX} are already kept.
 * A retired key past its window is not counted: nothing opens with it anyway. */
export function mlKemKeysDroppedBy(replacing: DecodedMlKemKeyFile): string[] {
	return [replacing.secretKey, ...replacing.retired].slice(MLKEM_RETIRED_MAX).map(mlKemFingerprint);
}

/** A key file for `agx identity hybrid-key revoke --current`: a new current key,
 * and the key it replaces destroyed, not kept as a retired key. The retired keys
 * already in `file` stay as they are. */
export function createMlKemKeyFileDestroying(file?: MlKemKeyFile): MlKemKeyFile {
	const fresh = createMlKemKeyFile();
	return file?.retired?.length ? { ...fresh, retired: file.retired } : fresh;
}

export function saveMlKemKey(profile: string, file: MlKemKeyFile): void {
	writePrivateJson(mlKemKeyPath(profile), file);
}

/** Save a first key for the profile, but never over a file that is already
 * there (see `onlyIfAbsent`). False when there was one: it was left as it was. */
export function createMlKemKey(profile: string, file: MlKemKeyFile): boolean {
	return writePrivateJson(mlKemKeyPath(profile), file, { onlyIfAbsent: true });
}

export function mlKemKeyExists(profile: string): boolean {
	return existsSync(mlKemKeyPath(profile));
}

export interface DecodedMlKemKeyFile {
	file: MlKemKeyFile;
	secretKey: Uint8Array;
	retired: Uint8Array[];
}

function invalidKeyFileError(path: string): AgxCliError {
	return configError(
		`${path} is not a valid agx ML-KEM key file.`,
		`Move it aside and make a new key (messages sealed to the old key can no longer be read): mv ${path} ${path}.bak && agx identity hybrid-key`,
	);
}

/** The key file's text, checked. Anything wrong with it is a configuration
 * error in fixed words that never quote the file. */
function decodeMlKemKeyFile(path: string, text: string): DecodedMlKemKeyFile {
	const invalid = () => invalidKeyFileError(path);
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw invalid();
	}
	const parsed = mlKemKeyFileSchema.safeParse(raw);
	if (!parsed.success) {
		throw invalid();
	}
	const decode = (key64: string): Uint8Array => {
		const key = new Uint8Array(Buffer.from(key64, "base64"));
		if (Buffer.from(key).toString("base64") !== key64) {
			throw invalid();
		}
		try {
			mlKemPublicKeyFromSecretKey(key);
		} catch {
			throw invalid();
		}
		return key;
	};
	return {
		file: parsed.data,
		secretKey: decode(parsed.data.secretKey),
		retired: liveRetired(parsed.data.retired).map((r) => decode(r.secretKey)),
	};
}

/** The profile's ML-KEM key file, checked: undefined when hybrid is off (no
 * file). A file that is too open, malformed, or holds a key that fails the
 * FIPS 203 check is a configuration error, in fixed words that never quote the
 * file. Returns the decoded current key and the retired keys still in their
 * window. */
export function readMlKemKeyFile(
	profile: string,
	options?: { allowInsecurePerms?: boolean },
): DecodedMlKemKeyFile | undefined {
	const path = mlKemKeyPath(profile);
	if (!existsSync(path)) {
		return undefined;
	}
	if (!options?.allowInsecurePerms && isTooPermissive(path)) {
		throw new AgxCliError(
			`${path} is readable by other users and holds your ML-KEM secret key.`,
			{ exitCode: EXIT.config, remediation: `chmod 600 ${path}\n  (or run: agx doctor --fix-perms)` },
		);
	}
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw invalidKeyFileError(path);
	}
	return decodeMlKemKeyFile(path, text);
}

/** What the key file was when a command read it, for `changeMlKemKeyFile`. */
export interface MlKemKeyFileState {
	/** "absent", "unreadable", or the SHA-256 of the exact bytes that were read. */
	digest: string;
	/** The checked contents. Undefined when the file is absent or broken. */
	read: DecodedMlKemKeyFile | undefined;
	/** True when the file is there but cannot be read or does not check out. */
	broken: boolean;
}

function keyFileDigest(path: string): { bytes?: Buffer; digest: string } {
	try {
		const bytes = readFileSync(path);
		return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
	} catch (error) {
		return { digest: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" };
	}
}

/** The key file as `agx identity hybrid-key rotate` and `revoke` need it: with
 * a digest of the exact bytes the answer came from, and a file that cannot be
 * read or does not check out reported as broken rather than thrown, so that the
 * caller says what to do about it. File permissions are not looked at: those
 * commands write the file again, which makes it private. */
export function inspectMlKemKeyFile(profile: string): MlKemKeyFileState {
	const path = mlKemKeyPath(profile);
	const { bytes, digest } = keyFileDigest(path);
	if (!bytes) {
		return { digest, read: undefined, broken: digest !== "absent" };
	}
	try {
		return { digest, read: decodeMlKemKeyFile(path, bytes.toString("utf8")), broken: false };
	} catch {
		return { digest, read: undefined, broken: true };
	}
}

/**
 * Change the key file as a read, a change and a write, without undoing a change
 * another run made in between. `plan` is given what was read and returns the
 * file to write and what the caller wants to report (or throws, to refuse).
 * Just before the rename the file is read again and compared with what `plan`
 * was given: when another run changed it, nothing is renamed, and `plan` is run
 * again on what is there now. When it changed a second time the command stops
 * (exit 3) and writes nothing. There is no lock, so a narrow window is left
 * between that last comparison and the rename: a change made inside it is still
 * overwritten.
 */
export function changeMlKemKeyFile<T>(
	profile: string,
	again: string,
	plan: (state: MlKemKeyFileState) => { file: MlKemKeyFile; result: T },
): T {
	const path = mlKemKeyPath(profile);
	for (let attempt = 0; attempt < 2; attempt++) {
		const state = inspectMlKemKeyFile(profile);
		const { file, result } = plan(state);
		const written = writePrivateJson(path, file, {
			beforeRename: () => keyFileDigest(path).digest === state.digest,
		});
		if (written) {
			return result;
		}
	}
	throw configError(
		"The ML-KEM key file changed while this ran, so nothing was written.",
		`Run it again:  ${again}`,
	);
}

/**
 * A key's short name for `agx identity hybrid-key list` and `revoke`: the first
 * 8 bytes (16 hex characters) of the SHA-256 of its public encapsulation key,
 * the same hash `hybrid-key` prints in full. It names the public half only, so
 * showing it never shows the secret key. The public half is read out of the
 * decapsulation key (dk = dkPKE || ek || H(ek) || z, FIPS 203 §6.1) by
 * `mlKemPublicKeyFromSecretKey`, which also runs the §7.3 hash check, so a key
 * that fails it throws.
 */
export function mlKemFingerprint(secretKey: Uint8Array): string {
	return createHash("sha256")
		.update(mlKemPublicKeyFromSecretKey(secretKey))
		.digest("hex")
		.slice(0, 16);
}

/** The fingerprint of a key as it is stored (base64), or null when it does not
 * pass the FIPS 203 check. */
export function storedMlKemFingerprint(secretKey: string): string | null {
	try {
		return mlKemFingerprint(new Uint8Array(Buffer.from(secretKey, "base64")));
	} catch {
		return null;
	}
}

export interface MlKemKeyListing {
	current: { fingerprint: string; createdAt: string };
	/** Newest first, as stored. Every retired key in the file: one past its
	 * window is no longer used to open anything but is still on disk. */
	retired: {
		/** Null for a key past its window that does not pass the FIPS 203 check. */
		fingerprint: string | null;
		retiredAt: string;
		expiresAt: string;
		expired: boolean;
	}[];
}

/** What `agx identity hybrid-key list` shows: undefined when hybrid is off (no
 * key file). Errors as {@link readMlKemKeyFile} does. Nothing secret in it. */
export function listMlKemKeys(profile: string, nowMs = Date.now()): MlKemKeyListing | undefined {
	const read = readMlKemKeyFile(profile);
	if (!read) {
		return undefined;
	}
	return {
		current: { fingerprint: mlKemFingerprint(read.secretKey), createdAt: read.file.createdAt },
		retired: (read.file.retired ?? []).map((r) => {
			const retiredMs = Date.parse(r.retiredAt);
			return {
				// Null only for an expired key: a live one was checked on read.
				fingerprint: storedMlKemFingerprint(r.secretKey),
				retiredAt: r.retiredAt,
				expiresAt: new Date(retiredMs + MLKEM_RETIRED_KEEP_SEC * 1000).toISOString(),
				expired: nowMs - retiredMs >= MLKEM_RETIRED_KEEP_SEC * 1000,
			};
		}),
	};
}

/** The key file without the retired key with this fingerprint; its other keys
 * exactly as they were. Undefined when no retired key has it. */
export function withoutRetiredMlKemKey(file: MlKemKeyFile, fingerprint: string): MlKemKeyFile | undefined {
	const kept = (file.retired ?? []).filter((r) => storedMlKemFingerprint(r.secretKey) !== fingerprint);
	if (kept.length === (file.retired ?? []).length) {
		return undefined;
	}
	const { retired: _dropped, ...rest } = file;
	return kept.length > 0 ? { ...rest, retired: kept } : rest;
}

/** The profile's current ML-KEM-768 secret key, or undefined when hybrid is
 * off. See {@link readMlKemKeyFile}. */
export function loadMlKemSecretKey(
	profile: string,
	options?: { allowInsecurePerms?: boolean },
): Uint8Array | undefined {
	return readMlKemKeyFile(profile, options)?.secretKey;
}

/**
 * After the profile's Nostr identity was replaced by another one: a profile
 * with hybrid on gets a fresh ML-KEM key, with no retired keys. Keeping the old
 * key would make the new npub advertise the same ML-KEM public key as the old
 * one, which links the two identities in public; and nothing sealed to the old
 * key is addressed to the new identity. True when a key was replaced.
 */
export function replaceMlKemKeyForNewIdentity(profile: string): boolean {
	if (!mlKemKeyExists(profile)) {
		return false;
	}
	saveMlKemKey(profile, createMlKemKeyFile());
	return true;
}

export function createIdentity(
	source: "generated" | "imported" = "generated",
): IdentityFile {
	const { secretKey, publicKey } = generateKeypair();
	return {
		version: 1,
		secretKeyHex: bytesToHex(secretKey),
		publicKey,
		npub: toNpub(publicKey),
		createdAt: new Date().toISOString(),
		source,
	};
}

export function identityFromSecret(
	secretKey: Uint8Array,
	source: "generated" | "imported",
): IdentityFile {
	let publicKey: string;
	try {
		publicKey = publicKeyFromSecret(secretKey);
	} catch {
		throw usageError(SECRET_IS_NOT_USABLE);
	}
	return {
		version: 1,
		secretKeyHex: bytesToHex(secretKey),
		publicKey,
		npub: toNpub(publicKey),
		createdAt: new Date().toISOString(),
		source,
	};
}

/** Printed for every nsec that does not decode. Fixed text, never built from the
 * input or from the decoder's own message: nostr-tools quotes its whole input in
 * it ("Invalid checksum in nsec1…"), and the secret key must not be printed. */
const NSEC_DOES_NOT_DECODE =
	"Could not decode that nsec: it is not a valid secret key (a character is wrong or missing). It is not shown here.";

/** Printed for a key that decodes but cannot be a secret key: all zeros, not below
 * the curve order, or not 32 bytes. Fixed text, never built from the input or from
 * the curve library's own message. */
const SECRET_IS_NOT_USABLE =
	"Could not use that secret key: it decodes, but it is not a valid secret key (for example all zeros, out of range, or not 32 bytes long). It is not shown here.";

/** Accept either an `nsec1…` (also in capitals, or behind `nostr:`) or a bare 64-char hex secret. */
export function parseSecretInput(input: string): Uint8Array {
	const trimmed = input.trim();
	const unprefixed = trimmed.replace(/^nostr:/i, "");
	if (/^nsec1/i.test(unprefixed)) {
		try {
			const decoded = nip19.decode(unprefixed);
			if (decoded.type !== "nsec") {
				throw new Error(`expected an nsec, got ${decoded.type}`);
			}
			return decoded.data as Uint8Array;
		} catch {
			throw usageError(NSEC_DOES_NOT_DECODE);
		}
	}
	if (/^[0-9a-f]{64}$/i.test(trimmed)) {
		return hexToBytes(trimmed.toLowerCase());
	}
	throw usageError(
		"Expected an `nsec1…` key or a 64-character hex secret key.",
	);
}

export function toNsec(secretKey: Uint8Array): string {
	return nip19.nsecEncode(secretKey);
}

/**
 * Write the identity file. Unless `replace` is set, the file is created only if
 * nothing is there when it is written, and `PrivateFileExistsError` is thrown
 * when something is: a look at `identityExists` a moment earlier does not stop a
 * second writer, and a secret key must not be replaced by accident.
 */
export function saveIdentity(
	profile: string,
	identity: IdentityFile,
	options?: { replace?: boolean },
): void {
	writePrivateJson(identityPath(profile), identity, {
		exclusive: !options?.replace,
	});
}

export function identityExists(profile: string): boolean {
	return existsSync(identityPath(profile));
}

export function loadIdentityFile(
	profile: string,
	options?: { allowInsecurePerms?: boolean },
): IdentityFile {
	const path = identityPath(profile);
	if (!existsSync(path)) {
		throw configError(
			`Profile "${profile}" has no identity.`,
			"agx identity new",
		);
	}
	if (!options?.allowInsecurePerms && isTooPermissive(path)) {
		throw new AgxCliError(
			`${path} is readable by other users and holds your secret key.`,
			{
				exitCode: EXIT.config,
				remediation: `chmod 600 ${path}\n  (or run: agx doctor --fix-perms)`,
			},
		);
	}
	const parsed = identityFileSchema.safeParse(
		JSON.parse(readFileSync(path, "utf8")),
	);
	if (!parsed.success) {
		throw configError(
			`${path} is not a valid agx identity file.`,
			`Back it up and regenerate: mv ${path} ${path}.bak && agx identity new`,
		);
	}
	return parsed.data;
}

export function loadIdentity(
	profile: string,
	options?: { allowInsecurePerms?: boolean },
): Identity {
	const file = loadIdentityFile(profile, options);
	const mlKem = readMlKemKeyFile(profile, options);
	return {
		signer: localSigner(hexToBytes(file.secretKeyHex)),
		publicKey: file.publicKey,
		npub: file.npub,
		...(mlKem
			? {
					mlKemSecretKey: mlKem.secretKey,
					...(mlKem.retired.length > 0
						? { mlKemRetiredSecretKeys: mlKem.retired }
						: {}),
				}
			: {}),
	};
}
