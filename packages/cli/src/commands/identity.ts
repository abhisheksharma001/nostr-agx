import { createHash } from "node:crypto";
import { dirname } from "node:path";
import {
	HYBRID_ENCRYPTION,
	mlKemPublicKeyFromSecretKey,
	normalizePubkey,
	toNpub,
} from "@nostr-agx/nostr";
import kleur from "kleur";
import {
	effectiveProfile,
	resolveProfileName,
	updateProfile,
} from "../lib/config.js";
import { AgxCliError, configError, EXIT, usageError } from "../lib/errors.js";
import {
	changeMlKemKeyFile,
	createIdentity,
	createMlKemKey,
	createMlKemKeyFile,
	createMlKemKeyFileDestroying,
	type MlKemKeyFile,
	type DecodedMlKemKeyFile,
	type MlKemKeyFileState,
	replaceMlKemKeyForNewIdentity,
	identityExists,
	listMlKemKeys,
	loadMlKemSecretKey,
	MLKEM_RETIRED_MAX,
	mlKemFingerprint,
	mlKemKeysDroppedBy,
	mlKemKeyExists,
	storedMlKemFingerprint,
	withoutRetiredMlKemKey,
	type IdentityFile,
	identityFromSecret,
	loadIdentity,
	loadIdentityFile,
	parseSecretInput,
	saveIdentity,
	toNsec,
} from "../lib/identity.js";
import { heading, info, json, kv, ok, say, table, warn } from "../lib/output.js";
import { HardLinksUnavailableError, identityPath, mlKemKeyPath, PrivateFileExistsError } from "../lib/paths.js";
import { toDisplayNpub, toHexPubkey } from "../lib/peer.js";
import { signNonceEvent } from "../lib/proof.js";
import { readStdin } from "../lib/stdin.js";

export interface IdentityOptions {
	profile?: string;
	force?: boolean;
	yes?: boolean;
	current?: boolean;
	hex?: boolean;
	nsec?: boolean;
	stdin?: boolean;
}

/**
 * `agx identity hybrid-key`: give this profile an ML-KEM-768 key, which turns
 * on the hybrid post-quantum scheme `nip44+mlkem768` (NOS-31). From then on
 * every transport this profile makes advertises the scheme and the key's
 * public half in its Agent Card, opens hybrid seals, and seals with hybrid to
 * peers that list it. Prints only a hash of the public half, never the key.
 *
 * PROVISIONAL: opt-in by holding the key. Turning it off is deleting the file
 * and publishing the card again; messages sealed to the key cannot be read
 * after that, which is also why replacing it needs --force.
 *
 * A new key never takes the place of one that is already there, even when
 * another run wrote its file after this run looked: the file is created with
 * a hard link, which fails if the name is taken (see `onlyIfAbsent`). --force
 * is the one way to replace a key, by an atomic rename; it keeps a key another
 * run made while it ran as a retired key (see `changeMlKemKeyFile`).
 */
