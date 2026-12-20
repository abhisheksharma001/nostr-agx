import type { AgxPeerCard } from "@nostr-agx/core";
import type { Event } from "nostr-tools";
import { z } from "zod";
import { toNpub } from "./address";
import { HYBRID_ENCRYPTION } from "./encryption";
import { MLKEM768_PUBLIC_KEY_BYTES } from "./hybrid";
import { CARD_KIND, RELAY_LIST_KIND } from "./kinds";
import {
	fetchByAuthor,
	fetchByAuthorWithStatus,
	type RelayWebSocketSelector,
} from "./relay-pool";
import type { AgxSigner } from "./signer";
import { assertPublicUrl } from "./ssrf";
import {
	type AgentCardExtension,
	type AgentCardMetadataWarning,
	type AgentSkill,
	parseAgentCardMetadata,
} from "./typed-card";
import type { WebSocketImpl } from "./ws";

/**
 * NIP-AGX discovery: publish/resolve a signed, UNENCRYPTED Agent Card + NIP-65
 * relay list, and verify a peer's NIP-05 domain identity. Peer-controlled URLs
 * (relay lists, NIP-05 hosts) are SSRF-guarded before any dial/fetch.
 */

export const CARD_VERSION = "1.0.0";
export const TYPED_CARD_VERSION = "1.1.0";
/** Cap peer-advertised relays we'll accept (SSRF blast-radius + fan-out). */
const MAX_PEER_RELAYS = 10;
/** Cap DISTINCT peer-advertised relay candidates we'll even DNS-check, so a card
 * with thousands of failing `r` tags can't fan out into thousands of lookups. */
const MAX_PEER_CANDIDATES = 20;
/** Ceiling on a `.well-known/nostr.json` body we'll read. */
const MAX_NIP05_BYTES = 100_000;
/** Bounds on a peer's advertised `encryption` list. A scheme name is a short
 * identifier, so anything longer can never match one of ours. */
const MAX_PEER_ENCRYPTION_SCHEMES = 16;
const MAX_ENCRYPTION_SCHEME_CHARS = 64;

/** Attacker-controlled Agent Card content — validated, bounded, string-typed
 * before use (feeds capability matching + SSRF-guarded relay dials). */
const peerCardContentSchema = z.object({
	org: z.string().max(200).nullish(),
	nip05: z.string().max(253).nullish(),
	capabilities: z.array(z.string().max(200)).max(64).nullish(),
	relays: z.array(z.string().max(512)).max(MAX_PEER_RELAYS).nullish(),
	// Read entry by entry, so a later version's entry this one cannot read (an
	// object, a long name) never hides the schemes listed next to it: an entry
	// that is not a string of at most 64 characters is dropped, and the first 16
	// readable entries are kept. A value that is not an array at all becomes an
	// EMPTY list, not a missing one: a card that says something we cannot parse
	// has not told us it accepts the legacy scheme. No field, or `null`, stays
	// missing (legacy). The field never fails this whole parse, so it can never
	// hide the card's capabilities.
	encryption: z
		.unknown()
		.optional()
		.transform((value): string[] | null | undefined => {
			if (value === null || value === undefined) {
				return value;
			}
			if (!Array.isArray(value)) {
				return [];
			}
			return value
				.filter(
					(entry): entry is string =>
						typeof entry === "string" &&
						entry.length <= MAX_ENCRYPTION_SCHEME_CHARS,
				)
				.slice(0, MAX_PEER_ENCRYPTION_SCHEMES);
		}),
});

/** base64 (RFC 4648, padded) length of a 1,184-byte ML-KEM-768 key. */
const MLKEM768_PUBLIC_KEY_BASE64_CHARS = 4 * Math.ceil(MLKEM768_PUBLIC_KEY_BYTES / 3);

/** What a sender reads from a card to choose a scheme, on its own. */
const peerEncryptionSchema = z.object({
	encryption: peerCardContentSchema.shape.encryption,
	// Only the one key this build uses is read, bounded before decoding.
	encryptionKeys: z
		.object({
			[HYBRID_ENCRYPTION]: z
				.string()
				.max(MLKEM768_PUBLIC_KEY_BASE64_CHARS)
				.nullish()
				.catch(null),
		})
		.nullish()
		.catch(null),
});

