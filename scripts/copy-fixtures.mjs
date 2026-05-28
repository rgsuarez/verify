#!/usr/bin/env node
// Cross-platform fixture copy. Replaces the Unix-only
// `mkdir -p dist/fixtures && cp src/fixtures/*.pdf dist/fixtures/`
// shell pipeline so the `build` script works on Windows.

import { mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src", "fixtures");
const DEST = join(ROOT, "dist", "fixtures");

mkdirSync(DEST, { recursive: true });

let copied = 0;
for (const name of readdirSync(SRC)) {
  if (!name.endsWith(".pdf")) continue;
  copyFileSync(join(SRC, name), join(DEST, name));
  copied += 1;
}

console.log(`[copy-fixtures] copied ${copied} fixture(s) → ${DEST}`);