export function identityHybridKeyCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	if (!identityExists(profileName)) {
		throw new AgxCliError(`Profile "${profileName}" has no identity.`, {
			exitCode: EXIT.config,
			remediation: "Create one first:  agx identity new",
		});
	}
	// Checked first so a key that is there is refused before another is made;
	// the link below is what makes it safe when the file appears after this.
	if (mlKemKeyExists(profileName) && !options.force) {
		throw alreadyHasKeyError(profileName);
	}
	let dropped: string[] = [];
	let unreadable = false;
	if (options.force) {
		// The key it replaces stays as a retired key (see createMlKemKeyFile), so
		// wraps already sealed to it still open until they expire. A file that does
		// not check out is not kept, and it is said so: --force is how it is
		// replaced on purpose.
		({ dropped, unreadable } = changeMlKemKeyFile(
			profileName,
			"agx identity hybrid-key --force",
			(state) => ({
				file: createMlKemKeyFile(state.read?.file),
				result: {
					dropped: state.read ? mlKemKeysDroppedBy(state.read) : [],
					unreadable: state.broken,
				},
			}),
		));
	} else if (!createMlKemKey(profileName, createMlKemKeyFile())) {
		throw alreadyHasKeyError(profileName);
	}
	// Read back through the loader, so what is reported is what will be used.
	const secretKey = loadMlKemSecretKey(profileName) as Uint8Array;
	const publicKeySha256 = createHash("sha256")
		.update(mlKemPublicKeyFromSecretKey(secretKey))
		.digest("hex");
	heading("hybrid key created");
	kv("profile", profileName);
	kv("scheme", HYBRID_ENCRYPTION);
	kv("public key sha256", publicKeySha256);
	kv("file", mlKemKeyPath(profileName));
	say("");
	if (unreadable) {
		warn(
			"The old key file could not be read, so no old keys were kept. Messages sealed to them can no longer be opened.",
		);
	}
	warnDropped(dropped);
	info(
		"Publish the card again (agx serve --advertise, or the gateway) so peers see the key.",
	);
	json({
		scheme: HYBRID_ENCRYPTION,
		publicKeySha256,
		file: mlKemKeyPath(profileName),
	});
}

/** `agx identity hybrid-key list`: the current key and the retired ones, by
 * fingerprint (see `mlKemFingerprint`), never the keys themselves. */
export function identityHybridKeyListCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const listing = listMlKemKeys(profileName);
	if (!listing) {
		info(
			`Hybrid is off for profile "${profileName}": it has no ML-KEM key. To turn it on:\n    agx identity hybrid-key`,
		);
		json({ enabled: false });
		return;
	}
	heading("hybrid keys");
	kv("profile", profileName);
	kv("scheme", HYBRID_ENCRYPTION);
	kv("file", mlKemKeyPath(profileName));
	say("");
	table(
		[
			["current", listing.current.fingerprint, listing.current.createdAt, "—"],
			...listing.retired.map((r) => [
				"retired",
				r.fingerprint ?? "(unreadable)",
				r.retiredAt,
				r.expired ? `${r.expiresAt} (expired, no longer used)` : r.expiresAt,
			]),
		],
		["key", "fingerprint", "created / retired", "expires"],
	);
	if (listing.retired.length > 0) {
		say("");
		info("Destroy a retired key now:  agx identity hybrid-key revoke <fingerprint>");
	}
	json({
		enabled: true,
		scheme: HYBRID_ENCRYPTION,
		file: mlKemKeyPath(profileName),
		...listing,
	});
}

/**
 * `agx identity hybrid-key rotate`: what `hybrid-key --force` does, under the
 * name for what it is for: a new key, and the old one kept as the newest retired
 * key (see `createMlKemKeyFile`) so wraps already sealed to it still open, until
 * `revoke` destroys it or its 31 days end. With no key it stops: hybrid is not
 * turned on as a side effect.
 */
export function identityHybridKeyRotateCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const dropped = changeMlKemKeyFile(profileName, "agx identity hybrid-key rotate", (state) => {
		const read = requireReadableKeyFile(profileName, "rotate", state);
		return { file: createMlKemKeyFile(read.file), result: mlKemKeysDroppedBy(read) };
	});
	// Read back through the loader, so what is reported is what will be used.
	const secretKey = loadMlKemSecretKey(profileName) as Uint8Array;
	const publicKeySha256 = createHash("sha256")
		.update(mlKemPublicKeyFromSecretKey(secretKey))
		.digest("hex");
	const listing = listMlKemKeys(profileName);
	// The key just replaced is the newest retired one, when there was one to keep.
	const kept = listing?.retired[0];
	const fingerprint = mlKemFingerprint(secretKey);
	heading("hybrid key rotated");
	kv("profile", profileName);
	kv("scheme", HYBRID_ENCRYPTION);
	kv("public key sha256", publicKeySha256);
	kv("new key", fingerprint);
	if (kept) {
		kv("old key", `${kept.fingerprint} (kept until ${kept.expiresAt})`);
	}
	kv("file", mlKemKeyPath(profileName));
	say("");
	warnDropped(dropped);
	if (kept) {
		info(
			`The old key is kept for 31 days, to open messages already sealed to it. To destroy it sooner:\n    agx identity hybrid-key revoke ${kept.fingerprint}`,
		);
	}
	tellHowPeersGetTheNewKey();
	json({
		scheme: HYBRID_ENCRYPTION,
		publicKeySha256,
		current: fingerprint,
		retired: (listing?.retired ?? []).map((r) => r.fingerprint),
		file: mlKemKeyPath(profileName),
	});
}

