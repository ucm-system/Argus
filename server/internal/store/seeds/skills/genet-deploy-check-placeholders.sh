#!/usr/bin/env bash
# Scan a Genet values file for leftover <...> placeholders.
set -euo pipefail
if [[ $# -ne 1 ]]; then
  echo "usage: $0 <values.yaml>" >&2
  exit 2
fi
if [[ ! -f "$1" ]]; then
  echo "error: file not found: $1" >&2
  exit 2
fi
if grep -nE '<[^>]+>' "$1"; then
  echo "error: unresolved <...> placeholders remain; replace them with real values for your cluster" >&2
  exit 1
fi
echo "ok: no <...> placeholders found"
