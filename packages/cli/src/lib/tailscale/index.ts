import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RelayProxyHandle, RelayProxyInput } from "@nostr-agx/nostr";
import type { Profile } from "../config.js";
import { configError } from "../errors.js";
import { agxHome, ensureDir } from "../paths.js";
import { runtime } from "../runtime.js";
import { rememberSecret } from "../secrets.js";
import { asCliError, type TailscaleOAuthOptions } from "./auth.js";
import { loadTailscaleSecret } from "./credentials.js";
import {
	loadTailscaleSdk,
	type TailscaleExit,
	type TailscaleRelayConfig,
	type TailscaleStarter,
} from "./sdk.js";

export {
	DEFAULT_TAILSCALE_OAUTH_TAGS,
	isWellFormedTailscaleAuthKey,
	oauthAuthKey,
	resolveTailscaleAuthKey,
	type ResolvedAuthKey,
	type TailscaleOAuthOptions,
} from "./auth.js";
export { setTailscaleSdkLoaderForTests, type TailscaleExit } from "./sdk.js";
export {
	forgetTailscaleSecret,
	loadTailscaleSecret,
	saveTailscaleSecret,
	type TailscaleSecret,
} from "./credentials.js";

/** Proxy URLs now carry per-run SOCKS credentials. Never print the raw URL:
 * it is a bearer credential for this node's tailnet identity. */
export function displayTailscaleProxyUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (!parsed.username && !parsed.password) {
			return url;
		}
		parsed.username = "redacted";
		parsed.password = "";
		return parsed.toString();
	} catch {
		return "[redacted proxy URL]";
	}
}

/** The launcher's end, in words: "exit code 7" or "signal SIGKILL". */
export function describeTailscaleExit(exit: TailscaleExit): string {
	return exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
}

/**
 * Whether the launcher ended the way a stop request ends it, not by crashing.
 * It catches SIGINT and SIGTERM and exits 0, so a Ctrl-C or a systemd stop
 * that reaches it first ends it with 0; a signal that lands before it catches
 * them ends it with that signal.
 */
export function isNormalTailscaleStop(exit: TailscaleExit): boolean {
	return exit.code === 0 || exit.signal === "SIGINT" || exit.signal === "SIGTERM";
}

/** Whether a command should use the profile's Tailscale integration. */
export function tailscaleRequested(
	profile: Profile,
	options: { tailscale?: boolean; withoutTailscale?: boolean } = {},
): boolean {
	if (options.withoutTailscale) {
		return false;
	}
	return options.tailscale === true || profile.tailscale.enabled;
}

export interface TailscaleUseOptions {
	tailscale?: boolean;
	withoutTailscale?: boolean;
	/** One-off key from a command flag; never persisted. */
	authKey?: string | null;
	/** Called if the launcher ends on its own (not through `stop()`). */
	onTailscaleExit?: (exit: TailscaleExit) => void;
}

let testStarter: TailscaleStarter | undefined;

/** Tests inject a fake bundled launcher through here. */
export function setTailscaleStarterForTests(
	starter?: TailscaleStarter,
): () => void {
	const previous = testStarter;
	testStarter = starter;
	return () => {
		testStarter = previous;
	};
}

export function defaultTailscaleHostname(profileName: string): string {
	const safe = profileName
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `agx-${safe || "agent"}`;
}

/**
 * A private state dir for one node, under AGX_HOME rather than the real home
 * (so `AGX_HOME` sandboxes and profiles cannot share an enrolled identity).
 * tsnet ignores an auth key once its state holds a node, which would leave old
 * tags in place; a fresh dir per run keeps the "--state-dir default: fresh per
 * run" promise honest.
 */
function createRunStateDir(): string {
	const parent = join(agxHome(), "tailscale-runs");
	ensureDir(parent);
	const dir = mkdtempSync(join(parent, "node-"));
	// mkdtemp already uses 0700 on POSIX; chmod explicitly because this dir
	// holds the new node's private key, not just scratch state.
	ensureDir(dir);
	return dir;
}

function removeRunStateDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

/**
 * Make sure a run's state dir does not outlive the process. The caller removes
 * it with the returned function once the node is stopped; if that never
 * happens, it is removed (synchronously, best effort) when the process ends.
 * "exit" runs for process.exit(), including serve's second Ctrl-C, for an
 * uncaught exception and for an unhandled rejection. A signal with no handler,
 * SIGKILL, running out of memory and process.abort() end a process without it.
 */
function removeRunStateDirAtExit(dir: string): () => void {
	const atExit = (): void => {
		try {
			removeRunStateDir(dir);
		} catch {
			// Nothing more can be done while the process is ending.
		}
	};
	process.on("exit", atExit);
	return () => {
		removeRunStateDir(dir);
		// A removal that failed above stays registered, so the exit tries once more.
		process.off("exit", atExit);
	};
}

function envValue(name: string): string | null {
	const value = process.env[name]?.trim();
	return value ? value : null;
}

