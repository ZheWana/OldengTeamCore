#!/usr/bin/env node

import { readFile, stat } from "node:fs/promises";
import { verifyReleaseMetadata } from "./docs-checks.mjs";

const manifest = verifyReleaseMetadata({ tag: process.argv[2] });

const builtManifest = JSON.parse(await readFile("dist/manifest.json", "utf8"));
if (JSON.stringify(builtManifest) !== JSON.stringify(manifest)) throw new Error("dist/manifest.json differs from manifest.json");
for (const name of ["main.js", "manifest.json", "styles.css"]) {
  const info = await stat(`dist/${name}`);
  if (!info.isFile() || info.size === 0) throw new Error(`Missing release file: dist/${name}`);
}

console.log(`Release ${manifest.version} is internally consistent`);
