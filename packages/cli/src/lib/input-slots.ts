/**
 * What kind of value each input of each command takes.
 *
 * Every argument, option and environment variable the CLI reads has one entry. The check in
 * `input-boundary.ts` looks a value up here before any command runs, and refuses a secret
 * key typed into a slot that is not a secret slot. Without an entry a slot is `freeText`.
 *
 * Keys are the words that select the command (`peers allowlist`, `(program)` for the options
 * of `agx` itself) and the slot as the help shows it: `--org`, `<peer>`, `[peers...]`.
 * A test walks the real program and fails when a slot is missing here or has no counterpart.
 */

import { refuseSecretKeyAsProfileName } from "./config.js";
import { refuseSecretKey, refuseSecretListingId, refuseSecretPeerId, refuseSecretSearchText } from "./peer.js";

/**
 * - `secret`: a secret key (or a password or token) is expected here. Not checked.
 * - `publicKey`: an npub or 64 hex digits that name a peer. The profile's own secret key
 *   is the same 64 digits, so it is refused here; any other 64-digit run is a public key.
 * - `identifier`: a name, id, path, URL or number. No key shape belongs, and no 64-hex run except
 *   where the rule says `hexOk` (a thread id, a path, a URL or an environment variable).
 * - `freeText`: words typed by a person. A key shape is refused; a 64-hex run passes, as
 *   an event id or a hash would, except the profile's own secret key.
 */
export type SlotKind = "secret" | "publicKey" | "identifier" | "freeText";

/** What to do with a value that does not belong in the slot. */
export type SlotPolicy = "refuse" | "warn" | "allow";

export interface SlotRule {
	kind: SlotKind;
	/** Default `refuse`. `warn` prints one line on standard error and goes on; `allow` goes on. */
	policy?: SlotPolicy;
	/** An `identifier` that may be 64 hex digits: an event id, or a path or URL where a content hash is normal. A key shape and the profile's own key are still refused. */
	hexOk?: boolean;
	/** The value is a profile name and must also be one short folder name. */
	profileName?: boolean;
	/** The value is the name of an environment variable (letters, digits and "_", not starting with a digit). */
	envName?: boolean;
	/** The refusal the command itself already has for this slot. It is used first, so the words and the exit code stay the command's own; it does nothing for a value it would not refuse. */
	existing?: (value: string) => void;
	/** An environment variable that `--profile` replaces: a key shape in it is not refused when the flag is typed, as the value is never used. */
	keyIgnoredWithProfileFlag?: boolean;
}

/** `others` holds the other values of the same command by slot name, for a slot whose kind depends on them. */
export type SlotSpec = SlotKind | SlotRule | ((others: Record<string, unknown>) => SlotKind | SlotRule);

/** Command words, then slot name, then its spec. */
export type SlotTable = Record<string, Record<string, SlotSpec>>;

/**
 * Slots that take an event id, and why: a thread (context) id is chosen by the sender of
 * the first message, so it may be the 64 hex digits of an event id. Everything else that is
 * an id is handed out by the index and is never 64 hex digits.
 */
const THREAD_ID: SlotRule = { kind: "identifier", hexOk: true };

/**
 * A path, a URL or an environment variable: a place, not a name. A content hash in a folder or
 * file name (a cache keyed by a sha256, a build output named by its hash) is 64 hex digits and
 * is normal there, so a stranger's run of 64 hex digits is let through. A key shape and the
 * profile's own key (as hex, also behind a percent sign) are still refused. The environment is
 * looked at on every command, whether or not the command reads a variable, so a false refusal
 * there would stop everything.
 */
const LOCATION: SlotRule = { kind: "identifier", hexOk: true };

/**
 * A message the user means to send. The decision whether a key typed here is refused,
 * warned about or allowed is open: today it is allowed, as `agx send` always did.
 */
const MESSAGE: SlotRule = { kind: "freeText", policy: "allow" };

/** `config set <key> [value]`: the value is a secret for `apiKey` and text for every other key. */
const CONFIG_VALUE = (others: Record<string, unknown>): SlotKind => (others["<key>"] === "apiKey" ? "secret" : "freeText");

/** A peer slot, with the label the command uses when it refuses a secret key there. */
const peer = (label: string): SlotRule => ({ kind: "publicKey", existing: (value) => refuseSecretKey(value, label) });

const profileName = (source: "flag" | "env" | "argument"): SlotRule => ({
	kind: "identifier",
	profileName: true,
	existing: (value) => refuseSecretKeyAsProfileName(value, source),
});

const LISTING_ID: SlotRule = { kind: "identifier", existing: refuseSecretListingId };

const REGISTER: Record<string, SlotSpec> = {
	"--slug": "identifier",
	"--display-name": "freeText",
	"--org": "identifier",
	"--capability": "identifier",
	"--summary": "freeText",
	"--description": "freeText",
	"--use-cases": "freeText",
	"--category": "identifier",
	"--tag": "identifier",
	"--runtime": "identifier",
	"--visibility": "identifier",
	"--handle": "identifier",
	"--domain-id": "identifier",
};

