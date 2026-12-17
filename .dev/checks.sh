#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export CI=true
export HUSKY=0

if ! command -v pnpm >/dev/null 2>&1; then
  corepack enable
fi

unit_test_count=$(find tests/unit -type f \( -name '*.test.ts' -o -name '*.test.tsx' -o -name '*.test.mjs' \) 2>/dev/null | wc -l | tr -d ' ')
if [ "${unit_test_count}" -eq 0 ]; then
  echo "checks: no unit tests discovered under tests/unit" >&2
  exit 1
fi

# Install editor deps before root so root's `prepare` script finds editor's
# local vite binary instead of prompting via npx.
if [ -f editor/pnpm-lock.yaml ]; then
  (cd editor && pnpm install --frozen-lockfile)
fi

if [ -f pnpm-lock.yaml ]; then
  pnpm install --frozen-lockfile
else
  pnpm install
fi

pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test:unit