const FINGERPRINT_TEXT = /^[0-9a-f]{16}$/;

/**
 * `agx identity hybrid-key revoke <fingerprint> | --current --yes`: destroy a
 * key now, as an API key is revoked.
 *
 * With a fingerprint it destroys ONE retired key: the file is rewritten without
 * it (the same atomic write as any other change) and every other key stays as it
 * was. The current key's fingerprint is refused: it has `--current`, which makes
 * a new current key and destroys the old one at once, not kept as retired. That
 * cannot be undone, so it needs `--yes`. Neither turns hybrid off.
 *
 * A file that other users can read is still handled, since rewriting it makes it
 * private again. The argument is never repeated unless it is a well-formed
 * fingerprint, because a secret key may have been pasted there.
 */
export function identityHybridKeyRevokeCommand(
	fingerprintArg: string | undefined,
	options: IdentityOptions,
): void {
	const profileName = resolveProfileName(options.profile);
	if (options.current) {
		if (fingerprintArg !== undefined) {
			throw usageError(
				"Give a key's fingerprint or --current, not both.",
				"A retired key:   agx identity hybrid-key revoke <fingerprint>\n  The current key: agx identity hybrid-key revoke --current --yes",
			);
		}
		revokeCurrentMlKemKey(profileName, options);
		return;
	}
	if (fingerprintArg === undefined) {
		throw usageError(
			"Say which key to revoke.",
			"A retired key, by the fingerprint that `list` shows:\n    agx identity hybrid-key revoke <fingerprint>\n  The current key:\n    agx identity hybrid-key revoke --current --yes\n  The fingerprints:\n    agx identity hybrid-key list",
		);
	}
	const fingerprint = fingerprintArg.trim().toLowerCase();
	if (!FINGERPRINT_TEXT.test(fingerprint)) {
		throw usageError(
			"That is not a key fingerprint. A fingerprint is 16 hex characters, as `list` shows it.",
			"agx identity hybrid-key list",
		);
	}
	const { current, next } = changeMlKemKeyFile(
		profileName,
		`agx identity hybrid-key revoke ${fingerprint}`,
		(state) => {
			const read = requireReadableKeyFile(profileName, "revoke", state);
			const now = mlKemFingerprint(read.secretKey);
			if (fingerprint === now) {
				throw usageError(
					`${fingerprint} is the current key, not a retired one.`,
					"To destroy the current key and make a new one at once:\n    agx identity hybrid-key revoke --current --yes",
				);
			}
			const without = withoutRetiredMlKemKey(read.file, fingerprint);
			if (!without) {
				throw usageError(
					`No key with fingerprint ${fingerprint} in profile "${profileName}".`,
					"agx identity hybrid-key list",
				);
			}
			return { file: without, result: { current: now, next: without } };
		},
	);
	ok(`Destroyed retired key ${fingerprint}.`);
	warn("Messages still sealed to that key can no longer be opened.");
	info(
		"A running `agx serve` or `agx gateway` keeps the keys it loaded when it started: restart it to drop this one from memory.",
	);
	json({
		revoked: fingerprint,
		current,
		retired: (next.retired ?? []).map((r) => storedMlKemFingerprint(r.secretKey)),
	});
}

/** The key file a command is about to change, as read. Throws when the profile
 * has none (hybrid is off: changing a key never turns it on), and when it is
 * there but cannot be read or does not check out: such a file may only be
 * unreadable for a moment, so it is not replaced, and nothing in it is lost. */