/** Hosts a plain `http:` control URL may use: a Headscale on this machine, or
 * one on a private address this machine reaches as itself. Anything else
 * must be `https:`, so a control URL never ships a node's identity in the
 * clear across a real network. */
function isLoopbackHost(host: string): boolean {
	return (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host === "[::1]" ||
		host === "::1" ||
		host.endsWith(".localhost")
	);
}

/**
 * Validate a control server URL: `https:` anywhere, `http:` on loopback only.
 * Returns the URL trimmed, or null for an empty value (nothing configured).
 * A malformed or non-https URL is a configuration error naming where the
 * value came from.
 */
export function validateControlUrl(
	value: unknown,
	source: string,
): string | null {
	if (typeof value !== "string" || value.trim() === "") {
		return null;
	}
	const trimmed = value.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw configError(
			`${source} is not a valid URL: ${trimmed.slice(0, 100)}.`,
			"Use the control server's base URL, for example:\n    agx tailscale enable --control-url https://headscale.internal:443",
		);
	}
	if (parsed.protocol === "https:") {
		return trimmed;
	}
	if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
		return trimmed;
	}
	throw configError(
		`${source} must be https, or http on a loopback host (localhost, 127.0.0.1, ::1) — not ${parsed.protocol}//${parsed.hostname}.`,
		"A control URL carries this node's identity; it must not cross a real network unencrypted. Put TLS in front of the control server and use https.",
	);
}

/**
 * The control server for this profile's node: `AGX_TAILSCALE_CONTROL_URL`
 * wins over the profile's stored value; neither set means Tailscale's own
 * control plane (null). Invalid in either place is a configuration error.
 */
export function controlUrlFor(
	profileName: string,
	profile: Profile,
): string | null {
	const fromEnv = validateControlUrl(
		process.env.AGX_TAILSCALE_CONTROL_URL,
		"AGX_TAILSCALE_CONTROL_URL",
	);
	if (fromEnv) {
		return fromEnv;
	}
	return validateControlUrl(
		profile.tailscale.controlUrl,
		`controlUrl of profile "${profileName}"`,
	);
}

/**
 * Resolve the profile into SDK launcher config. The key is a lazy provider:
 * environment and stored keys win over OAuth, and the minted key (if any) is
 * remembered for output redaction. Nothing here starts a node or makes a
 * network call — the SDK only resolves the provider when a proxy is created.
 */
export async function tailscaleConfigForProfile(
	profileName: string,
	profile: Profile,
	options: TailscaleUseOptions = {},
): Promise<TailscaleRelayConfig> {
	const sdk = await loadTailscaleSdk();
	const secret = loadTailscaleSecret(profileName);
	const oauth =
		profile.tailscale.authMode === "oauth" ? oauthFor(profileName, profile) : null;
	const explicit = options.authKey?.trim() || null;
	const storedKey =
		!explicit && profile.tailscale.authMode === "key" ? secret.authKey : null;

	const provider = sdk.firstAuthKey(
		explicit ? sdk.staticAuthKey(explicit) : null,
		sdk.environmentAuthKey({
			names: ["AGX_TAILSCALE_AUTH_KEY", "TS_AUTHKEY"],
		}),
		storedKey ? sdk.staticAuthKey(storedKey) : null,
		oauth
			? sdk.oauthAuthKey({
					...oauth,
					scope: oauth.scope ?? undefined,
					fetch: runtime().fetch,
				})
			: null,
	);
	const keyProvider = sdk.customAuthKey(async () => {
		const key = await provider.resolve();
		if (key) {
			rememberSecret(key);
		}
		return key;
	}, "profile");

	return {
		authKey: keyProvider,
		hostname: profile.tailscale.hostname ?? defaultTailscaleHostname(profileName),
		stateDir: profile.tailscale.stateDir ?? undefined,
		ephemeral: profile.tailscale.ephemeral,
		controlUrl: controlUrlFor(profileName, profile) ?? undefined,
		start: testStarter,
	};
}

/**
 * Start this profile's SDK-managed tsnet node and return its loopback SOCKS5
 * proxy. The caller owns the handle and must `stop()` it; in transports that is
 * handled by `NostrTransport`.
 */
export async function startTailscaleForProfile(
	profileName: string,
	profile: Profile,
	options: TailscaleUseOptions = {},
): Promise<RelayProxyHandle> {
	const config = await tailscaleConfigForProfile(profileName, profile, options);
	// An explicit state dir is the operator asking to reuse a node. Otherwise
	// give this run its own and delete it when the node is stopped.
	const runStateDir = config.stateDir ? undefined : createRunStateDir();
	const removeRunDir = runStateDir ? removeRunStateDirAtExit(runStateDir) : undefined;
	if (runStateDir) {
		config.stateDir = runStateDir;
	}
	try {
		const { startTailscaleRelayProxy } = await loadTailscaleSdk();
		const proxy = await startTailscaleRelayProxy(config);
		if (options.onTailscaleExit) {
			// A released SDK older than onExit (0.10.0 and before) returns a
			// handle without it: run as before, with no exit watch.
			proxy.onExit?.(options.onTailscaleExit);
		}
		if (!removeRunDir) {
			return proxy;
		}
		let stopping: Promise<void> | undefined;
		return {
			url: proxy.url,
			stop(): Promise<void> {
				stopping ??= (async () => {
					try {
						await proxy.stop();
					} finally {
						removeRunDir();
					}
				})();
				return stopping;
			},
		};
	} catch (error) {
		removeRunDir?.();
		throw asCliError(error);
	}
}