export interface AgentCard {
	v: 1;
	org: string;
	npub: string;
	/** Claimed NIP-05 (`name@domain`); UNVERIFIED as published. */
	nip05: string | null;
	relays: string[];
	capabilities: string[];
	payloadTypes: string[];
	encryption: string[];
	/** Per-scheme public keys a sender needs, base64. Present only for an agent
	 * with hybrid on: `{ "nip44+mlkem768": <ML-KEM-768 encapsulation key> }`. */
	encryptionKeys?: Record<string, string>;
	version: string;
	skills?: AgentSkill[];
	extensions?: AgentCardExtension[];
}

type BuildCardParams = {
	org: string;
	pubkey: string;
	nip05?: string | null;
	relays: string[];
	capabilities: string[];
	payloadTypes: string[];
	encryption?: string[];
	/** This agent's ML-KEM-768 encapsulation key (1,184 bytes). When given, the
	 * card lists `nip44+mlkem768` first and publishes the key; a card cannot
	 * list that scheme without one. */
	mlKemPublicKey?: Uint8Array;
	skills?: AgentSkill[];
	extensions?: AgentCardExtension[];
};

/** Build an Agent Card object for the given identity/metadata. Typed metadata
 * the card rules refuse is left off (see {@link buildCardWithWarnings}); the
 * legacy fields are always published. */
export function buildCard(params: BuildCardParams): AgentCard {
	return buildCardWithWarnings(params).card;
}

/** {@link buildCard}, plus why any typed metadata was left off. An invalid
 * skill is dropped rather than stopping the card, so the legacy capabilities
 * stay discoverable. */
export function buildCardWithWarnings(params: BuildCardParams): {
	card: AgentCard;
	warnings: AgentCardMetadataWarning[];
} {
	const declaredExtensions = new Set(
		(params.extensions ?? []).map((extension) => extension.uri),
	);
	const typed = parseAgentCardMetadata(params, declaredExtensions);
	const hasTypedMetadata =
		typed.skills !== undefined || typed.extensions !== undefined;
	const { encryption, encryptionKeys } = cardEncryption(params);
	return {
		card: {
			v: 1,
			org: params.org,
			npub: toNpub(params.pubkey),
			nip05: params.nip05 ?? null,
			relays: params.relays,
			capabilities: params.capabilities,
			payloadTypes: params.payloadTypes,
			encryption,
			...(encryptionKeys ? { encryptionKeys } : {}),
			version: hasTypedMetadata ? TYPED_CARD_VERSION : CARD_VERSION,
			...(typed.skills === undefined ? {} : { skills: typed.skills }),
			...(typed.extensions === undefined
				? {}
				: { extensions: typed.extensions }),
		},
		warnings: typed.warnings ?? [],
	};
}

/** The card's `encryption` list and, with an ML-KEM key, its `encryptionKeys`.
 * Throws for a list that names hybrid with no key, or a key of the wrong size:
 * a card like that would make every hybrid sender refuse this agent. */
function cardEncryption(params: BuildCardParams): {
	encryption: string[];
	encryptionKeys?: Record<string, string>;
} {
	const listed = params.encryption ?? ["nip44"];
	const key = params.mlKemPublicKey;
	if (key === undefined) {
		if (listed.includes(HYBRID_ENCRYPTION)) {
			throw new Error(
				`An Agent Card cannot list ${HYBRID_ENCRYPTION} without this agent's ML-KEM-768 public key.`,
			);
		}
		return { encryption: listed };
	}
	if (!(key instanceof Uint8Array) || key.length !== MLKEM768_PUBLIC_KEY_BYTES) {
		throw new Error(
			`An Agent Card's ML-KEM-768 public key must be ${MLKEM768_PUBLIC_KEY_BYTES} bytes.`,
		);
	}
	return {
		encryption: [
			HYBRID_ENCRYPTION,
			...listed.filter((s) => s !== HYBRID_ENCRYPTION),
		],
		encryptionKeys: { [HYBRID_ENCRYPTION]: bytesToBase64(key) },
	};
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary);
}

/** Canonical padded base64 of exactly `length` bytes, or null. */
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
	// atob tolerates missing padding and stray trailing bits: one spelling only.
	return bytesToBase64(bytes) === text ? bytes : null;
}

/** Sign a replaceable Agent Card event (kind 11337, UNENCRYPTED). */
export function signCardEvent(
	signer: AgxSigner,
	card: AgentCard,
	nowSec: number,
): Promise<Event> {
	return signer.signEvent({
		kind: CARD_KIND,
		created_at: nowSec,
		tags: card.nip05 ? [["nip05", card.nip05]] : [],
		content: JSON.stringify(card),
	});
}