function requireReadableKeyFile(
	profileName: string,
	verb: string,
	state: MlKemKeyFileState,
): DecodedMlKemKeyFile {
	if (state.broken) {
		throw brokenKeyFileError(profileName);
	}
	if (!state.read) {
		throw hybridIsOffError(profileName, verb);
	}
	return state.read;
}

/** A key file that cannot be read or does not check out, for a command that
 * must not replace it. Fixed words: nothing of the file is shown. */
function brokenKeyFileError(profileName: string): AgxCliError {
	return configError(
		`${mlKemKeyPath(profileName)} is not a valid agx ML-KEM key file, or it cannot be read, so it was not changed.`,
		"Its contents are not shown. To replace a broken key on purpose (the keys in it are lost):\n    agx identity hybrid-key revoke --current --yes",
	);
}

/** `revoke --current --yes`. A key file that cannot be read is replaced too:
 * destroying the key is the point, what it held cannot be recovered, and this
 * is the way to replace a broken key on purpose. */
function revokeCurrentMlKemKey(profileName: string, options: IdentityOptions): void {
	const { file, read, unreadable } = changeMlKemKeyFile(
		profileName,
		"agx identity hybrid-key revoke --current --yes",
		(state) => {
			if (!state.broken && !state.read) {
				throw hybridIsOffError(profileName, "revoke");
			}
			if (!options.yes) {
				throw usageError(
					"This destroys the current ML-KEM key now. Messages already sent to it, and messages from peers who have not yet seen the new key, will be unreadable.",
					"Hybrid stays on: a new key is made at once and the old one is not kept.\n  To go ahead:\n    agx identity hybrid-key revoke --current --yes\n  To replace the key and keep the old one for 31 days instead:\n    agx identity hybrid-key rotate",
				);
			}
			const made = createMlKemKeyFileDestroying(state.read?.file);
			return { file: made, result: { file: made, read: state.read, unreadable: state.broken } };
		},
	);
	const destroyed = read ? mlKemFingerprint(read.secretKey) : null;
	const now = storedMlKemFingerprint(file.secretKey) as string;
	heading("hybrid key replaced");
	kv("profile", profileName);
	kv("scheme", HYBRID_ENCRYPTION);
	kv("destroyed", destroyed ?? "(the old key file could not be read)");
	kv("new key", now);
	kv("file", mlKemKeyPath(profileName));
	say("");
	warn(
		"The old key is destroyed and was not kept. Messages already sent to it, and messages from peers who have not yet seen the new key, can no longer be opened.",
	);
	if (unreadable) {
		warn("The old key file could not be read, so it was replaced as it stood.");
	}
	tellHowPeersGetTheNewKey();
	json({
		revoked: destroyed,
		current: now,
		retired: (file.retired ?? []).map((r) => storedMlKemFingerprint(r.secretKey)),
	});
}

/** A new key file keeps at most MLKEM_RETIRED_MAX retired keys: say which key
 * that left out, since messages sealed to it can no longer be opened. */
function warnDropped(fingerprints: string[]): void {
	for (const fingerprint of fingerprints) {
		warn(
			`The oldest kept key, ${fingerprint}, was dropped: only ${MLKEM_RETIRED_MAX} old keys are kept. Messages sealed to it can no longer be opened.`,
		);
	}
}

/** After the current key changed. When the card is published: `serve` does it
 * once, in `client.start`, and only with --advertise; the gateway at start and
 * when its advertising subscriptions change. A running process keeps the key it
 * loaded at start. */
function tellHowPeersGetTheNewKey(): void {
	info(
		"The new public key reaches peers in every hybrid message this agent sends from now on, and in the Agent Card.",
	);
	info(
		"`agx serve --advertise` publishes the card once, when it starts. `agx gateway` publishes it when it starts, if a subscription advertises, and when those change.",
	);
	info(
		"A running `agx serve` or `agx gateway` still uses the key it loaded when it started: restart it.",
	);
}

