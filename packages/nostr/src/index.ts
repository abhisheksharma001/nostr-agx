/**
 * @nostr-agx/nostr — the Nostr transport binding for `@nostr-agx/core`.
 *
 * Implements `AgxTransport` over Nostr: messages and receipts as NIP-59 gift
 * wraps (kind 1059, carrying 3838/3839 rumors) with NIP-40 expiration and NIP-13
 * proof-of-work; an `AgxSigner` seam (NIP-07/NIP-46-shaped) for every key
 * operation; a relay pool (paged poll, publish with retries), NIP-65 routing,
 * NIP-42 auth, and Agent Card + NIP-05 discovery. The WebSocket implementation
 * is injected (Node passes `ws`; browser/edge use the global).
 */

export const AGX_NOSTR_VERSION = "0.10.0";

// Re-exported so hosts can verify a peer-supplied signed event (e.g. a key
// possession proof) without taking their own `nostr-tools` dependency — this
// package stays the single place the Nostr primitives are pinned.
export type { Event as NostrEvent } from "nostr-tools";
export { verifyEvent } from "nostr-tools";

export * from "./address";
export * from "./discovery";
export * from "./encryption";
export * from "./typed-card";
export * from "./events";
// Explicit, not `export *`: giftwrap.ts also holds a test-only miner seam that
// must not become public API. Tests import it from "./giftwrap" directly.
export {
	AGX_POW_BITS,
	createRumor,
	eventExpiration,
	MAX_EXPIRATION_SEC,
	MAX_WRAP_BACKDATE_SEC,
	type Rumor,
	type UnwrapFailure,
	type UnwrapOutcome,
	type UnwrappedRumor,
	unwrapRumor,
	unwrapRumorDetailed,
	WRAP_TTL_SEC,
	wrapRumor,
} from "./giftwrap";
// NOS-31 hybrid post-quantum seal. Explicit, not `export *`: hybrid.ts also
// holds test-only KDF seams that must not become public API.
export {
	AgxHybridInputError,
	AgxHybridOpenError,
	generateMlKemKeyPair,
	HYBRID_SCHEME,
	MLKEM768_CIPHERTEXT_BYTES,
	MLKEM768_PUBLIC_KEY_BYTES,
	MLKEM768_SECRET_KEY_BYTES,
	isValidMlKem768PublicKey,
	MLKEM_KEY_TAG,
	mlKemPublicKeyFromSecretKey,
	mlKemPublicKeyToBase64,
	parseMlKemPublicKeyBase64,
} from "./hybrid";
export {
	createMemoryHybridSeenStore,
	dropOldestKeys,
	forgetInTiers,
	HYBRID_INBOUND_SEEN_MAX,
	HYBRID_SEEN_MAX_ANSWERED_PEERS,
	HYBRID_SEEN_MAX_KEYS,
	HYBRID_SEEN_MAX_PEERS,
	type HybridSeenStore,
	type LearnedKey,
	recordInTiers,
	type SightingTiers,
	sightingInTiers,
	isSightingTime,
} from "./hybrid-seen";
export * from "./ids";
export * from "./keys";
export * from "./kinds";
export type { NostrTransportConfig } from "./nostr-transport";
export { NostrTransport } from "./nostr-transport";
export type { FetchByAuthorResult, FetchByFilterResult, RelayFailureKind } from "./relay-pool";
export {
	DEFAULT_POLL_LIMIT,
	fetchByAuthor,
	fetchByAuthorWithStatus,
	fetchByFilterWithStatus,
	pollInbox,
	publishToRelays,
} from "./relay-pool";
export * from "./relay-proxy";
export * from "./signer";
export {
	assertPublicHttpsUrl,
	assertPublicUrl,
	type UrlSafetyResult,
} from "./ssrf";
export { configureWebSocket, type WebSocketImpl } from "./ws";
