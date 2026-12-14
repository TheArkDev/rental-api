#!/bin/sh
# Offline test run against the project's own source with D1/R2 fakes (node:sqlite). Needs Node >= 22.13 and `npm install`.
# (If a test/shims/node_modules folder exists it is used instead of the real hono/zod packages.)
set -e
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(dirname "$HERE"); TMP=$(mktemp -d)
cp -r "$ROOT/src" "$ROOT/migrations" "$TMP/"; cp "$HERE"/*.ts "$TMP/"
if [ -d "$HERE/shims/node_modules" ]; then cp -r "$HERE/shims/node_modules" "$TMP/node_modules"; ln -s "$ROOT/node_modules/zod" "$TMP/node_modules/zod"; else ln -s "$ROOT/node_modules" "$TMP/node_modules"; fi
echo '{"type":"module","private":true}' > "$TMP/package.json"
cd "$TMP"
export NODE_NO_WARNINGS=1
"$ROOT/node_modules/.bin/tsx" unit.test.ts
"$ROOT/node_modules/.bin/tsx" e2e.test.ts 2>&1 | grep -v '^\[sms:\|^\[email:'
"$ROOT/node_modules/.bin/tsx" features.test.ts 2>&1 | grep -v '^\[sms:\|^\[email:'
rm -rf "$TMP"