function hybridIsOffError(profileName: string, verb: string): AgxCliError {
	return configError(
		`Profile "${profileName}" has no ML-KEM key, so hybrid is off and there is nothing to ${verb}.`,
		"To turn hybrid on:  agx identity hybrid-key",
	);
}

function alreadyHasKeyError(profileName: string): AgxCliError {
	return new AgxCliError(`Profile "${profileName}" already has an ML-KEM key.`, {
		exitCode: EXIT.config,
		remediation:
			"Messages already sealed to it can only be read with it. To replace it anyway:\n    agx identity hybrid-key --force",
	});
}

const NEW_REMEDIATION =
	"A listing's address is immutable, so replacing a key orphans any listing bound to it. To make a second agent, use another profile:\n    agx identity new --profile second\n  To replace this one anyway:\n    agx identity new --force";

const IMPORT_REMEDIATION =
	"Import into a fresh profile:\n    agx identity import <nsec> --profile imported\n  Or overwrite:  agx identity import <nsec> --force";

function alreadyHasIdentity(profileName: string, remediation: string): AgxCliError {
	return new AgxCliError(`Profile "${profileName}" already has an identity.`, {
		exitCode: EXIT.config,
		remediation,
	});
}

/** The two commands that save an identity, for the advice each one gives when it cannot. */
type SaveKind = "new" | "import";

const EXISTS_REMEDIATION: Record<SaveKind, string> = {
	new: NEW_REMEDIATION,
	import: IMPORT_REMEDIATION,
};

const COMMAND: Record<SaveKind, string> = {
	new: "agx identity new",
	import: "agx identity import <nsec>",
};

function noHardLinks(profileName: string, kind: SaveKind): AgxCliError {
	return new AgxCliError(
		`Cannot create the identity of profile "${profileName}" in ${dirname(identityPath(profileName))}: that file system cannot make hard links, which agx needs to create an identity without any chance of replacing one.`,
		{
			exitCode: EXIT.config,
			remediation: `Keep the agx folder on a disk that can:\n    AGX_HOME=/path/on/another/disk ${COMMAND[kind]}\n  Or, if you know this profile has no identity yet, skip the check:\n    ${COMMAND[kind]} --force`,
		},
	);
}

/**
 * Save a new identity. Without --force the file is created only if nothing is
 * there when it is written, so a second run for the same profile that got past
 * the early check is refused the same way and the key that is there stays.
 */
function saveNewIdentity(
	profileName: string,
	identity: IdentityFile,
	options: IdentityOptions,
	kind: SaveKind,
): void {
	try {
		saveIdentity(profileName, identity, { replace: options.force });
	} catch (error) {
		if (error instanceof PrivateFileExistsError) {
			throw alreadyHasIdentity(profileName, EXISTS_REMEDIATION[kind]);
		}
		if (error instanceof HardLinksUnavailableError) {
			throw noHardLinks(profileName, kind);
		}
		throw error;
	}
}

/**
 * `saveNewIdentity`, run after the profile's ML-KEM key was already replaced
 * (B-146 order). If the save fails, the error also says that the old key is
 * gone, which running the command again does not undo.
 */