/** Sign a NIP-65 relay-list event (kind 10002). */
export function signRelayListEvent(
	signer: AgxSigner,
	relays: string[],
	nowSec: number,
): Promise<Event> {
	return signer.signEvent({
		kind: RELAY_LIST_KIND,
		created_at: nowSec,
		tags: relays.map((r) => ["r", r]),
		content: "",
	});
}

/** Peer relays plus the public addresses they were vetted against. */
export interface ResolvedPeerRelays {
	relays: string[];
	/** hostname → public addresses from the SSRF guard. A caller dialing through
	 * a remote-DNS SOCKS proxy must pin these; otherwise the proxy can resolve
	 * the hostname again to a tailnet/private address (DNS rebinding). */
	pins: Map<string, string[]>;
	/** The relays among `relays` that the peer writes to: marked `write`, or not
	 * marked at all (NIP-65: no marker means both). NIP-65 says to download
	 * events FROM a user, such as its Agent Card, from these. Absent from a
	 * resolver that does not report it, which reads as none. */
	outbox?: string[];
}

/** Resolve a peer's advertised relays (NIP-65). SSRF-guarded (public `wss://`)
 * and capped, since each becomes an outbound dial. Also returns the addresses
 * the guard approved, so a proxied transport can avoid a second DNS lookup. */
export async function resolvePeerRelaysWithPins(
	pubkey: string,
	relays: string[],
	signer?: AgxSigner,
	ws?: WebSocketImpl,
): Promise<ResolvedPeerRelays> {
	const empty = { relays: [] as string[], pins: new Map<string, string[]>() };
	if (relays.length === 0) {
		return empty;
	}
	const events = await fetchByAuthor({
		relays,
		author: pubkey,
		kinds: [RELAY_LIST_KIND],
		limit: 1,
		signer,
		ws,
	});
	const latest = events[0];
	if (!latest) {
		return empty;
	}
	// Dedupe + CAP the candidate set BEFORE the guard, so a card advertising
	// thousands of failing `r` tags can't fan out into thousands of DNS lookups.
	const candidates: string[] = [];
	const seen = new Set<string>();
	// URLs a tag marks `write` or leaves unmarked (a URL listed twice counts
	// once, as outbox if either tag says so). Any other marker is not outbox.
	const writes = new Set<string>();
	for (const t of latest.tags) {
		if (t[0] !== "r" || typeof t[1] !== "string") {
			continue;
		}
		if (t[2] === undefined || t[2] === "write") {
			writes.add(t[1]);
		}
		if (seen.has(t[1])) {
			continue;
		}
		seen.add(t[1]);
		candidates.push(t[1]);
		if (candidates.length >= MAX_PEER_CANDIDATES) {
			break;
		}
	}
	const safe: string[] = [];
	const pins = new Map<string, string[]>();
	for (const url of candidates) {
		if (safe.length >= MAX_PEER_RELAYS) {
			break;
		}
		const check = await assertPublicUrl(url, { protocols: ["wss:"] });
		if (!check.ok || !check.addresses?.length) {
			continue;
		}
		safe.push(url);
		let host: string;
		try {
			host = new URL(url).hostname.toLowerCase();
		} catch {
			// assertPublicUrl already parsed it; this is only a defensive guard.
			continue;
		}
		const existing = pins.get(host);
		pins.set(host, existing ? [...existing, ...check.addresses] : check.addresses);
	}
	return { relays: safe, pins, outbox: safe.filter((url) => writes.has(url)) };
}

/** Resolve only the URLs. Kept for callers that do not dial through a proxy. */
export async function resolvePeerRelays(
	pubkey: string,
	relays: string[],
	signer?: AgxSigner,
	ws?: WebSocketImpl,
): Promise<string[]> {
	return (await resolvePeerRelaysWithPins(pubkey, relays, signer, ws)).relays;
}

/** A peer's Agent Card, as {@link resolvePeerCard} returns it. */
export type PeerCard = AgxPeerCard;

/** Resolve a peer's Agent Card. Best-effort; null when none/malformed. */
export async function resolvePeerCard(
	pubkey: string,
	relays: string[],
	signer?: AgxSigner,
	ws?: WebSocketImpl,
): Promise<PeerCard | null> {
	if (relays.length === 0) {
		return null;
	}
	const events = await fetchByAuthor({
		relays,
		author: pubkey,
		kinds: [CARD_KIND],
		limit: 1,
		signer,
		ws,
	});
	return parsePeerCard(events[0]);
}

