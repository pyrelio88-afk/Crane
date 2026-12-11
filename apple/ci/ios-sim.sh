#!/bin/bash
# Prints the UDID of an available iPhone simulator (newest runtime first). Used by .github/workflows/apple.yml.
set -euo pipefail
xcrun simctl list devices available -j | python3 -c '
import json, sys, re
d = json.load(sys.stdin)["devices"]
def ver(rt):
    m = re.search(r"iOS-(\d+)-(\d+)", rt)
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)
for rt in sorted((r for r in d if "iOS" in r), key=ver, reverse=True):
    phones = [x for x in d[rt] if x.get("isAvailable") and x["name"].startswith("iPhone")]
    if phones:
        print(phones[0]["udid"]); break
'