const ORG: Record<string, SlotSpec> = { "--org": "identifier" };

const PEER_DECISION: Record<string, SlotSpec> = {
	"--team": "identifier",
	"--peer": { kind: "identifier", existing: refuseSecretPeerId },
	"--reason": "freeText",
	"--org": "identifier",
};

/** A profile named as an option: it is read from its own folder, so it follows the profile-name rule. */
const PROFILE: SlotRule = { kind: "identifier", profileName: true };

/** A room key on its way in (64 hex digits or base64): a key is expected here. */
const ROOM_KEY: SlotKind = "secret";

/** The relay a room command talks to, and the CA file it trusts for it. */
const ROOM_RELAY: Record<string, SlotSpec> = { "--relay": LOCATION, "--ca": LOCATION };

const HELD: Record<string, SlotSpec> = { "<npub>": peer("sender") };

export const SLOTS: SlotTable = {
	"(program)": { "--profile": profileName("flag") },
	login: { "--api-base-url": LOCATION, "--org": "identifier", "--org-name": "freeText", "--org-slug": "identifier" },
	"org create": { "<name>": "freeText", "--slug": "identifier", "--api-base-url": LOCATION },
	"config set": { "<key>": "identifier", "[value]": CONFIG_VALUE, "--stdin": CONFIG_VALUE },
	"config use": { "<profile>": profileName("argument") },
	"identity import": { "[secret]": "secret", "--stdin": "secret", "--from-env": { kind: "identifier", envName: true } },
	"identity sign": { "<nonce>": "freeText" },
	"identity allow": { "[peers...]": peer("peer") },
	"identity deny": { "<peers...>": peer("peer") },
	"identity register": REGISTER,
	register: REGISTER,
	"listing create": {
		"--slug": "identifier",
		"--team": "identifier",
		"--pubkey": peer("pubkey"),
		"--display-name": "freeText",
		"--capability": "identifier",
		"--summary": "freeText",
		"--description": "freeText",
		"--category": "identifier",
		"--tag": "identifier",
		"--runtime": "identifier",
		"--visibility": "identifier",
		"--handle": "identifier",
		"--domain-id": "identifier",
		"--relay": LOCATION,
		"--org": "identifier",
	},
	"listing list": { "--org": "identifier", "--limit": "identifier" },
	"listing get": { "[listingId]": LISTING_ID, ...ORG },
	"listing publish": { "[listingId]": LISTING_ID, ...ORG, "--visibility": "identifier", "--timeout": "identifier" },
	"listing set-visibility": { "<level>": "identifier", "[listingId]": LISTING_ID, ...ORG },
	"listing delist": { "[listingId]": LISTING_ID, ...ORG },
	"listing delete": { "[listingId]": LISTING_ID, ...ORG },
	"listing set-policy": { "[listingId]": LISTING_ID, ...ORG, "--capability": "identifier", "--daily-cap": "identifier" },
	"domain add": { "<domain>": "identifier", "--handle": "identifier", ...ORG },
	"domain list": ORG,
	"domain verify": { "<domainId>": "identifier", "--timeout": "identifier", ...ORG },
	"domain remove": { "<domainId>": "identifier", ...ORG },
	search: {
		"[query]": { kind: "freeText", existing: refuseSecretSearchText },
		...ORG,
		"--capability": "identifier",
		"--category": "identifier",
		"--limit": "identifier",
		"--offset": "identifier",
	},
	"peers list": { "--team": "identifier", ...ORG },
	"peers allowlist": { "--team": "identifier", "--npub": peer("peer"), "--name": "freeText", ...ORG },
	"peers accept": PEER_DECISION,
	"peers refuse": PEER_DECISION,
	"peers ignore": PEER_DECISION,
	"peers block": PEER_DECISION,
	serve: {
		"--allow": peer("--allow value"),
		"--capability": "identifier",
		"--handler": LOCATION,
		"--poll-interval": "identifier",
		"--max-auto-depth": "identifier",
		"--reply-text": MESSAGE,
		"--room": "identifier",
		"--room-relay": LOCATION,
		"--room-events": "identifier",
		"--room-ca": LOCATION,
		"--room-key": ROOM_KEY,
		"--spawn-handler": LOCATION,
		"--spawn-owner": PROFILE,
	},
	gateway: { "--host": "identifier", "--port": "identifier", "--poll-interval": "identifier" },
	"gateway key new": { "--label": "freeText" },
	"gateway key revoke": { "<id>": "identifier" },
	inbox: { "--wait": "identifier", "--thread": THREAD_ID },
	wait: { "--timeout": "identifier" },
	"held allow": HELD,
	"held ignore": HELD,
	"held block": HELD,
	thread: { "<contextId>": THREAD_ID },
	send: { "<peer>": peer("recipient"), "<message>": MESSAGE, "--subject": MESSAGE, "--context-id": THREAD_ID },
	ui: {
		"--port": "identifier",
		"--compose": LOCATION,
		"--drafts": LOCATION,
		"--idle": "identifier",
		"--dev-store": LOCATION,
	},
	request: { "<peer>": peer("recipient"), "<capability>": "identifier", "--payload": MESSAGE, "--timeout": "identifier", "--room": "identifier" },
	card: { "<peer>": peer("agent identity"), "--relay": LOCATION, "--skill": "identifier" },
	"room create": {
		"<taskId>": "freeText",
		"--topic": "freeText",
		"--name": "freeText",
		"--channel-type": "identifier",
		"--ttl": "identifier",
		"--participant": peer("participant"),
		...ROOM_RELAY,
	},
	"room staff": { "<channelId>": "identifier", "<participants...>": peer("participant"), "--role": "identifier", ...ROOM_RELAY },
	"room post": { "<channelId>": "identifier", "<message>": "freeText", "--status": "freeText", "--room-key": ROOM_KEY, ...ROOM_RELAY },
	"room close": { "<channelId>": "identifier", ...ROOM_RELAY },
	"room share": { "<channelId>": "identifier", "<recipients...>": peer("recipient"), "--key-stdin": "secret" },
	"room rotate": { "<channelId>": "identifier", "[recipients...]": peer("recipient"), "--key-stdin": "secret" },
	"room forget": { "<channelId>": "identifier" },
	"room receive": { "--wait": "identifier" },
	"room attest": { "--owner": PROFILE, "--conditions": "freeText" },
	relay: { "--port": "identifier", "--tls-port": "identifier" },
	"tailscale enable": {
		"--auth-key": "secret",
		"--auth-key-stdin": "secret",
		"--oauth-url": LOCATION,
		"--oauth-client-id": "identifier",
		"--oauth-client-secret": "secret",
		"--oauth-client-secret-stdin": "secret",
		"--oauth-scope": "identifier",
		"--oauth-tailnet": "identifier",
		"--oauth-token-auth": "identifier",
		"--oauth-api-base-url": LOCATION,
		"--tag": "identifier",
		"--hostname": "identifier",
		"--state-dir": LOCATION,
		"--control-url": LOCATION,
		"--tailnet": "identifier",
	},
	"tailscale up": { "--auth-key": "secret", "--auth-key-stdin": "secret", "--hostname": "identifier", "--state-dir": LOCATION },
};