function saveNewIdentityAfterMlKem(
	profileName: string,
	identity: IdentityFile,
	options: IdentityOptions,
	kind: SaveKind,
	mlKemReplaced: boolean,
): void {
	try {
		saveNewIdentity(profileName, identity, options, kind);
	} catch (error) {
		if (!mlKemReplaced) {
			throw error;
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new AgxCliError(
			`${message}\nThe ML-KEM key of profile "${profileName}" was already replaced before this failed. The old key is gone: messages peers sealed to it can no longer be opened, and the identity that is still there now advertises the new key.`,
			{
				exitCode: error instanceof AgxCliError ? error.exitCode : EXIT.generic,
				remediation: [
					error instanceof AgxCliError ? error.remediation : null,
					"Fix the cause above, then run the command again (same options) to finish.",
				]
					.filter((line): line is string => line !== null)
					.join("\n  "),
			},
		);
	}
}

export function identityNewCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	if (identityExists(profileName) && !options.force) {
		throw alreadyHasIdentity(profileName, NEW_REMEDIATION);
	}
	const identity = createIdentity("generated");
	// The ML-KEM key is replaced BEFORE the identity is saved (B-146): a run
	// that stops between the two writes then leaves the old identity with a
	// fresh key, never the new identity with the old one.
	const mlKemReplaced = replaceMlKemKeyForNewIdentity(profileName);
	saveNewIdentityAfterMlKem(profileName, identity, options, "new", mlKemReplaced);

	heading("identity created");
	kv("profile", profileName);
	kv("npub", identity.npub);
	kv("pubkey", identity.publicKey);
	kv("file", identityPath(profileName));
	if (mlKemReplaced) {
		kv("ML-KEM key", "replaced too (the old one stays with the old identity)");
	}
	say("");
	info(
		"Register it in an agent index with:  agx register --slug <slug> --display-name <name> --capability <key>",
	);
	json({ npub: identity.npub, pubkey: identity.publicKey });
}

export function identityShowCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentityFile(profileName);
	heading("identity");
	kv("profile", profileName);
	kv("npub", identity.npub);
	kv("pubkey", identity.publicKey);
	kv("created", identity.createdAt);
	kv("source", identity.source);
	kv("file", identityPath(profileName));
	json({
		npub: identity.npub,
		pubkey: identity.publicKey,
		createdAt: identity.createdAt,
	});
}

export async function identityImportCommand(
	secret: string | undefined,
	options: IdentityOptions,
): Promise<void> {
	const profileName = resolveProfileName(options.profile);
	if (identityExists(profileName) && !options.force) {
		throw alreadyHasIdentity(profileName, IMPORT_REMEDIATION);
	}
	let raw = secret;
	if (options.stdin || !raw) {
		raw = await readStdin();
	}
	if (!raw?.trim()) {
		throw usageError(
			"No secret key provided.",
			"agx identity import nsec1…    (or pipe it: echo nsec1… | agx identity import --stdin)",
		);
	}
	const identity = identityFromSecret(parseSecretInput(raw), "imported");
	let previous: string | undefined;
	try {
		previous = identityExists(profileName)
			? loadIdentityFile(profileName, { allowInsecurePerms: true }).publicKey
			: undefined;
	} catch {
		previous = undefined;
	}
	// Another identity than before: it must not advertise the old ML-KEM key.
	// Replaced BEFORE the identity is saved, as in `identity new` (B-146).
	const mlKemReplaced = previous !== identity.publicKey && replaceMlKemKeyForNewIdentity(profileName);
	saveNewIdentityAfterMlKem(profileName, identity, options, "import", mlKemReplaced);
	ok(`Imported identity ${identity.npub} into profile "${profileName}".`);
	if (mlKemReplaced) {
		ok("Replaced the ML-KEM key too (the old one stays with the old identity).");
	}
	json({ npub: identity.npub, pubkey: identity.publicKey });
}

export function identityExportCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentityFile(profileName);
	if (process.stdout.isTTY && !options.yes) {
		throw new AgxCliError(
			"Refusing to print a secret key to a terminal without confirmation.",
			{
				exitCode: EXIT.usage,
				remediation:
					"Pipe it somewhere, or confirm explicitly:\n    agx identity export --yes\n    agx identity export > key.txt",
			},
		);
	}
	// Deliberately bypasses the output helpers: this is data, not a report, and
	// must survive `--json` and a non-TTY pipe unchanged.
	console.log(
		options.hex
			? identity.secretKeyHex
			: toNsec(Buffer.from(identity.secretKeyHex, "hex")),
	);
}

