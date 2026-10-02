#!/usr/bin/env python3
"""Checks the static site before deploy:
- every relative href/src in site/*.html points at an existing file (and #anchor ids exist on that page)
- every page links to privacy.html, terms.html and refund.html (Paddle requires them in navigation)
Usage: python3 scripts/check-site.py [site_dir]   (exit 1 on problems)"""
import sys, os
from html.parser import HTMLParser
from urllib.parse import urlparse

SITE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "site")
REQUIRED = {"privacy.html", "terms.html", "refund.html"}

class Page(HTMLParser):
    def __init__(self):
        super().__init__(); self.links = []; self.ids = set()
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if "id" in a: self.ids.add(a["id"])
        for key in ("href", "src"):
            if a.get(key): self.links.append((tag, a[key]))

pages = {}
for fn in sorted(os.listdir(SITE)):
    if fn.endswith(".html"):
        p = Page(); p.feed(open(os.path.join(SITE, fn), encoding="utf-8").read()); pages[fn] = p

problems = []
for fn, p in pages.items():
    linked = set()
    for tag, url in p.links:
        u = urlparse(url)
        if u.scheme or url.startswith("//") or url.startswith("mailto:"):
            continue
        target = u.path or fn
        linked.add(os.path.basename(target))
        if not os.path.exists(os.path.join(SITE, target)):
            problems.append(f"{fn}: <{tag}> → {url} (missing file)")
        elif u.fragment and target.endswith(".html") and target in pages and u.fragment not in pages[target].ids:
            problems.append(f"{fn}: <{tag}> → {url} (no element with id '{u.fragment}')")
    missing = REQUIRED - linked - {fn}
    if missing:
        problems.append(f"{fn}: missing links to {', '.join(sorted(missing))}")

if problems:
    print("site check FAILED:"); [print("  - " + x) for x in problems]; sys.exit(1)
print(f"site check passed: {len(pages)} pages, all links resolve, legal links on every page")