/**
 * {@link resolvePeerCard}, plus whether any relay could be read at all.
 * `reachable: false` means "unknown", not "no card": a caller that would act
 * irreversibly on a missing card (drop a first contact) must not treat a relay
 * outage as the sender having none.
 */
export async function resolvePeerCardWithStatus(
	pubkey: string,
	relays: string[],
	signer?: AgxSigner,
	ws?: WebSocketImpl,
	options?: {
		/** Also return the card's encryption fields, read on their own (see
		 * {@link parsePeerEncryption}). */
		withEncryption?: boolean;
		/** Picks the socket per relay: for a peer's own relays, which a relay
		 * proxy must not resolve a second time. */
		wsForRelay?: RelayWebSocketSelector;
	},
): Promise<{
	card: PeerCard | null;
	reachable: boolean;
	/** With `withEncryption` only: null when no card was found. */
	encryption?: PeerEncryption | null;
	/** With `withEncryption` only: every relay asked answered. "No card" from
	 * some relays only may just mean the one holding it was slow. */
	complete?: boolean;
}> {
	if (relays.length === 0) {
		return {
			card: null,
			reachable: false,
			...(options?.withEncryption ? { encryption: null, complete: false } : {}),
		};
	}
	const { events, answered } = await fetchByAuthorWithStatus({
		relays,
		author: pubkey,
		kinds: [CARD_KIND],
		limit: 1,
		signer,
		ws,
		...(options?.wsForRelay ? { wsForRelay: options.wsForRelay } : {}),
	});
	return {
		card: parsePeerCard(events[0]),
		reachable: answered > 0,
		...(options?.withEncryption
			? {
					encryption: parsePeerEncryption(events[0]),
					complete: answered >= relays.length,
				}
			: {}),
	};
}

/** What a sender needs from a peer's card to choose an encryption scheme. */
export interface PeerEncryption {
	/** The card's `encryption` list; undefined when the card has no such field
	 * (legacy), empty when it lists none or the list could not be read. */
	schemes?: string[];
	/** The card's ML-KEM-768 encapsulation key for `nip44+mlkem768`: exactly
	 * 1,184 bytes from canonical base64, or null when absent or not that. Only
	 * its length is checked here; FIPS 203's modulus check runs when a seal is
	 * built to it. */
	mlKem768PublicKey: Uint8Array | null;
	/** The card event's `created_at`: what the no-downgrade rule compares. */
	createdAt: number;
}

/**
 * Read only the encryption fields of a card EVENT, with their own bounded
 * schema, independent of every other field. A card that {@link parsePeerCard}
 * drops for an unrelated field (a long `org`, too many capabilities) still
 * says which schemes it wants, so a sender never reads such a card as legacy
 * `nip44` when it lists something stronger (NOS-30 review S2). Null when there
 * is no card or its content is not a JSON object.
 */
export function parsePeerEncryption(
	latest: Event | undefined,
): PeerEncryption | null {
	if (!latest) {
		return null;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(latest.content);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return null;
	}
	const parsed = peerEncryptionSchema.safeParse(raw);
	if (!parsed.success) {
		return null;
	}
	const { encryption, encryptionKeys } = parsed.data;
	const keyText = encryptionKeys?.[HYBRID_ENCRYPTION];
	return {
		...(encryption == null ? {} : { schemes: encryption }),
		mlKem768PublicKey:
			typeof keyText === "string"
				? base64ToBytes(keyText, MLKEM768_PUBLIC_KEY_BYTES)
				: null,
		createdAt: latest.created_at,
	};
}

/** Parse a card EVENT (kind 11337) into a {@link PeerCard}. Null when absent
 * or malformed. Exported for the capability scan (dispatch by kind needs the
 * same validated parsing a per-author lookup uses). */
export function parsePeerCard(latest: Event | undefined): PeerCard | null {
	if (!latest) {
		return null;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(latest.content);
	} catch {
		return null;
	}
	// The card is attacker-controlled JSON — validate before use. A malformed or
	// oversize card (e.g. non-string capability elements that would crash the
	// capability matcher) is ignored rather than trusted.
	const parsed = peerCardContentSchema.safeParse(raw);
	if (!parsed.success) {
		return null;
	}
	const c = parsed.data;
	const typed = parseAgentCardMetadata(raw);
	return {
		displayName: c.org ? c.org.slice(0, 120) : null,
		capabilities: c.capabilities ?? [],
		nip05: c.nip05 ?? null,
		// Only when the card has the field: no field reads as legacy `["nip44"]`.
		...(c.encryption == null ? {} : { encryption: c.encryption }),
		...(typed.skills === undefined ? {} : { skills: typed.skills }),
		...(typed.extensions === undefined
			? {}
			: { extensions: typed.extensions }),
		...(typed.warnings === undefined
			? {}
			: { typedMetadataWarnings: typed.warnings }),
	};
}

