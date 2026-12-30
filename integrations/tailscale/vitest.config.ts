import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Before any test module loads: a home directory that holds no saved node, so the tests
		// that start the launcher without a `stateDir` do not depend on this machine's own
		// `~/.nostr-agx/tailscale`.
		setupFiles: ["./src/test/setup.ts"],
	},
});
