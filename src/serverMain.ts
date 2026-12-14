#!/usr/bin/env node
/**
 * rao-server — the equivalent entry point of `rao server` for service
 * managers (DESIGN-V2 §14.1): only the server role is loaded.
 */
import { main } from "./cli.js";

main(["server", ...process.argv.slice(2)])
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
