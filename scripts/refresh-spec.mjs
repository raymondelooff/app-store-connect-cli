// Downloads Apple's OpenAPI specification (`specUrl` in forge.config.json) and
// writes it, unchanged, to openapi/openapi.json. Needs `unzip`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, fromRoot } from "./openapi.mjs";

const work = mkdtempSync(join(tmpdir(), "app-store-connect-spec-"));
try {
  const response = await fetch(config.specUrl);
  if (!response.ok) throw new Error(`${config.specUrl} answered ${response.status}`);
  const archive = join(work, "spec.zip");
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  const text = execFileSync("unzip", ["-p", archive, "*.json", "-x", "__MACOSX/*"], { encoding: "utf8", maxBuffer: 2 ** 28 });
  const spec = JSON.parse(text);
  if (typeof spec.openapi !== "string" || !spec.paths) throw new Error(`${config.specUrl} holds no OpenAPI document`);
  writeFileSync(fromRoot(config.spec), text);
  console.error(`wrote App Store Connect API ${spec.info.version} to ${config.spec}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