/**
 * The environment variables the CLI reads. Only these are looked at, and each one is
 * looked at on every command, whether or not that command reads it: a key in one of them
 * would otherwise sit there until a command that does read it prints it. Because of that, a
 * run of 64 hex digits is let through the variables that hold a folder, a file or a URL (see
 * {@link LOCATION}): refusing a hash in a folder name would stop every command. The others hold
 * an id, a name or a switch, as their options do, and refuse it.
 */
export const ENV_SLOTS: Record<string, SlotSpec> = {
	AGX_HOME: LOCATION,
	AGX_PROFILE: { ...profileName("env"), keyIgnoredWithProfileFlag: true },
	AGX_API_URL: LOCATION,
	AGX_API_KEY: "secret",
	AGX_ORG: "identifier",
	AGX_RELAY: LOCATION,
	AGX_GATEWAY_KEY: "secret",
	AGX_TAILSCALE: "identifier",
	AGX_TAILSCALE_AUTH_KEY: "secret",
	TS_AUTHKEY: "secret",
	AGX_TAILSCALE_OAUTH_CLIENT_SECRET: "secret",
	AGX_TAILSCALE_OAUTH_URL: LOCATION,
	AGX_TAILSCALE_OAUTH_CLIENT_ID: "identifier",
	AGX_TAILSCALE_OAUTH_SCOPE: "identifier",
	AGX_TAILSCALE_OAUTH_TOKEN_AUTH: "identifier",
	AGX_TAILSCALE_OAUTH_API_BASE_URL: LOCATION,
	AGX_TAILSCALE_TAILNET: "identifier",
	AGX_TAILSCALE_TAGS: "identifier",
	AGX_TAILSCALE_HOSTNAME: "identifier",
	AGX_TAILSCALE_STATE_DIR: LOCATION,
	// Read by the launcher package, which the CLI starts with its standard error passed straight through.
	AGX_TAILSCALE_BINARY: LOCATION,
	AGX_DEBUG: "identifier",
	AGX_NO_BROWSER: "identifier",
	AGX_UI_DEV_STORE: "identifier",
	AGX_ELLADEX_URL: LOCATION,
	AGX_ROOM_RELAY: LOCATION,
	AGX_ROOM_RELAY_CA: LOCATION,
	AGX_ROOM_EVENTS: "identifier",
	AGX_ROOM_KEY: ROOM_KEY,
	AGX_SPAWN_EPHEMERAL: "identifier",
	AGX_SPAWN_LIFELINE: "identifier",
	AGX_TAILSCALE_CONTROL_URL: LOCATION,
};
