#!/usr/bin/env bash
# Builds the app and writes the deployable folder ../app (committed, so the bundle deploys without a local build).
# Why prebuilt: the Databricks Apps npm proxy doesn't serve some of the spreadsheet engine's (Univer) transitive
# packages, so the client is bundled here and the deployed package installs only the server's runtime
# dependencies (@databricks/appkit, zod).
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
OUT=../app
rm -rf "$OUT" && mkdir -p "$OUT/client"
cp -R dist "$OUT/dist"
cp -R client/dist "$OUT/client/dist"
cp -R config "$OUT/config"
cp app.yaml appkit.plugins.json "$OUT/"
node -e '
const p = require("./package.json");
const keep = ["@databricks/appkit", "zod"];
const out = { name: p.name, version: p.version, type: p.type, main: p.main, private: true,
  scripts: { start: p.scripts.start },
  dependencies: Object.fromEntries(keep.map((k) => [k, p.dependencies[k]])) };
require("fs").writeFileSync(process.argv[1] + "/package.json", JSON.stringify(out, null, 2) + "\n");
' "$OUT"
echo "app folder ready: $(du -sh "$OUT" | cut -f1)"