/**
 * Sign an index key-possession challenge and print the signed event.
 *
 * This is the manual half of what `agx register` does end to end. `register`
 * fetches a nonce, signs it and submits the proof over HTTP with an API key;
 * this prints the signed event so it can be pasted into the index's submit
 * wizard, where the browser holds no private key and never should.
 *
 * The verifier checks exactly three things — the event's pubkey matches the key
 * being claimed, the content carries the nonce, and the signature validates —
 * so any signed event carrying the nonce works. This produces the most legible
 * one.
 *
 * NOTE: the index consumes the challenge atomically BEFORE verifying, so a
 * rejected proof burns the nonce. Every retry needs a fresh challenge.
 */
export async function identitySignCommand(
	nonce: string | undefined,
	options: IdentityOptions,
): Promise<void> {
	if (!nonce?.trim()) {
		throw usageError(
			"A challenge nonce is required.",
			"Request one from the index first — on its submit page in the browser, or with `agx register`.\n    agx identity sign <nonce>",
		);
	}

	const profileName = resolveProfileName(options.profile);
	const identity = loadIdentity(profileName);
	const event = await signNonceEvent(identity.signer, nonce.trim());

	// Deliberately bypasses the output helpers, for the same reason
	// `identityExportCommand` does: this is data to be pasted or piped, and it
	// must survive `--json` and a non-TTY pipe byte for byte.
	console.log(JSON.stringify(event));
}

export function identityAllowCommand(
	peers: string[],
	options: IdentityOptions,
): void {
	const profileName = resolveProfileName(options.profile);
	// Checked before anything is written, so a bad peer changes nothing.
	const added = peers.map((peer) => toHexPubkey(peer, "peer"));
	// The list is extended as it is on disk when the config lock is held, not as it was read earlier.
	updateProfile(profileName, (profile) => ({ allow: [...new Set([...profile.allow, ...added])] }));
	for (const peer of peers) {
		ok(`Allowed ${toDisplayNpub(peer)}`);
	}
	info(
		"A running `agx serve` picks this up on its next restart. Task requests from anyone else stay denied.",
	);
}

export function identityDenyCommand(
	peers: string[],
	options: IdentityOptions,
): void {
	const profileName = resolveProfileName(options.profile);
	const remove = new Set(peers.map((p) => toHexPubkey(p, "peer")));
	updateProfile(profileName, (profile) => ({
		allow: profile.allow.filter((hex) => !remove.has(hex)),
	}));
	for (const peer of peers) {
		ok(`Removed ${toDisplayNpub(peer)} from the allowlist.`);
	}
}

export function identityAllowListCommand(options: IdentityOptions): void {
	const profileName = resolveProfileName(options.profile);
	const profile = effectiveProfile(profileName);
	heading(`allowlist (profile "${profileName}")`);
	if (profile.allow.length === 0) {
		warn(
			"Empty — authorization is default-deny, so every task request will be refused.",
		);
		say(kleur.dim("  agx identity allow <npub>"));
	}
	// An entry that is not a valid peer key may be a secret key pasted in by
	// mistake, so it is named by its place in the list (counted from 1, as
	// `agx doctor` counts) and its text is never printed. A peer key is 32 bytes
	// (64 hex characters); `normalizePubkey` also accepts an npub that carries
	// another number of bytes, so the length is checked here.
	const allow: string[] = [];
	const invalidPositions: number[] = [];
	for (const [index, entry] of profile.allow.entries()) {
		const hex = normalizePubkey(entry);
		if (hex === null || hex.length !== 64) {
			invalidPositions.push(index + 1);
			say(
				`  ${kleur.yellow("!")} entry #${index + 1} is not a valid peer key and is not shown`,
			);
			continue;
		}
		const npub = toNpub(hex);
		allow.push(npub);
		say(`  ${npub}`);
	}
	if (invalidPositions.length > 0) {
		say(
			kleur.dim(
				'  To fix this, edit "allow" in config.json (agx config path shows where it is).',
			),
		);
	}
	json(invalidPositions.length === 0 ? { allow } : { allow, invalidPositions });
}
