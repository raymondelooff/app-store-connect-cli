// Generates everything that comes from Apple's specification:
//
//   src/api/               the API client, by Cloudflare Forge
//   src/cli/commands.json  the CLI's command table (scripts/cli-commands.mjs)
//
// Neither is committed: `npm run build` starts with this script.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandTable } from "./cli-commands.mjs";
import { config, fromRoot, loadOpenApi } from "./openapi.mjs";

const work = mkdtempSync(join(tmpdir(), "app-store-connect-cli-"));
try {
  const spec = loadOpenApi();
  const input = join(work, "openapi.json");
  writeFileSync(input, JSON.stringify(spec));

  const out = fromRoot(config.out);
  rmSync(out, { recursive: true, force: true });
  const forge = fromRoot("node_modules/@cloudflare/forge/bin/forge.cjs");
  execFileSync(process.execPath, [forge, "generate", "--input", input, "--target", "ts", "--out", out], { stdio: "inherit" });

  const table = commandTable(spec);
  writeFileSync(fromRoot(config.commands), JSON.stringify(table));
  const count = Object.values(table).reduce((sum, commands) => sum + Object.keys(commands).length, 0);
  console.error(`generated ${count} commands from App Store Connect API ${spec.info.version}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
