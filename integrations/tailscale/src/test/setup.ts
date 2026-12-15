import { tmpdir } from "node:os";
import { join } from "node:path";

// A home directory that is never created. With no saved node in `<home>/.nostr-agx/tailscale`, the
// launcher takes a temporary state directory, whatever this machine has saved. A test that needs a
// saved node makes its own home.
const home = join(tmpdir(), `agx-tailscale-test-home-${process.pid}`);
process.env.HOME = home;
process.env.USERPROFILE = home;