/**
 * The lazy `relayProxy` input for `NostrTransport.create`. Returns `undefined`
 * when this run does not use Tailscale, so non-Tailscale runs are untouched.
 */
export function tailscaleRelayProxyForProfile(
	profileName: string,
	profile: Profile,
	options: TailscaleUseOptions = {},
): RelayProxyInput | undefined {
	if (!tailscaleRequested(profile, options)) {
		return undefined;
	}
	return () => startTailscaleForProfile(profileName, profile, options);
}

function oauthFor(
	profileName: string,
	profile: Profile,
): TailscaleOAuthOptions {
	const secret = loadTailscaleSecret(profileName);
	const config = profile.tailscale.oauth;
	const clientId =
		envValue("AGX_TAILSCALE_OAUTH_CLIENT_ID") ?? config.clientId;
	const clientSecret =
		envValue("AGX_TAILSCALE_OAUTH_CLIENT_SECRET") ?? secret.oauthClientSecret;
	if (!clientId || !clientSecret) {
		throw configError(
			`Profile "${profileName}" asks for Tailscale OAuth, but has no ${clientId ? "client secret" : "client id"}.`,
			"Configure both, keeping the secret on stdin:\n    printf %s \"$CLIENT_SECRET\" | agx tailscale enable --oauth-client-id <id> --oauth-client-secret-stdin",
		);
	}
	const tokenAuth =
		envValue("AGX_TAILSCALE_OAUTH_TOKEN_AUTH") ?? config.tokenAuth;
	if (tokenAuth !== "basic" && tokenAuth !== "post") {
		throw configError(
			`The Tailscale OAuth token-auth method must be basic or post, not ${JSON.stringify(tokenAuth)}.`,
			"agx tailscale enable --oauth-token-auth basic",
		);
	}
	const tagsEnv = envValue("AGX_TAILSCALE_TAGS");
	return {
		tokenUrl: envValue("AGX_TAILSCALE_OAUTH_URL") ?? config.tokenUrl,
		tokenAuth,
		clientId,
		clientSecret,
		scope: envValue("AGX_TAILSCALE_OAUTH_SCOPE") ?? config.scope,
		tailnet: envValue("AGX_TAILSCALE_TAILNET") ?? config.tailnet,
		apiBaseUrl:
			envValue("AGX_TAILSCALE_OAUTH_API_BASE_URL") ?? config.apiBaseUrl,
		tags: tagsEnv
			? tagsEnv.split(",").map((tag) => tag.trim()).filter(Boolean)
			: config.tags,
	};
}

export interface TailscaleStatusInfo {
	enabled: boolean;
	authMode: "key" | "oauth";
	/** Credentials are present; nothing has been validated against Tailscale. */
	authReady: boolean;
	storedAuthKey: boolean;
	storedOAuthClientSecret: boolean;
	hostname: string;
	stateDir: string | null;
	ephemeral: boolean;
	/** The control server this node joins, or null for Tailscale's own. */
	controlUrl: string | null;
}

/** Describe the profile's opt-in and credential readiness without starting a node. */
export function tailscaleStatusForProfile(
	profileName: string,
	profile: Profile,
): TailscaleStatusInfo {
	const secrets = loadTailscaleSecret(profileName);
	const envKey = Boolean(envValue("AGX_TAILSCALE_AUTH_KEY") ?? envValue("TS_AUTHKEY"));
	const oauthId = Boolean(
		envValue("AGX_TAILSCALE_OAUTH_CLIENT_ID") ?? profile.tailscale.oauth.clientId,
	);
	const oauthSecret = Boolean(
		envValue("AGX_TAILSCALE_OAUTH_CLIENT_SECRET") ?? secrets.oauthClientSecret,
	);
	const authReady = !profile.tailscale.enabled
		? false
		: profile.tailscale.authMode === "oauth"
			? oauthId && oauthSecret
			: envKey || Boolean(secrets.authKey);
	return {
		enabled: profile.tailscale.enabled,
		authMode: profile.tailscale.authMode,
		authReady,
		storedAuthKey: Boolean(secrets.authKey),
		storedOAuthClientSecret: Boolean(secrets.oauthClientSecret),
		hostname: profile.tailscale.hostname ?? defaultTailscaleHostname(profileName),
		stateDir: profile.tailscale.stateDir,
		ephemeral: profile.tailscale.ephemeral,
		controlUrl: controlUrlFor(profileName, profile),
	};
}
