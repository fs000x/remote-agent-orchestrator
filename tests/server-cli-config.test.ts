/**
 * System-level server deployments keep server.json outside the data dir
 * (`/etc/rao/server.json` + `/var/lib/rao`): `rao server init --config`
 * must persist link.publicAddress there, not in <data-dir>/server.json.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const CLI = join(process.cwd(), "dist", "cli.js");
let root = "";

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("server CLI config path", () => {
  it("rao server init persists --public-host into a config outside the data dir", () => {
    root = mkdtempSync(join(tmpdir(), "rao-srv-cfg-"));
    const dataDir = join(root, "var", "lib");
    const config = join(root, "etc", "rao", "server.json");
    const out = execFileSync(process.execPath, [
      CLI, "server", "init",
      "--data-dir", dataDir, "--config", config,
      "--admin-node", "n1", "--public-host", "10.0.0.5:9700", "--non-interactive",
    ], { encoding: "utf8", env: { ...process.env, RAO_STATE_DIR: join(root, "state") } });
    const parsed = JSON.parse(out) as { publicAddress: string; createdAdminBundle: boolean };
    expect(parsed.publicAddress).toBe("10.0.0.5:9700");
    expect(parsed.createdAdminBundle).toBe(true);
    expect(JSON.parse(readFileSync(config, "utf8")).link.publicAddress).toBe("10.0.0.5:9700");
    expect(existsSync(join(dataDir, "server-key.json"))).toBe(true);
    expect(existsSync(join(dataDir, "server.json"))).toBe(false);
  });
});
