/**
 * Which encryption scheme a sender uses to reach a peer.
 *
 * An Agent Card lists, in `encryption`, the schemes its agent can receive. A
 * sender picks from that list and from its own, and these few functions are the
 * whole decision, kept free of relays, signers and clocks so it can be tested
 * on its own. See "Encryption negotiation" in SPEC.md.
 */

/**
 * The schemes this build can SEND with, in the order it prefers them: the
 * strongest first. A scheme goes in this list only once the sender can really
 * use it, and one that is stronger than another goes in front of it.
 *
 * PROVISIONAL: a fixed constant in code, with no per-profile setting. A later
 * story adds a stronger scheme in front of `nip44`.
 */
export const SUPPORTED_ENCRYPTION: readonly string[] = Object.freeze(["nip44"]);

/**
 * The hybrid post-quantum scheme (NOS-31): an ML-KEM-768 inner layer in the
 * seal, inside today's NIP-44 gift wrap. See "Hybrid post-quantum seal" in
 * SPEC.md. Not in {@link SUPPORTED_ENCRYPTION}: a sender offers it only when it
 * has hybrid turned on (see {@link supportedEncryption}).
 */
export const HYBRID_ENCRYPTION = "nip44+mlkem768";

/**
 * The schemes a sender can send with: {@link SUPPORTED_ENCRYPTION}, with
 * {@link HYBRID_ENCRYPTION} in front when the agent has hybrid turned on.
 *
 * PROVISIONAL: "on" means the agent holds an ML-KEM-768 key of its own (the
 * transport's `mlKem` option), so it can also receive hybrid. Off by default,
 * which leaves every send exactly as before.
 */
export function supportedEncryption(
	hybrid: boolean,
	base: readonly string[] = SUPPORTED_ENCRYPTION,
): readonly string[] {
	return hybrid
		? Object.freeze([
				HYBRID_ENCRYPTION,
				...base.filter((s) => s !== HYBRID_ENCRYPTION),
			])
		: base;
}

/**
 * The no-downgrade rule for a peer this sender has seen advertise hybrid.
 *
 * `seenHybridAt` is the `created_at` of the newest card in which this sender
 * saw the peer list {@link HYBRID_ENCRYPTION} with a usable key, or undefined
 * if it never has. `cardCreatedAt` is the `created_at` of the card read now, or
 * null when no card was found or no relay answered.
 *
 * Anything other than hybrid is allowed only if the peer was never seen with
 * hybrid, or a NEWER signed card has withdrawn it. A missing card, an
 * unreachable relay, the same card or an older one (a rollback served by a
 * relay) is refused: that is exactly how a relay that hides a card would
 * otherwise turn the post-quantum layer off.
 */
export function allowedAfterHybridSeen(
	chosen: string,
	seenHybridAt: number | undefined,
	cardCreatedAt: number | null,
): boolean {
	if (chosen === HYBRID_ENCRYPTION || seenHybridAt === undefined) {
		return true;
	}
	return cardCreatedAt !== null && cardCreatedAt > seenHybridAt;
}

/**
 * What a card with no `encryption` field is read as. Every agent from before
 * negotiation existed sent and received `nip44` only, so that is what silence
 * means.
 */
export const LEGACY_ENCRYPTION: readonly string[] = Object.freeze(["nip44"]);

/**
 * The peer lists no scheme this sender can send with, so nothing was sent.
 *
 * A typed error, like {@link AgxPayloadTooLargeError}: `NostrTransport` catches
 * it and returns `ok: false`, and callers that negotiate for themselves can
 * tell it from any other failure by its type.
 *
 * The message is fixed text plus this sender's OWN supported list. It never
 * includes what the peer's card said, because anyone can publish a card and the
 * text of an error ends up on a terminal, in a log, or in front of a model.
 * It is deliberately not an `AgxPublicError`: nothing here is meant to be sent
 * on to a requester.
 */
export class AgxNoCommonEncryptionError extends Error {
	constructor(supported: readonly string[] = SUPPORTED_ENCRYPTION) {
		super(
			`No common encryption scheme: this peer's Agent Card lists none that this agent can send (it sends: ${supported.join(", ") || "none"}). Nothing was sent.`,
		);
		this.name = "AgxNoCommonEncryptionError";
	}
}

/**
 * This sender has seen the peer advertise {@link HYBRID_ENCRYPTION}, and the
 * card it can read now no longer does (it is missing, unreachable, or not
 * newer than the one that advertised it). Nothing was sent: sending `nip44`
 * would be the downgrade a relay hiding the card is after.
 *
 * A kind of {@link AgxNoCommonEncryptionError}, so every caller that handles
 * that refusal (code `no_common_encryption`) handles this one too. Fixed text;
 * nothing from the peer's card.
 */
export class AgxEncryptionDowngradeError extends AgxNoCommonEncryptionError {
	constructor(supported: readonly string[] = SUPPORTED_ENCRYPTION) {
		super(supported);
		this.message = `Encryption downgrade refused: this peer advertised ${HYBRID_ENCRYPTION} before, and its Agent Card no longer shows it (the card is missing, could not be read, or is not newer than the one that did). Nothing was sent.`;
		this.name = "AgxEncryptionDowngradeError";
	}
}

/**
 * This sender could not read its record of which peers use
 * {@link HYBRID_ENCRYPTION} (the sighting store failed), so it cannot tell
 * whether `nip44` would be a downgrade. Nothing was sent. A kind of
 * {@link AgxNoCommonEncryptionError} (code `no_common_encryption`). Fixed text:
 * the store's own error is logged, never returned.
 */
export class AgxEncryptionRecordUnavailableError extends AgxNoCommonEncryptionError {
	constructor(supported: readonly string[] = SUPPORTED_ENCRYPTION) {
		super(supported);
		this.message = `Encryption refused: this agent could not read its record of which peers use ${HYBRID_ENCRYPTION}, so it cannot tell whether nip44 would be a downgrade. Nothing was sent.`;
		this.name = "AgxEncryptionRecordUnavailableError";
	}
}

/**
 * Pick the scheme to send with: the first one in OUR preference order that the
 * peer also lists. The peer's own order does not matter, and a scheme further
 * down our list is never chosen while one above it is common, so a peer that
 * lists both a stronger and a weaker scheme always gets the stronger.
 *
 * `peerList` is the card's `encryption` list, or `undefined` for a card with no
 * such field (or no card at all), which reads as {@link LEGACY_ENCRYPTION}.
 * Throws {@link AgxNoCommonEncryptionError} when nothing is in common, and
 * never falls back to a scheme the peer did not list: an empty list means the
 * peer lists nothing, not "anything".
 */
export function chooseEncryption(
	peerList: readonly string[] | undefined,
	ours: readonly string[] = SUPPORTED_ENCRYPTION,
): string {
	const theirs = new Set(peerList ?? LEGACY_ENCRYPTION);
	const common = ours.find((scheme) => theirs.has(scheme));
	if (common === undefined) {
		throw new AgxNoCommonEncryptionError(ours);
	}
	return common;
}

/**
 * Whether {@link chooseEncryption} would find a scheme for this peer, as a
 * yes/no: `false` means a send to it would be refused. The same reading of
 * `peerList` (`undefined` is legacy `nip44`, an empty list lists nothing).
 */
export function hasCommonEncryption(
	peerList: readonly string[] | undefined,
	ours: readonly string[] = SUPPORTED_ENCRYPTION,
): boolean {
	const theirs = new Set(peerList ?? LEGACY_ENCRYPTION);
	return ours.some((scheme) => theirs.has(scheme));
}
