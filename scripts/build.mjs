// Bundles src/bin.ts, with the generated client and command table, into one
// file without dependencies: dist/app-store-connect.mjs.
import { chmodSync } from "node:fs";
import { build } from "esbuild";
import { fromRoot } from "./openapi.mjs";

const outfile = fromRoot("dist/app-store-connect.mjs");

await build({
  entryPoints: [fromRoot("src/bin.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minify: true,
  logLevel: "warning",
});

chmodSync(outfile, 0o755);
