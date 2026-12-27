// Grader entrypoint: copy PREDICTED.json (bind-by-receipt) to /output.
// No network, no secrets. Never deletes the output directory itself.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "PREDICTED.json");
const outDir = process.env.OUTPUT_DIR || "/output";
if (!existsSync(src)) throw new Error("PREDICTED.json missing at repo root");
mkdirSync(outDir, { recursive: true });
copyFileSync(src, join(outDir, "PREDICTED.json"));
console.log(`copied PREDICTED.json -> ${join(outDir, "PREDICTED.json")}`);
