#!/bin/sh
# Release hygiene scan for the public hydration package: fails if private paths, host names, internal project
# names, credentials-looking strings, third-party snippets we may not ship or data files appear.
# Usage (repo root): sh tests/hydration/release_scan.sh
cd "$(dirname "$0")/../.." || exit 2
PATTERN='/home/|C:\Users|H:\|egidinode|erathostenes|AtlasBot|P15|Clef|Jobsearch|__atlas__|\.parquet|nvapi|AIza|Bearer [A-Za-z0-9._-]{20,}|OpenPostings|Masterjx9|BrassRing|brassring|hydration_triage|draft_impl|Blackwave|blackwave|static_stapply|Astra|README_CODE_REVIEW|made-eures'
hits=$(grep -rnIE --exclude='release_scan.sh' --exclude-dir=__pycache__ --exclude='*.pyc' "$PATTERN" jobcrawl/hydration tests/hydration 2>/dev/null)
if [ -n "$hits" ]; then
  echo "release scan FAILED:"; echo "$hits"; exit 1
fi
# no non-stdlib imports inside the package (duckdb / yaml stay out; yaml is a lazy optional in board_config/incremental_state only)
bad=$(grep -rnE '^\s*(import|from)\s+(duckdb|numpy|pandas|pyarrow|requests|httpx|aiohttp)\b' --include='*.py' jobcrawl/hydration 2>/dev/null)
if [ -n "$bad" ]; then echo "non-stdlib import:"; echo "$bad"; exit 1; fi
echo "release scan OK"