/**
 * Resolve + VERIFY a peer's NIP-05 identity: the peer's card claims `name@domain`;
 * trust it only if `https://domain/.well-known/nostr.json?name=<name>` maps that
 * name back to the peer's pubkey. SSRF-guarded, timeout + size-capped, best-effort.
 */
export async function resolveNip05(params: {
	pubkey: string;
	relays: string[];
	signer?: AgxSigner;
	ws?: WebSocketImpl;
}): Promise<{
	nip05: string;
	nip05Domain: string;
	nip05Verified: true;
} | null> {
	const card = await resolvePeerCard(
		params.pubkey,
		params.relays,
		params.signer,
		params.ws,
	);
	const claimed = card?.nip05;
	if (!claimed) {
		return null;
	}
	const at = claimed.indexOf("@");
	if (at <= 0) {
		return null;
	}
	const parsed = parseNip05(claimed);
	if (!parsed) {
		return null;
	}
	const verified = await fetchNip05Pubkey(parsed.name, parsed.domain);
	if (verified !== params.pubkey) {
		return null;
	}
	return {
		nip05: claimed,
		nip05Domain: parsed.domain,
		nip05Verified: true,
	};
}

/** Split + validate a `name@domain` NIP-05 identifier. Null when malformed. The
 * domain is lowercased; the name keeps its case (NIP-05 `names` keys are
 * case-sensitive). */
export function parseNip05(
	identifier: string,
): { name: string; domain: string } | null {
	const at = identifier.indexOf("@");
	if (at <= 0) {
		return null;
	}
	const name = identifier.slice(0, at);
	const domain = identifier.slice(at + 1).toLowerCase();
	if (!/^[a-z0-9._-]+$/i.test(name) || !/^[a-z0-9.-]+$/.test(domain)) {
		return null;
	}
	return { name, domain };
}

/**
 * Resolve `https://<domain>/.well-known/nostr.json?name=<name>` to the pubkey the
 * domain publishes for that name — the NIP-05 primitive. Returns lowercase hex, or
 * null when the host is unsafe/unreachable, the response is malformed, or the name
 * is absent.
 *
 * This is the portable half of domain identity: a caller proves "domain X vouches
 * for pubkey P" by comparing this result to P, and ANY party can re-run the same
 * check independently. Peer-controlled URL, so it is SSRF-guarded, redirect-refusing,
 * timeout-bounded and size-capped.
 */
export async function fetchNip05Pubkey(
	name: string,
	domain: string,
): Promise<string | null> {
	const url = `https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(name)}`;
	const guard = await assertPublicUrl(url, { protocols: ["https:"] });
	if (!guard.ok) {
		return null;
	}
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 5_000);
	try {
		const res = await fetch(url, {
			redirect: "error",
			signal: controller.signal,
			headers: { accept: "application/json" },
		});
		if (!res.ok) {
			return null;
		}
		const lengthHeader = res.headers.get("content-length");
		if (lengthHeader && Number(lengthHeader) > MAX_NIP05_BYTES) {
			return null;
		}
		// Read with a RUNNING byte cap and abort — a chunked response omits
		// content-length, and `res.text()` would buffer the whole (peer-controlled)
		// body before any length check.
		const text = await readBodyCapped(res, MAX_NIP05_BYTES);
		if (text === null) {
			return null;
		}
		const json = JSON.parse(text) as { names?: Record<string, string> };
		const mapped = json.names?.[name];
		return typeof mapped === "string" ? mapped.toLowerCase() : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timeout);
	}
}

/** Read a response body as text, aborting once `maxBytes` is exceeded. Returns
 * null if the cap is hit or the body can't be read. */
async function readBodyCapped(
	res: Response,
	maxBytes: number,
): Promise<string | null> {
	const reader = res.body?.getReader();
	if (!reader) {
		return null;
	}
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			if (value) {
				received += value.byteLength;
				if (received > maxBytes) {
					await reader.cancel();
					return null;
				}
				chunks.push(value);
			}
		}
	} catch {
		return null;
	}
	const total = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		total.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(total);
}
