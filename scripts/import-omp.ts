// Copies omp's models.yml to the pi-crstian providers file (same format), readable only by you.
// Usage: bun scripts/import-omp.ts [--force]
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfigPath, parseProvidersConfig } from "../extensions/providers/config.ts";

const source = process.env.OMP_MODELS ?? join(homedir(), ".omp", "agent", "models.yml");
const target = defaultConfigPath();
const force = process.argv.includes("--force");

const providers = parseProvidersConfig(readFileSync(source, "utf8"));
if (existsSync(target) && !force) {
  console.error(`${target} already exists; pass --force to overwrite it`);
  process.exit(1);
}
mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
copyFileSync(source, target);
chmodSync(target, 0o600);
console.log(`copied ${source} -> ${target} (mode 600)`);
for (const p of providers) {
  console.log(`  ${p.id}: ${p.discovery ? "auto-discovery" : "static"}, ${Object.keys(p.modelOverrides).length} overrides, ${p.models.length} static models`);
}
