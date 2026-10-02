# Legal/disclosure copy must match what the code does (final-review findings).
#   python3 test/site-copy.test.py
import glob, re, sys

def read(p): return open(p, encoding="utf-8").read()
fails = []
def check(ok, msg):
    if not ok: fails.append(msg)

privacy, index, terms = read("site/privacy.html"), read("site/index.html"), read("site/terms.html")
checklist, listing = read("docs/launch-checklist.md"), read("docs/store-listing.md")

# Launch: Google OAuth consent screen must be published, or only test users can sign in.
check(re.search(r"consent screen.*In production", checklist, re.S), "checklist: no OAuth consent screen 'In production' step")
# Free/Gemini sends photo bytes, not just links.
check("links to its photos" not in privacy, "privacy: says only photo links are sent on Free")
# Edge Functions aren't region-pinned; only the database is in the EU.
check("servers (EU)" not in privacy and "servers in the EU" not in index, "site: claims EU servers for Pro processing")
# No listing data is stored, so stats can't be about asking prices.
check("typical asking prices" not in privacy, "privacy: anonymized-stats example needs stored listing data")
# Supabase Auth / Vercel keep IPs and technical logs.
check("IP address" in privacy, "privacy: no IP address / technical logs disclosure")
# Account deletion is by email within 30 days.
check("delete your account anytime" not in terms, "terms: promises self-serve deletion")
# Google Fonts sends every visitor's IP to Google: fonts are self-hosted.
for p in glob.glob("site/*.html") + ["site/style.css"]:
    check("fonts.googleapis.com" not in read(p) and "fonts.gstatic.com" not in read(p), f"{p}: loads Google Fonts")
# Web Store data answers: avatar stored, chat messages pass through the backend on Pro.
pii = next((l for l in listing.splitlines() if l.startswith("| Personally identifiable")), "")
check("profile photo" in pii, "store-listing: PII row omits the profile photo")
comms = next((l for l in listing.splitlines() if l.startswith("| Personal communications")), "")
check("chat" in comms.lower(), "store-listing: no 'Personal communications' row covering chat messages")

if fails:
    print("FAIL\n- " + "\n- ".join(fails)); sys.exit(1)
print("site copy test passed")
