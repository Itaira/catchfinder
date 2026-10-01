#!/bin/sh
# Runs every node regression test; exits non-zero on the first failure.
for t in test/*.test.js; do node "$t" >/dev/null 2>&1 || { echo "FAIL $t"; node "$t"; exit 1; }; done; echo "all tests pass ($(ls test/*.test.js | wc -l | tr -d " ") files)"
