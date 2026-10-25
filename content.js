// Catch Finder — content script.
// Scrapes the Marketplace search page, drives the overlay UI, and talks to the
// background worker for scoring / photo inspection.

(() => {
  if (window.__catchFinderLoaded) return;
  window.__catchFinderLoaded = true;

  const MAX_SCROLLS = 40;
  const MAX_LISTINGS = CF_TIERS.MAX_LISTINGS; // hard ceiling ("All" in the Max picker)
  const SCROLL_PAUSE = 1500;
  const DEFAULT_MAX = CF_TIERS.DEFAULT_MAX;
  // Picker choices depend on tier (Free stops at 150).
  const maxChoices = () => (CF_TIERS.isPro() ? CF_TIERS.MAX_CHOICES_PRO : CF_TIERS.MAX_CHOICES_FREE);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- Scraping ------------------------------------------------------------

  function normalizeUrl(href) {
    try {
      const u = new URL(href, location.origin);
      return u.origin + u.pathname; // strip tracking query
    } catch (_) {
      return href;
    }
  }

  // Any common currency symbol (verified live against ₪ / NIS listings).
  const CURRENCY = /[$€£¥₩₹₪₺₽฿₴₦]/;
  // Card badges that aren't price/title/location (English FB UI).
  const BADGE = /^(just listed|new|sponsored|featured|price drop)$/i;

  function isPriceLine(l) {
    if (/^free$/i.test(l)) return true;
    if (CURRENCY.test(l) && /\d/.test(l)) return true; // "₪2,000", "$750"
    if (/^[\d.,]{2,}(\s?[a-zA-Z]{1,3})?$/.test(l) && /\d/.test(l)) return true; // "1,200", "1200 kr"
    return false;
  }

  function scrapeListings() {
    const anchors = Array.from(
      document.querySelectorAll('a[href*="/marketplace/item/"]')
    );
    const byId = new Map();

    for (const a of anchors) {
      const m = a.getAttribute("href")?.match(/\/marketplace\/item\/(\d+)/);
      if (!m) continue;
      const id = m[1];
      if (byId.has(id)) continue;

      const img = a.querySelector("img");
      const image = img?.src || "";

      const lines = (a.innerText || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((l) => !BADGE.test(l));

      // Some listings show two price lines (current + strikethrough original),
      // so drop ALL price-like lines before reading the title/location.
      const priceLineRaw = lines.find(isPriceLine) || "";
      // Occasionally the price and title share a line (e.g. "₪1Vintage chair");
      // keep just the clean price token for display.
      const priceMatch = priceLineRaw.match(
        /free|[$€£¥₩₹₪₺₽฿₴₦]\s?[\d.,]+|^[\d.,]{2,}(\s?[a-zA-Z]{1,3})?/i
      );
      const price = priceMatch ? priceMatch[0].trim() : priceLineRaw;
      const nonPrice = lines.filter((l) => !isPriceLine(l));
      let title = "";
      let location = "";
      if (nonPrice.length >= 2) {
        title = nonPrice[0];
        location = nonPrice[nonPrice.length - 1];
      } else if (nonPrice.length === 1) {
        // Title-less card: a lone line with a comma is almost certainly the location.
        if (/,/.test(nonPrice[0])) location = nonPrice[0];
        else title = nonPrice[0];
      }

      byId.set(id, {
        id,
        url: normalizeUrl(a.href),
        price,
        title,
        location,
        image,
        images: image ? [image] : []
      });

      if (byId.size >= MAX_LISTINGS) break;
    }
    return Array.from(byId.values());
  }

  // Facebook virtualizes the results grid — cards are removed from the DOM as
  // they scroll out of view — so we scrape incrementally and accumulate by id
  // rather than scraping once at the end (which would miss everything scrolled past).
  //
  // `limit` is the number of *eligible* listings (per `eligible(l)`, i.e. the
  // ones that will actually be scored) to stop scrolling at, so a "Max 25" scan
  // doesn't page through 200 cards. `isAborted()` ends the loop early.
  async function collectListings(onTick, { limit = MAX_LISTINGS, eligible = () => true, isAborted = () => false } = {}) {
    const acc = new Map();
    let eligibleCount = 0;
    const collect = () => {
      for (const l of scrapeListings()) {
        if (acc.has(l.id)) continue;
        acc.set(l.id, l);
        if (eligible(l)) eligibleCount++;
      }
    };
    const enough = () => eligibleCount >= limit || acc.size >= MAX_LISTINGS;
    collect();
    onTick && onTick(eligibleCount);
    let last = 0;
    let stable = 0;
    for (let i = 0; i < MAX_SCROLLS && stable < 4 && !enough() && !isAborted(); i++) {
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(SCROLL_PAUSE);
      if (isAborted()) break;
      collect();
      onTick && onTick(eligibleCount);
      if (acc.size === last) stable++;
      else {
        stable = 0;
        last = acc.size;
      }
    }
    window.scrollTo(0, 0);
    return Array.from(acc.values()).slice(0, MAX_LISTINGS);
  }

  // ---- Background jobs -----------------------------------------------------

  // Returns a promise with a `.cancel()` that asks the worker to abort the job
  // (only `rank` honors it — it then resolves normally with partial results).
  // After the extension is reloaded/updated, this (old) content script is
  // orphaned: chrome.runtime.id goes undefined and any port dies at once.
  const STALE_MSG = "Catch Finder was updated — refresh this page (F5) and try again.";
  const extensionGone = () => !chrome.runtime || !chrome.runtime.id;

  function runJob(msg, onProgress) {
    let port = null;
    const p = new Promise((resolve, reject) => {
      if (extensionGone()) return reject(new Error(STALE_MSG));
      try {
        port = chrome.runtime.connect({ name: "catchfinder" });
      } catch (e) {
        return reject(new Error(STALE_MSG));
      }
      let settled = false;
      port.onMessage.addListener((m) => {
        if (m.type === "progress") onProgress && onProgress(m);
        else if (m.type === "result") {
          settled = true;
          resolve(m.data);
          port.disconnect();
        } else if (m.type === "error") {
          settled = true;
          reject(new Error(m.error));
          port.disconnect();
        }
      });
      port.onDisconnect.addListener(() => {
        if (settled) return;
        reject(new Error(extensionGone() ? STALE_MSG : "Connection to extension lost. Refresh the page and try again."));
      });
      port.postMessage(msg);
    });
    p.cancel = () => {
      try { port.postMessage({ cmd: "cancel" }); } catch (_) { /* already closed */ }
    };
    return p;
  }

  // ---- UI ------------------------------------------------------------------

  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  };

  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );

  // Crisp inline SVG icons (Lucide-style) — no emoji, currentColor stroke.
  const svg = (paths, w) =>
    `<svg viewBox="0 0 24 24" width="${w || 16}" height="${w || 16}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const SITE_URL = "https://catchfinder.vercel.app";
  // Google's "G" mark for the sign-in button (Google sign-in branding).
  const GOOGLE_G = '<svg class="cf-gate-g" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
  // The Catch Finder mark (icons/logo.svg): lens + hook + sparkle on a violet tile.
  const LOGO = (w) =>
    `<svg class="cf-logo" viewBox="0 0 64 64" width="${w}" height="${w}" aria-hidden="true"><defs><linearGradient id="cf-logo-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8F88FF"/><stop offset="1" stop-color="#7C74FF"/></linearGradient></defs>` +
    `<rect width="64" height="64" rx="15" fill="url(#cf-logo-g)"/><circle cx="27.5" cy="27.5" r="14" fill="none" stroke="#fff" stroke-width="7"/>` +
    `<path d="M37.4 37.4 L45.5 45.5 C48.6 48.6 53 47 52.6 42.6" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="M27.5 20.3 Q27.5 27.5 34.7 27.5 Q27.5 27.5 27.5 34.7 Q27.5 27.5 20.3 27.5 Q27.5 27.5 27.5 20.3Z" fill="#fff"/></svg>`;
  const icons = {
    target: (w) => svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/>', w),
    gear: (w) => svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>', w),
    close: (w) => svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', w),
    external: (w) => svg('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>', w),
    image: (w) => svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>', w),
    clock: (w) => svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', w),
    person: (w) => svg('<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>', w),
    gauge: (w) => svg('<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-6"/><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none"/>', w),
    trash: (w) => svg('<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M6 6v14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6"/>', w),
    back: (w) => svg('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>', w),
    chat: (w) => svg('<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>', w),
    send: (w) => svg('<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>', w)
  };

  function scoreClass(score) {
    if (score >= 80) return "cf-s-hot";
    if (score >= 60) return "cf-s-good";
    if (score >= 40) return "cf-s-mid";
    return "cf-s-low";
  }

  let panel, listEl, statusEl, scanBtn, intentInput, sortSel, catchesOnly;
  let gateEl, gateBusy = false; // sign-in gate (see applyGate)
  let skipPlaceholderEl, onlyNewEl, maxEl;
  let scan = null; // in-flight scan: { aborted, job } (see onScan)
  let ranked = [];
  let settings = {};
  let providerLabel = "AI"; // replaced by the label from {cmd:"status"}
  let viewMode = "results"; // "results" | "history" | "chat"
  let chat = null; // active chat view state (see openChat)
  let chatsCache = {}; // in-memory mirror of chrome.storage.local.cf_chats
  let currentHistoryTs = null; // ts of the history entry `ranked` came from (if any)

  // Switch the panel between results / history / chat. Chat hides the scan
  // controls so the thread gets the vertical room, and turns the list into a
  // fixed-height flex column (messages scroll, composer stays put).
  function setMode(mode) {
    viewMode = mode;
    if (mode !== "chat") chat = null; // any in-flight reply still saves to its thread
    panel.classList.toggle("cf-mode-chat", mode === "chat");
    listEl.classList.toggle("cf-list-chat", mode === "chat");
  }

  function buildPanel() {
    panel = el("div", "cf-panel");
    panel.innerHTML = `
      <div class="cf-header">
        <div class="cf-brand">
          <span class="cf-brand-icon">${LOGO(20)}</span>
          <span class="cf-brand-name">Catch Finder</span>
        </div>
        <div class="cf-head-btns">
          <button class="cf-icon" id="cf-usage" title="API usage today">${icons.gauge()}</button>
          <button class="cf-icon" id="cf-history" title="Search history">${icons.clock()}</button>
          <button class="cf-icon" id="cf-settings" title="Settings">${icons.gear()}</button>
          <button class="cf-icon" id="cf-hide" title="Hide">${icons.close()}</button>
        </div>
      </div>
      <div class="cf-controls">
        <input id="cf-intent" class="cf-intent" type="text"
          placeholder="What are you hunting for? (optional)" />
        <div class="cf-scan-opts">
          <label class="cf-check"><input type="checkbox" id="cf-skip-placeholder"/> Skip free / ₪1</label>
          <label class="cf-check"><input type="checkbox" id="cf-only-new"/> Only new
            <a id="cf-reset-seen" class="cf-reset" title="Forget listings scanned for this search">reset</a></label>
          <label class="cf-max" title="How many listings to score per scan">Max
            <select id="cf-max"></select>
          </label>
        </div>
        <button id="cf-scan" class="cf-scan">Scan this search</button>
        <div class="cf-filters">
          <select id="cf-sort" class="cf-sort">
            <option value="score">Sort: Best deal</option>
            <option value="price-asc">Sort: Price ↑</option>
            <option value="price-desc">Sort: Price ↓</option>
          </select>
          <label class="cf-check"><input type="checkbox" id="cf-catches"/> Catches only</label>
        </div>
      </div>
      <div class="cf-status" id="cf-status">Open a Marketplace search, then Scan.</div>
      <div class="cf-list" id="cf-list"></div>
      <div class="cf-account" id="cf-account"></div>
      <div class="cf-gate" id="cf-gate" hidden>
        <div class="cf-gate-card">
          <span class="cf-gate-mark">${LOGO(44)}</span>
          <h2 class="cf-gate-title">Find the real deals</h2>
          <p class="cf-gate-text">Catch Finder ranks every listing in a Marketplace search by how good a deal it is. Sign in to start — the Free plan costs nothing.</p>
          <button class="cf-gate-signin" type="button">${GOOGLE_G}<span>Sign in with Google</span></button>
          <div class="cf-gate-msg" role="status" aria-live="polite"></div>
          <p class="cf-gate-legal">By continuing you agree to the
            <a href="${SITE_URL}/terms.html" target="_blank" rel="noopener">Terms</a> and
            <a href="${SITE_URL}/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</p>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    listEl = panel.querySelector("#cf-list");
    statusEl = panel.querySelector("#cf-status");
    scanBtn = panel.querySelector("#cf-scan");
    gateEl = panel.querySelector("#cf-gate");
    gateEl.querySelector(".cf-gate-signin").onclick = gateSignIn;
    intentInput = panel.querySelector("#cf-intent");
    sortSel = panel.querySelector("#cf-sort");
    catchesOnly = panel.querySelector("#cf-catches");
    skipPlaceholderEl = panel.querySelector("#cf-skip-placeholder");
    onlyNewEl = panel.querySelector("#cf-only-new");
    maxEl = panel.querySelector("#cf-max");

    panel.querySelector("#cf-hide").onclick = () => togglePanel(false);
    panel.querySelector("#cf-settings").onclick = () =>
      chrome.runtime.openOptionsPage();
    panel.querySelector("#cf-history").onclick = () =>
      viewMode === "history" ? render() : showHistory();
    panel.querySelector("#cf-usage").onclick = () =>
      viewMode === "usage" ? render() : showUsage();
    setLimitReached(false);
    sortSel.onchange = render;
    catchesOnly.onchange = render;
    skipPlaceholderEl.onchange = () =>
      chrome.storage.local.set({ cf_skipPlaceholder: skipPlaceholderEl.checked });
    onlyNewEl.onchange = () =>
      chrome.storage.local.set({ cf_onlyNew: onlyNewEl.checked });
    maxEl.onchange = () =>
      chrome.storage.local.set({ cf_maxListings: Number(maxEl.value) });
    panel.querySelector("#cf-reset-seen").onclick = async (e) => {
      e.preventDefault();
      await clearSeen(searchKey());
      setStatus("Cleared scan history for this search — everything counts as new now.");
    };
    intentInput.onchange = () => {
      settings.cf_intent = intentInput.value;
      chrome.storage.local.set({ cf_intent: intentInput.value });
    };

    // Floating re-open tab
    const tab = el("div", "cf-tab", LOGO(24));
    tab.title = "Open Catch Finder";
    tab.onclick = () => togglePanel(true);
    document.body.appendChild(tab);
    panel.__tab = tab;
  }

  function togglePanel(show) {
    if (show && accountEl) refreshQuotaUI();
    panel.classList.toggle("cf-open", show);
    panel.__tab.classList.toggle("cf-tab-hidden", show);
  }

  function setStatus(text, busy) {
    statusEl.textContent = text;
    statusEl.classList.toggle("cf-busy", !!busy);
  }

  // ---- Sign-in gate ----------------------------------------------------------
  // Only shown while CF_TIERS.isGated() (sign-in is optional by default). When
  // gated the panel shows only this card (CSS hides everything but the
  // header's brand + close); a rejected refresh brings the gate back live.
  function setGateMsg(text, isError) {
    const m = gateEl.querySelector(".cf-gate-msg");
    m.textContent = text || "";
    m.classList.toggle("cf-gate-err", !!isError);
  }
  // → true when the panel is gated.
  function applyGate() {
    const gated = CF_TIERS.isGated();
    panel.classList.toggle("cf-gated", gated);
    gateEl.hidden = !gated;
    if (gated) {
      setMode("signin");
      if (!gateBusy) setGateMsg(CF_TIERS.account().email ? "Your session expired — sign in again." : "");
    }
    return gated;
  }
  async function gateSignIn() {
    const btn = gateEl.querySelector(".cf-gate-signin");
    gateBusy = true; btn.disabled = true;
    setGateMsg("Opening Google sign-in…");
    let r;
    try {
      r = await new Promise((resolve) => chrome.runtime.sendMessage({ cmd: "signIn" }, (x) => resolve(x || { ok: false, error: "No response from the extension — refresh the page." })));
    } catch (_) {
      r = { ok: false, error: STALE_MSG };
    }
    gateBusy = false; btn.disabled = false;
    if (!r.ok) setGateMsg(r.error, true);
    else setGateMsg(""); // success: the cf_account write flips the gate via CF_TIERS.onChange
  }

  // ---- Account bar (bottom strip) ------------------------------------------
  // Low-key by design: surface background, 11–12 px text, the PRO badge is the
  // only accent. Always visible, including chat mode.
  let accountEl;
  async function renderAccountBar() {
    accountEl = accountEl || panel.querySelector("#cf-account");
    const acc = CF_TIERS.account();
    const q = await CF_TIERS.quota.state();
    const initial = (acc.name || acc.email || "").trim().charAt(0).toUpperCase();
    const avatar = acc.avatar
      ? `<img class="cf-acc-avatar" src="${esc(acc.avatar)}" alt="" />`
      : initial
        ? `<span class="cf-acc-avatar cf-acc-initial">${esc(initial)}</span>`
        : `<span class="cf-acc-avatar">${icons.person(12)}</span>`;
    const name = acc.email ? esc(acc.name || acc.email) : "Sign in";
    const badge = `<span class="cf-acc-badge ${q.pro ? "cf-acc-pro" : ""}">${q.pro ? "PRO" : "FREE"}</span>`;
    const pct = q.pro ? 0 : Math.min(100, Math.round((q.used / q.limit) * 100));
    const quotaChip = q.pro
      ? `<span class="cf-acc-quota" title="Pro: no daily limit">Unlimited</span>`
      : `<span class="cf-acc-quota ${pct >= 100 ? "cf-q-over" : pct >= 80 ? "cf-q-warn" : ""}" title="Listings scored today (free tier)">
           ${q.used}<span class="cf-acc-of">/${q.limit}</span><i style="width:${pct}%"></i></span>`;
    accountEl.innerHTML = `
      <button class="cf-acc-profile" title="Account">${avatar}<span class="cf-acc-name">${name}</span>${badge}</button>
      ${quotaChip}
      <button class="cf-icon cf-acc-gear" title="Settings">${icons.gear(14)}</button>`;
    accountEl.querySelector(".cf-acc-profile").onclick = openProfile;
    accountEl.querySelector(".cf-acc-gear").onclick = () => chrome.runtime.openOptionsPage();
  }
  // ---- Profile view ---------------------------------------------------------
  let profileReturn = null; // { mode, scrollTop, status, listing? }
  function openProfile() {
    if (viewMode === "profile") return;
    profileReturn = {
      mode: viewMode, scrollTop: listEl.scrollTop, status: statusEl.textContent,
      listing: viewMode === "chat" && chat ? chat.listing : null // setMode() nulls `chat`
    };
    showProfile();
  }
  function closeProfile() {
    const back = profileReturn || { mode: "results", scrollTop: 0, status: "" };
    profileReturn = null;
    if (back.mode === "history") showHistory();
    else if (back.mode === "usage") showUsage();
    else if (back.mode === "chat" && back.listing) openChat(back.listing);
    else { render(); listEl.scrollTop = back.scrollTop; if (back.status) setStatus(back.status); }
  }
  const PRO_UNLOCKED = "All Pro features are unlocked: no daily cap, no ads, up to 250 listings per scan. Scans use the AI key from Settings.";
  async function showProfile() {
    setMode("profile");
    setStatus("Account");
    listEl.innerHTML = "";
    const acc = CF_TIERS.account();
    const q = await CF_TIERS.quota.state();
    if (viewMode !== "profile") return;
    const root = el("div", "cf-profile");
    const signedIn = !!acc.email;
    const resetAt = new Date(); resetAt.setHours(24, 0, 0, 0);
    root.innerHTML = `
      <div class="cf-chat-head">
        <button class="cf-icon cf-profile-back" title="Back">${icons.back()}</button>
        <div class="cf-chat-info"><div class="cf-chat-title">Account</div></div>
      </div>
      ${signedIn ? `
        <div class="cf-profile-card">
          <div class="cf-profile-id">
            ${acc.avatar ? `<img class="cf-profile-avatar" src="${esc(acc.avatar)}" alt="" />` : `<span class="cf-profile-avatar cf-acc-initial">${esc((acc.name || acc.email).charAt(0).toUpperCase())}</span>`}
            <div><div class="cf-profile-name">${esc(acc.name || acc.email)}</div><div class="cf-profile-email">${esc(acc.email)}</div></div>
            <span class="cf-acc-badge ${q.pro ? "cf-acc-pro" : ""}">${q.pro ? "PRO" : "FREE"}</span>
          </div>
          ${CF_TIERS.isCloud()
            ? `<button class="cf-profile-btn cf-profile-manage">Manage subscription</button>
               ${acc.currentPeriodEnd ? `<div class="cf-profile-note">Renews ${esc(new Date(acc.currentPeriodEnd).toLocaleDateString())}</div>` : ""}`
            : q.pro
            ? `<div class="cf-profile-note">${PRO_UNLOCKED}</div>`
            : acc.sessionExpired
              ? `<div class="cf-profile-note cf-profile-expired">Your Pro session expired — sign in again to continue.</div>
                 <button class="cf-profile-btn cf-profile-primary cf-profile-signin">Sign in with Google</button>`
              : `<button class="cf-profile-btn cf-profile-primary cf-profile-upgrade">Upgrade to Pro — $4.99 / month</button>
                 <div class="cf-profile-note"><a href="#" class="cf-profile-refresh">Already paid? Refresh status</a></div>`}
          <button class="cf-profile-btn cf-profile-signout">Sign out</button>
        </div>`
      : q.pro ? `
        <div class="cf-profile-card">
          <div class="cf-profile-pitch-title">Catch Finder Pro</div>
          <div class="cf-profile-note">${PRO_UNLOCKED}</div>
        </div>`
      : `
        <div class="cf-profile-card">
          <div class="cf-profile-pitch-title">Catch Finder Pro</div>
          <ul class="cf-profile-pitch">
            <li>No API key to set up — sign in with Google</li>
            <li>No ads</li>
            <li>No daily cap</li>
            <li>Sharper models for ranking, photos and chat</li>
          </ul>
          <button class="cf-profile-btn cf-profile-primary cf-profile-signin">Sign in with Google</button>
          <div class="cf-profile-note">Pro is $4.99 / month. Cancel anytime.</div>
        </div>`}
      ${q.pro ? "" : `
        <div class="cf-profile-card">
          <div class="cf-profile-kv"><span>Scored today</span><b>${q.used} / ${q.limit}</b></div>
          <div class="cf-profile-kv"><span>Resets</span><b>${esc(resetAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))} (midnight)</b></div>
        </div>`}`;
    listEl.appendChild(root);
    root.querySelector(".cf-profile-back").onclick = closeProfile;
    // Account commands run in the worker (chrome.identity / fetch live there).
    const call = (cmd) => new Promise((resolve) =>
      chrome.runtime.sendMessage({ cmd }, (r) => resolve(r || { ok: false, error: "No response from the extension — refresh the page." })));
    const busy = (btn, on) => { btn.disabled = on; btn.classList.toggle("cf-busy", on); };
    const si = root.querySelector(".cf-profile-signin");
    if (si) si.onclick = async () => {
      busy(si, true); setStatus("Opening Google sign-in…", true);
      const r = await call("signIn");
      busy(si, false);
      if (!r.ok) setStatus(r.error);
      else if (!r.account) setStatus("Account"); // user closed the popup
      else { setStatus(`Signed in as ${r.account.email}`); showProfile(); }
    };
    const up = root.querySelector(".cf-profile-upgrade");
    if (up) up.onclick = async () => {
      busy(up, true);
      const r = await call("checkout");
      busy(up, false);
      setStatus(r.ok ? "Checkout opened in a new tab — come back here when you're done." : r.error);
    };
    const mg = root.querySelector(".cf-profile-manage");
    if (mg) mg.onclick = async () => { busy(mg, true); const r = await call("portal"); busy(mg, false); if (!r.ok) setStatus(r.error); };
    const rs = root.querySelector(".cf-profile-refresh");
    if (rs) rs.onclick = async (e) => { e.preventDefault(); const r = await call("accountSync"); setStatus(r.ok ? "Status refreshed." : r.error); };
    const so = root.querySelector(".cf-profile-signout");
    if (so) so.onclick = async () => { await call("signOut"); await CF_TIERS.signOut(); if (!applyGate()) showProfile(); };
  }

  // Ask the background worker which provider is configured and whether it's
  // usable. The worker reads keys/models from storage itself, so the page
  // never handles credentials.
  async function checkStatus() {
    try {
      const s = await runJob({ cmd: "status" });
      if (s && s.label) providerLabel = s.label;
      return s || { ready: false, problem: "Extension didn't respond. Reload the page and try again." };
    } catch (e) {
      return { ready: false, problem: e.message };
    }
  }

  async function onScan() {
    if (CF_TIERS.isGated()) { applyGate(); return; }
    settings = await chrome.storage.local.get(["cf_intent"]);
    const status = await checkStatus();
    if (!status.ready) {
      setStatus(status.problem || "AI provider isn't set up. Click ⚙️ to open Settings.");
      return;
    }
    const intent = intentInput.value.trim();
    settings.cf_intent = intent;
    chrome.storage.local.set({ cf_intent: intent });

    const q = await CF_TIERS.quota.state();
    if (!q.pro && q.remaining <= 0) {
      setStatus(`Daily limit reached — ${q.limit} listings scored today. Upgrade to Pro for unlimited scans.`);
      setLimitReached(true);
      return;
    }
    const wanted = Number(maxEl.value) || DEFAULT_MAX;
    const limit = q.pro ? wanted : Math.min(wanted, q.remaining);
    scan = { aborted: false, job: null };
    setScanning(true);
    setMode("results");
    ranked = [];
    currentHistoryTs = null;
    listEl.innerHTML = "";
    try {
      // Scan-time filters — applied BEFORE scoring so they also save API cost,
      // and during scrolling so `limit` counts only listings that will be scored.
      const key = searchKey();
      const seen = onlyNewEl.checked ? await loadSeen(key) : new Set();
      const eligible = (l) =>
        !(skipPlaceholderEl.checked && isPlaceholder(l)) && !seen.has(l.id);

      setStatus("Loading listings…", true);
      const listings = await collectListings(
        (n) => setStatus(`Loading listings… (${n}/${limit === MAX_LISTINGS ? "all" : limit})`, true),
        { limit, eligible, isAborted: () => scan.aborted }
      );
      if (scan.aborted) {
        setStatus("Stopped.");
        return;
      }
      if (!listings.length) {
        setStatus("No listings found. Are you on a Marketplace search results page?");
        return;
      }

      const scrapedCount = listings.length;
      const pool = listings.filter(eligible).slice(0, limit);
      // Free cap note rides along on every progress tick so it stays visible.
      const capNote = !q.pro && wanted > limit ? ` · ${q.remaining} left today` : "";
      // Remember everything seen this scan so "Only new" works next time.
      await saveSeen(key, listings.map((l) => l.id));

      if (!pool.length) {
        setStatus(
          onlyNewEl.checked
            ? `No new listings since your last scan (${scrapedCount} already seen).`
            : "No listings left after filters."
        );
        render();
        return;
      }

      const skipped = scrapedCount - pool.length;
      setStatus(
        `Scoring ${pool.length} listing${pool.length === 1 ? "" : "s"}` +
          (skipped ? ` (skipped ${skipped})` : "") +
          ` with ${providerLabel}…${capNote}`,
        true
      );
      scan.job = runJob(
        {
          cmd: "rank",
          intent,
          listings: pool
        },
        (p) => setStatus(`Scoring listings… (${p.done}/${p.total})${capNote}`, true)
      );
      if (scan.aborted) scan.job.cancel(); // Stop was pressed between phases
      const res = await scan.job;
      ranked = res.listings;
      // Count what was actually scored (partial/aborted scans count only that;
      // a thrown error above never reaches this line, so it counts nothing).
      await CF_TIERS.quota.use(res.scored); // afterScan() → refreshQuotaUI() redraws

      const catches = ranked.filter((r) => r.is_catch).length;
      if (res.partial) {
        setStatus(
          `Stopped — ${res.scored} of ${res.total} scored` +
            (res.scored ? `, ${catches} catch${catches === 1 ? "" : "es"}` : "") + "."
        );
      } else {
        setStatus(`Done — ${ranked.length} scored, ${catches} catch${catches === 1 ? "" : "es"} 🎯`);
      }
      render();
      if (!ranked.length) return;
      // Save this scan to search history.
      const entry = {
        ts: Date.now(),
        label: searchLabel(),
        url: location.href,
        listings: ranked
      };
      currentHistoryTs = entry.ts;
      saveScanToHistory(entry);
    } catch (e) {
      setStatus("Error: " + e.message);
    } finally {
      scan = null;
      afterScan();
    }
  }

  // Stop button (the scan button while a scan runs). During scrolling the
  // collect loop exits on the flag; during scoring the worker is asked to
  // cancel and returns what it scored so far.
  function abortScan() {
    if (!scan || scan.aborted) return;
    scan.aborted = true;
    if (scan.job) scan.job.cancel();
    scanBtn.disabled = true;
    scanBtn.textContent = "Stopping…";
  }

  function setScanning(on) {
    scanBtn.classList.toggle("cf-stop", on);
    scanBtn.disabled = false;
    scanBtn.textContent = on ? "Stop" : "Scan this search";
    for (const c of [intentInput, skipPlaceholderEl, onlyNewEl, maxEl]) c.disabled = on;
    // A finished scan restores the normal button unless the free cap is spent.
    if (!on) setLimitReached(scanBtn.classList.contains("cf-limit"));
  }
  // Scan end: `scan` is nulled in onScan's finally before this runs.
  function afterScan() { setScanning(false); refreshQuotaUI(); if (applyGate()) return; }

  // Replaces the scan button with an upgrade CTA once the free cap is spent.
  // The CTA re-checks the quota on click: if the local day rolled over while
  // the tab stayed open, it scans instead of opening the profile.
  function setLimitReached(on) {
    scanBtn.classList.toggle("cf-limit", on);
    scanBtn.disabled = false;
    scanBtn.textContent = on ? "Daily limit reached — Upgrade to Pro" : "Scan this search";
    scanBtn.onclick = on
      ? async () => {
          const q = await CF_TIERS.quota.state();
          if (q.pro || q.remaining > 0) { setLimitReached(false); renderAccountBar(); return onScan(); }
          openProfile();
        }
      : () => (scan ? abortScan() : onScan());
  }

  // Re-reads the quota and redraws the bar + scan button. Called on quota
  // writes, tier changes, panel open and tab focus (day rollover has no
  // storage event of its own). Never touches the button mid-scan.
  async function refreshQuotaUI() {
    await renderAccountBar();
    if (scan) return;
    const q = await CF_TIERS.quota.state();
    setLimitReached(!q.pro && q.remaining <= 0);
  }

  // Options depend on tier; a stored value outside the allowed set snaps to
  // the default (e.g. 250 saved while Pro, then the tier drops to Free).
  function rebuildMaxPicker(stored) {
    const choices = maxChoices();
    const want = Number(stored != null ? stored : maxEl.value);
    maxEl.innerHTML = choices.map((n) =>
      `<option value="${n}">${n === MAX_LISTINGS ? "All" : n}</option>`).join("");
    maxEl.value = String(choices.includes(want) ? want : DEFAULT_MAX);
  }

  function priceNum(p) {
    const m = String(p || "").match(/[\d,]+/);
    return m ? parseInt(m[0].replace(/,/g, ""), 10) : Number.POSITIVE_INFINITY;
  }

  // Placeholder / "contact for price" listings: "Free" or a token price like ₪1.
  function isPlaceholder(l) {
    return /free/i.test(l.price || "") || priceNum(l.price) <= 1;
  }

  // Per-search memory of already-scanned listing ids (so "Only new" can dedupe).
  function searchKey() {
    const q = new URLSearchParams(location.search).get("query") || "";
    return location.pathname.replace(/\/+$/, "") + "|" + q;
  }
  async function loadSeen(key) {
    const { cf_seen = {} } = await chrome.storage.local.get("cf_seen");
    return new Set(cf_seen[key] || []);
  }
  async function saveSeen(key, ids) {
    const { cf_seen = {} } = await chrome.storage.local.get("cf_seen");
    const merged = Array.from(new Set([...(cf_seen[key] || []), ...ids]));
    cf_seen[key] = merged.slice(-2000); // cap growth per search
    await chrome.storage.local.set({ cf_seen });
  }
  async function clearSeen(key) {
    const { cf_seen = {} } = await chrome.storage.local.get("cf_seen");
    delete cf_seen[key];
    await chrome.storage.local.set({ cf_seen });
  }

  // ---- API usage (requests / tokens per Pacific day) ----------------------
  // The worker keeps cf_usage[day][provider][model] (see background.js
  // recordUsage). Gemini never reports remaining quota, so the user types the
  // daily cap from aistudio.google.com/rate-limit once (cf_usageCaps[model]).

  const USAGE_TZ = "America/Los_Angeles";
  const USAGE_DASHBOARD = "https://aistudio.google.com/rate-limit";
  const PROVIDER_NAMES = { gemini: "Gemini", claude: "Claude", nano: "Chrome built-in", cloud: "Catch Finder Cloud" };

  function usageDayKey(d = new Date()) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: USAGE_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  }
  // Time until the next midnight Pacific (when Google's daily quota resets).
  function usageResetIn() {
    const now = new Date();
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: USAGE_TZ, hour: "numeric", minute: "numeric", hour12: false })
        .formatToParts(now).map((p) => [p.type, p.value])
    );
    const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
    const left = 24 * 60 - mins;
    return `${Math.floor(left / 60)}h ${left % 60}m`;
  }
  const fmtNum = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n || 0));

  async function showUsage() {
    setMode("usage");
    setStatus("API usage");
    const { cf_usage = {}, cf_usageCaps = {}, cf_errors = [] } = await chrome.storage.local.get(["cf_usage", "cf_usageCaps", "cf_errors"]);
    if (viewMode !== "usage") return; // user navigated away while loading
    listEl.innerHTML = "";
    const today = usageDayKey();
    const days = Object.keys(cf_usage).sort().reverse();
    const rows = []; // [{provider, model, row}] for today
    for (const [provider, models] of Object.entries(cf_usage[today] || {})) {
      for (const [model, row] of Object.entries(models)) rows.push({ provider, model, row });
    }
    rows.sort((a, b) => b.row.requests - a.row.requests);

    const bar = el("div", "cf-hist-bar");
    bar.innerHTML = `<span>Today (Pacific, ${esc(today)}) · quota resets in ${usageResetIn()}</span>
      <a class="cf-usage-link" href="${USAGE_DASHBOARD}" target="_blank" rel="noopener">your limits ${icons.external(11)}</a>`;
    listEl.appendChild(bar);

    if (!rows.length) {
      listEl.appendChild(el("div", "cf-empty",
        `<div class="cf-empty-icon">${icons.gauge(40)}</div><div class="cf-empty-text">No API calls yet today — scan, inspect or chat and the counters appear here.</div>`));
    }
    for (const { provider, model, row } of rows) {
      const cap = Number(cf_usageCaps[model]) || 0;
      const pct = cap ? Math.min(100, Math.round((row.requests / cap) * 100)) : 0;
      const tier = pct >= 100 ? "cf-u-over" : pct >= 80 ? "cf-u-warn" : "";
      const kinds = Object.entries(row.kinds || {}).map(([k, n]) => `<span class="cf-chip">${esc(k)} ${n}</span>`).join("");
      const card = el("div", "cf-usage-card " + tier);
      card.innerHTML = `
        <div class="cf-usage-head">
          <div class="cf-usage-model" title="${esc(model)}">${esc(model)}</div>
          <div class="cf-usage-prov">${esc(PROVIDER_NAMES[provider] || provider)}</div>
        </div>
        <div class="cf-usage-req">
          <span class="cf-usage-big">${row.requests}</span>
          <span class="cf-usage-of">${cap ? `/ ${cap} requests` : "requests"}</span>
          ${row.errors429 ? `<span class="cf-usage-429" title="Rate-limit (429) responses today">${row.errors429} × 429</span>` : ""}
        </div>
        ${cap ? `<div class="cf-usage-bar"><div style="width:${pct}%"></div></div>` : ""}
        ${provider === "nano" ? "" : `<div class="cf-usage-meta">
          <span>in ${fmtNum(row.in)}</span><span>out ${fmtNum(row.out)}</span>${row.thinking ? `<span>thinking ${fmtNum(row.thinking)}</span>` : ""}
        </div>`}
        <div class="cf-usage-kinds">${kinds}</div>
        ${provider === "nano" ? `<div class="cf-usage-meta"><span>on-device — no quota</span></div>` : `<label class="cf-usage-cap">daily cap
          <input type="number" min="0" step="1" placeholder="from dashboard" value="${cap || ""}" />
        </label>`}`;
      const inp = card.querySelector("input");
      if (!inp) { listEl.appendChild(card); continue; }
      inp.onkeydown = (e) => e.stopPropagation();
      inp.onchange = async () => {
        const { cf_usageCaps = {} } = await chrome.storage.local.get("cf_usageCaps");
        const v = Math.max(0, Math.floor(Number(inp.value) || 0));
        if (v) cf_usageCaps[model] = v; else delete cf_usageCaps[model];
        await chrome.storage.local.set({ cf_usageCaps }); // onChanged re-renders
      };
      listEl.appendChild(card);
    }

    // Last 7 days, requests per model.
    if (days.length > 1 || (days.length === 1 && days[0] !== today)) {
      const models = Array.from(new Set(days.flatMap((d) =>
        Object.values(cf_usage[d]).flatMap((m) => Object.keys(m))))).sort();
      const tbl = el("div", "cf-usage-days");
      tbl.innerHTML = `<div class="cf-usage-days-title">Last ${days.length} day${days.length === 1 ? "" : "s"} — requests</div>` +
        days.map((d) => {
          const cells = models.map((m) => {
            const n = Object.values(cf_usage[d]).reduce((acc, byModel) => acc + ((byModel[m] || {}).requests || 0), 0);
            return n ? `<span title="${esc(m)}">${esc(m.replace(/^gemini-|^claude-/, ""))} <b>${n}</b></span>` : "";
          }).filter(Boolean).join("");
          return `<div class="cf-usage-day${d === today ? " cf-usage-today" : ""}"><span class="cf-usage-date">${esc(d)}</span>${cells || "<span>—</span>"}</div>`;
        }).join("");
      listEl.appendChild(tbl);
    }

    // Recent provider errors — the real status + request shape behind the
    // friendly message (written by background.js recordError()).
    if (cf_errors.length) {
      const box = el("div", "cf-usage-days");
      box.innerHTML = `<div class="cf-usage-days-title">Recent errors
        <button class="cf-hist-clear" id="cf-errors-clear">clear</button></div>` +
        cf_errors.map((e) => {
          const flags = [
            e.endpoint,
            e.tool === true ? "search tool" : "",
            e.thinking === true ? "thinking" : "",
            e.images ? `${e.images} photo${e.images === 1 ? "" : "s"}` : ""
          ].filter(Boolean).join(" · ");
          return `<div class="cf-usage-day cf-usage-err">
            <span class="cf-usage-date">${esc(timeAgo(e.ts))}</span>
            <span><b>${esc(String(e.status || "?"))}</b> ${esc(e.model || e.provider || "")} · ${esc(e.kind || "")}</span>
            ${flags ? `<span class="cf-usage-flags">${esc(flags)}</span>` : ""}
            ${e.detail ? `<span class="cf-usage-detail">${esc(e.detail)}</span>` : ""}
          </div>`;
        }).join("");
      box.querySelector("#cf-errors-clear").onclick = () => chrome.storage.local.set({ cf_errors: [] });
      listEl.appendChild(box);
    }
  }

  // ---- Search history (past ranked scans) ---------------------------------

  const HISTORY_MAX = 25;

  function searchLabel() {
    const q = new URLSearchParams(location.search).get("query");
    return q ? q : "Marketplace";
  }

  function timeAgo(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return d < 7 ? `${d}d ago` : new Date(ts).toLocaleDateString();
  }

  async function loadHistory() {
    const { cf_history = [] } = await chrome.storage.local.get("cf_history");
    return cf_history;
  }
  async function saveScanToHistory(entry) {
    const hist = await loadHistory();
    hist.unshift(entry);
    await chrome.storage.local.set({ cf_history: hist.slice(0, HISTORY_MAX) });
  }
  async function deleteHistoryEntry(ts) {
    const hist = (await loadHistory()).filter((e) => e.ts !== ts);
    await chrome.storage.local.set({ cf_history: hist });
  }
  async function clearHistory() {
    await chrome.storage.local.set({ cf_history: [] });
  }
  // Deep-inspect results are stored on the listing object (`r.inspect`) so
  // chat can use them; mirror them into the saved history entry as well so
  // they survive a reload of that scan.
  async function persistInspectToHistory(ts, listingId, inspect) {
    if (!ts) return;
    const hist = await loadHistory();
    const entry = hist.find((e) => e.ts === ts);
    if (!entry) return;
    const l = (entry.listings || []).find((x) => x.id === listingId);
    if (!l) return;
    l.inspect = inspect;
    await chrome.storage.local.set({ cf_history: hist });
  }

  async function showHistory() {
    setMode("history");
    setStatus("Search history");
    listEl.innerHTML = "";
    const hist = await loadHistory();
    if (!hist.length) {
      listEl.appendChild(
        el(
          "div",
          "cf-empty",
          `<div class="cf-empty-icon">${icons.clock(40)}</div><div class="cf-empty-text">No saved scans yet — run a scan and it'll appear here.</div>`
        )
      );
      return;
    }
    const bar = el("div", "cf-hist-bar");
    bar.innerHTML = `<span>${hist.length} saved scan${hist.length === 1 ? "" : "s"}</span><button class="cf-hist-clear">Clear all</button>`;
    bar.querySelector(".cf-hist-clear").onclick = async () => {
      await clearHistory();
      showHistory();
    };
    listEl.appendChild(bar);

    for (const entry of hist) {
      const row = el("div", "cf-hist-row");
      const catches = (entry.listings || []).filter((l) => l.is_catch).length;
      row.innerHTML = `
        <div class="cf-hist-main">
          <div class="cf-hist-q">${esc(entry.label)}</div>
          <div class="cf-hist-meta">${timeAgo(entry.ts)} · ${entry.listings.length} listings${catches ? ` · ${catches} 🎯` : ""}</div>
        </div>
        <button class="cf-hist-del" title="Delete">${icons.trash(15)}</button>`;
      row.querySelector(".cf-hist-main").onclick = () => loadHistoryEntry(entry);
      row.querySelector(".cf-hist-del").onclick = async (e) => {
        e.stopPropagation();
        await deleteHistoryEntry(entry.ts);
        showHistory();
      };
      listEl.appendChild(row);
    }
  }

  function loadHistoryEntry(entry) {
    ranked = entry.listings || [];
    currentHistoryTs = entry.ts;
    render();
    const catches = ranked.filter((r) => r.is_catch).length;
    setStatus(`Saved · ${entry.label} · ${timeAgo(entry.ts)} — ${ranked.length} scored, ${catches} catch${catches === 1 ? "" : "es"}`);
  }

  function currentView() {
    let v = ranked.slice();
    if (catchesOnly.checked) v = v.filter((r) => r.is_catch);
    const s = sortSel.value;
    if (s === "score") v.sort((a, b) => b.score - a.score);
    else if (s === "price-asc") v.sort((a, b) => priceNum(a.price) - priceNum(b.price));
    else if (s === "price-desc") v.sort((a, b) => priceNum(b.price) - priceNum(a.price));
    return v;
  }

  function render() {
    setMode("results");
    listEl.innerHTML = "";
    const view = currentView();
    if (!view.length) {
      listEl.appendChild(
        el(
          "div",
          "cf-empty",
          `<div class="cf-empty-icon">${icons.target(40)}</div><div class="cf-empty-text">No listings yet — hit <b>Scan this search</b> to rank the results.</div>`
        )
      );
      CF_TIERS.ads.mountAd("prescan", listEl, { onCta: openProfile });
      return;
    }
    view.forEach((r, i) => {
      listEl.appendChild(renderCard(r));
      if ((i + 1) % 5 === 0) CF_TIERS.ads.mountAd("results", listEl, { onCta: openProfile, listing: r });
    });
  }

  function renderCard(r) {
    const card = el("div", "cf-card");
    if (r.is_catch) card.classList.add("cf-card-catch");
    const thumb = r.image
      ? `<div class="cf-thumb" style="background-image:url('${esc(r.image)}')"></div>`
      : `<div class="cf-thumb cf-thumb-empty">${icons.image(22)}</div>`;
    // Retail (new) price + savings vs. the asking price.
    const retailN = priceNum(r.retail);
    const usedN = priceNum(r.price);
    const hasRetail = r.retail && r.retail !== "?" && isFinite(retailN) && retailN > 0;
    const savings =
      hasRetail && isFinite(usedN) && retailN > usedN
        ? Math.round((1 - usedN / retailN) * 100)
        : 0;
    const retailHtml = hasRetail
      ? `<div class="cf-retail">new ~${esc(r.retail)}${savings > 0 ? ` <span class="cf-save">−${savings}%</span>` : ""}</div>`
      : "";
    const threadLen = chatsCache[r.id]?.messages?.length || 0;
    card.innerHTML = `
      <div class="cf-card-top">
        <div class="cf-thumb-wrap">
          ${thumb}
          <span class="cf-score ${scoreClass(r.score)}">${r.score}</span>
        </div>
        <div class="cf-card-main">
          ${r.is_catch ? '<span class="cf-tag">CATCH</span>' : ""}
          <div class="cf-title">${esc(r.title || "(no title)")}</div>
          <div class="cf-meta">
            <span class="cf-price">${esc(r.price || "—")}</span>
            ${r.location ? `<span class="cf-loc">${esc(r.location)}</span>` : ""}
          </div>
          ${retailHtml}
          <div class="cf-verdict">
            <span class="cf-chip ${scoreClass(r.score)}">${esc(r.verdict)}</span>
            <span class="cf-cond">${esc(r.condition)}</span>
          </div>
        </div>
      </div>
      <div class="cf-reason">${esc(r.reason)}</div>
      <div class="cf-card-actions">
        <a class="cf-open" href="${esc(r.url)}" target="_blank" rel="noopener">Open listing ${icons.external(13)}</a>
        <div class="cf-card-btns">
          <button class="cf-chat-btn${threadLen ? " cf-has-thread" : ""}" title="Ask ${esc(providerLabel)} about this listing">${icons.chat(14)} Chat${threadLen ? `<span class="cf-chat-count">${threadLen}</span>` : ""}</button>
          <button class="cf-inspect">${icons.image(14)} Inspect photos</button>
        </div>
      </div>
      <div class="cf-inspect-out"></div>
    `;
    const out = card.querySelector(".cf-inspect-out");
    const btn = card.querySelector(".cf-inspect");
    btn.onclick = () => deepInspect(r, btn, out);
    card.querySelector(".cf-chat-btn").onclick = () => openChat(r);
    if (r.inspect) renderInspectResult(out, r.inspect);
    // Inline affiliate slot (house ads never render here — see tiers.js).
    CF_TIERS.ads.mountAd("listing", card.querySelector(".cf-card-btns"), { listing: r });
    return card;
  }

  async function deepInspect(r, btn, out) {
    if (!r.url && !r.image) {
      out.innerHTML = `<div class="cf-inspect-err">No photo available for this listing.</div>`;
      return;
    }
    btn.disabled = true;
    out.innerHTML = `<div class="cf-inspect-loading">Opening listing to load all photos…</div>`;
    try {
      const res = await runJob(
        {
          cmd: "inspect",
          intent: intentInput.value.trim(),
          listing: r
        },
        (p) => {
          if (p.stage === "photos") {
            out.innerHTML = `<div class="cf-inspect-loading">Opening listing to load all photos…</div>`;
          } else if (p.stage === "vision") {
            out.innerHTML = `<div class="cf-inspect-loading">Inspecting ${p.photoCount} photo${p.photoCount === 1 ? "" : "s"} with ${esc(providerLabel)}…</div>`;
          }
        }
      );
      // Keep the result on the listing so chat can reason over it, and mirror
      // it into the saved scan (if this result set came from / went to history).
      r.inspect = res;
      persistInspectToHistory(currentHistoryTs, r.id, res);
      renderInspectResult(out, res);
    } catch (e) {
      out.innerHTML = `<div class="cf-inspect-err">Inspect failed: ${esc(e.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  }

  function renderInspectResult(out, res) {
    const flaws = res.flaws && res.flaws.length
      ? `<ul class="cf-flaws">${res.flaws.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`
      : `<div class="cf-noflaws">No visible flaws spotted.</div>`;
    out.innerHTML = `
      <div class="cf-inspect-card">
        <div class="cf-inspect-line">
          <b class="${res.is_catch ? "cf-real-catch" : ""}">${res.is_catch ? "Real catch" : "Not a standout"}</b>
          · Condition: ${esc(res.condition_grade)}
          · Confidence: ${esc(res.confidence)}
          ${res.photoCount ? `· ${res.photoCount} photo${res.photoCount === 1 ? "" : "s"}` : ""}
        </div>
        <div class="cf-inspect-summary">${esc(res.summary)}</div>
        ${flaws}
        <div class="cf-rec">→ ${esc(res.recommendation)}</div>
      </div>`;
  }

  // ---- Chat on this listing -----------------------------------------------
  // A per-listing thread with the selected provider. Threads live in
  // chrome.storage.local `cf_chats` = { [listingId]: { messages, context, updatedAt } }.
  // `context` is whatever the backend returned in data.context (scraped
  // description/photos) and is passed back unchanged on later turns.

  const CHATS_MAX = 50;
  const CHAT_HISTORY_SENT = 20;
  const CHAT_SUGGESTIONS = [
    "What should I ask the seller?",
    "Is this a fair price?",
    "Known issues with this model?",
    "Give me a negotiation tip"
  ];

  async function loadChats() {
    const { cf_chats = {} } = await chrome.storage.local.get("cf_chats");
    chatsCache = cf_chats && typeof cf_chats === "object" ? cf_chats : {};
    return chatsCache;
  }
  async function saveThread(listingId, thread) {
    const chats = await loadChats();
    thread.updatedAt = Date.now();
    chats[listingId] = thread;
    // Cap: drop the oldest threads by updatedAt.
    const ids = Object.keys(chats);
    if (ids.length > CHATS_MAX) {
      ids
        .sort((a, b) => (chats[a].updatedAt || 0) - (chats[b].updatedAt || 0))
        .slice(0, ids.length - CHATS_MAX)
        .forEach((id) => delete chats[id]);
    }
    chatsCache = chats;
    await chrome.storage.local.set({ cf_chats: chats });
  }
  async function deleteThread(listingId) {
    const chats = await loadChats();
    delete chats[listingId];
    chatsCache = chats;
    await chrome.storage.local.set({ cf_chats: chats });
  }

  // Safe rendering: escape everything, then a minimal markdown pass —
  // **bold**, `code`, "- " bullet lines, line breaks, http(s) links only.
  function mdInline(raw) {
    let s = esc(raw);
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>");
    s = s.replace(/`([^`\n]+?)`/g, "<code>$1</code>");
    // Single pass over [label](url) and bare URLs so a bare-URL match never
    // lands inside an href we just created. Text is already escaped, so a
    // URL's & is &amp; here — valid inside an attribute.
    s = s.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<]+/g,
      (m, label, href) => {
        if (label && href) return `<a href="${href}" target="_blank" rel="noopener">${label}</a>`;
        let url = m;
        let tail = "";
        const t = url.match(/[.,;:!?)\]]+$/); // trailing punctuation isn't part of the URL
        if (t) {
          tail = t[0];
          url = url.slice(0, -tail.length);
        }
        return `<a href="${url}" target="_blank" rel="noopener">${url}</a>${tail}`;
      }
    );
    return s;
  }
  function renderMd(text) {
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    let html = "";
    let inList = false;
    for (const raw of lines) {
      const line = raw.replace(/\s+$/, "");
      const bullet = line.match(/^\s*[-*•]\s+(.+)$/);
      if (bullet) {
        if (!inList) {
          html += '<ul class="cf-md-ul">';
          inList = true;
        }
        html += `<li>${mdInline(bullet[1])}</li>`;
        continue;
      }
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      if (!line.trim()) {
        html += '<div class="cf-md-gap"></div>';
        continue;
      }
      html += `<div class="cf-md-p">${mdInline(line)}</div>`;
    }
    if (inList) html += "</ul>";
    return html;
  }

  // Note under a reply when the primary chat model was overloaded / out of
  // quota and a fallback model answered instead.
  function fallbackHtml(model) {
    if (!model) return "";
    return `<div class="cf-chat-sources cf-chat-fallback" title="The usual chat model was unavailable, so this reply came from ${esc(model)}">answered by ${esc(model)}</div>`;
  }

  function sourcesHtml(sources) {
    if (!Array.isArray(sources) || !sources.length) return "";
    const links = sources
      .filter((s) => s && typeof s.url === "string" && /^https?:\/\//i.test(s.url))
      .slice(0, 6)
      .map((s) => {
        let label = s.title;
        if (!label) {
          try {
            label = new URL(s.url).hostname.replace(/^www\./, "");
          } catch (_) {
            label = s.url;
          }
        }
        return `<a href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.url)}">${esc(label)}</a>`;
      });
    return links.length ? `<div class="cf-chat-sources">Sources: ${links.join(" · ")}</div>` : "";
  }

  async function openChat(r) {
    if (chat && chat.busy) return; // one in-flight chat at a time
    await loadChats();
    const saved = chatsCache[r.id];
    const thread = saved && Array.isArray(saved.messages)
      ? { messages: saved.messages.slice(), context: saved.context || null, updatedAt: saved.updatedAt || 0 }
      : { messages: [], context: null, updatedAt: 0 };
    chat = {
      listing: r,
      thread,
      busy: false,
      stage: null,
      stream: "",
      error: null,
      savedScroll: listEl.scrollTop,
      savedStatus: { text: statusEl.textContent, busy: statusEl.classList.contains("cf-busy") },
      els: {}
    };
    setMode("chat");
    setStatus(`Chatting with ${providerLabel} about this listing`);
    buildChatView();
    // Refresh the provider label / readiness in the background (cheap).
    checkStatus().then((s) => {
      if (!chat || viewMode !== "chat") return;
      if (s.ready) setStatus(`Chatting with ${providerLabel} about this listing`);
      else setStatus(s.problem || "AI provider isn't set up. Open Settings.");
    });
  }

  function closeChat() {
    if (!chat) return;
    const { savedScroll, savedStatus } = chat;
    chat = null;
    render(); // re-renders `ranked` (the history entry's listings if one was loaded)
    listEl.scrollTop = savedScroll;
    setStatus(savedStatus.text, savedStatus.busy);
  }

  function buildChatView() {
    const r = chat.listing;
    listEl.innerHTML = "";
    const root = el("div", "cf-chat");
    const thumb = r.image
      ? `<div class="cf-chat-thumb" style="background-image:url('${esc(r.image)}')"></div>`
      : `<div class="cf-chat-thumb cf-thumb-empty">${icons.image(16)}</div>`;
    root.innerHTML = `
      <div class="cf-chat-head">
        <button class="cf-icon cf-chat-back" title="Back to results">${icons.back()}</button>
        ${thumb}
        <div class="cf-chat-info">
          <div class="cf-chat-title" dir="auto">${esc(r.title || "(no title)")}</div>
          <div class="cf-chat-sub">
            <span class="cf-chat-price">${esc(r.price || "—")}</span>
            ${typeof r.score === "number" ? `<span class="cf-chat-score ${scoreClass(r.score)}">${r.score}</span>` : ""}
            <a class="cf-chat-open" href="${esc(r.url)}" target="_blank" rel="noopener" title="Open listing">Open ${icons.external(11)}</a>
          </div>
        </div>
        <button class="cf-icon cf-chat-clear" title="Clear chat">${icons.trash(15)}</button>
      </div>
      <div class="cf-chat-msgs"></div>
      <div class="cf-chat-composer">
        <textarea class="cf-chat-input" dir="auto" rows="1" placeholder="Ask about this listing…"></textarea>
        <button class="cf-chat-send" title="Send (Enter)">${icons.send(16)}</button>
      </div>
    `;
    listEl.appendChild(root);
    chat.els = {
      root,
      msgs: root.querySelector(".cf-chat-msgs"),
      input: root.querySelector(".cf-chat-input"),
      send: root.querySelector(".cf-chat-send"),
      clear: root.querySelector(".cf-chat-clear")
    };
    root.querySelector(".cf-chat-back").onclick = closeChat;
    chat.els.clear.onclick = async () => {
      if (chat.busy) return;
      chat.thread = { messages: [], context: null, updatedAt: 0 };
      chat.error = null;
      await deleteThread(r.id);
      renderChatMessages();
    };
    chat.els.send.onclick = () => submitComposer();
    chat.els.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitComposer();
      }
      e.stopPropagation(); // keep Facebook's own hotkeys out of the composer
    });
    chat.els.input.addEventListener("input", autosizeComposer);
    renderChatMessages();
    chat.els.input.focus();
  }

  function autosizeComposer() {
    const ta = chat && chat.els.input;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
  }

  function submitComposer() {
    if (!chat || chat.busy) return;
    const text = chat.els.input.value.trim();
    if (!text) return;
    chat.els.input.value = "";
    autosizeComposer();
    sendChat(text);
  }

  function setComposerBusy(busy) {
    if (!chat) return;
    chat.els.send.disabled = busy;
    chat.els.input.disabled = busy;
    chat.els.clear.disabled = busy;
  }

  function renderChatMessages() {
    if (!chat) return;
    const { msgs } = chat.els;
    const list = chat.thread.messages;
    msgs.innerHTML = "";

    if (!list.length && !chat.busy) {
      const empty = el("div", "cf-chat-empty");
      empty.innerHTML = `
        <div class="cf-chat-empty-text">Ask ${esc(providerLabel)} anything about this listing — it knows the title, price, score${chat.listing.inspect ? ", your photo inspection" : ""} and the listing page.</div>
        <div class="cf-chat-chips"></div>`;
      const chips = empty.querySelector(".cf-chat-chips");
      for (const q of CHAT_SUGGESTIONS) {
        const b = el("button", "cf-chat-chip", esc(q));
        b.onclick = () => sendChat(q);
        chips.appendChild(b);
      }
      msgs.appendChild(empty);
    }

    for (const m of list) {
      const b = el("div", `cf-msg ${m.role === "user" ? "cf-msg-user" : "cf-msg-ai"}`);
      b.setAttribute("dir", "auto");
      b.innerHTML =
        m.role === "user"
          ? `<div class="cf-msg-body">${esc(m.text).replace(/\n/g, "<br>")}</div>`
          : `<div class="cf-msg-body">${renderMd(m.text)}</div>${sourcesHtml(m.sources)}${fallbackHtml(m.model)}`;
      msgs.appendChild(b);
    }

    if (chat.busy) {
      if (chat.stream) {
        const b = el("div", "cf-msg cf-msg-ai cf-msg-stream");
        b.setAttribute("dir", "auto");
        b.innerHTML = `<div class="cf-msg-body">${renderMd(chat.stream)}</div>`;
        chat.els.streamEl = b;
        msgs.appendChild(b);
      } else {
        const label = chat.stage === "details" ? "Reading the listing…" : "Thinking…";
        msgs.appendChild(
          el("div", "cf-typing", `<span class="cf-typing-dots"><i></i><i></i><i></i></span><span class="cf-typing-label">${esc(label)}</span>`)
        );
      }
    } else if (chat.error || (list.length && list[list.length - 1].role === "user")) {
      // Failed turn (or a thread restored mid-turn): show the error + Retry.
      const err = el("div", "cf-msg cf-msg-err");
      err.innerHTML = `<div class="cf-msg-body">${esc(chat.error || "No reply was received.")}</div><button class="cf-chat-retry">Retry</button>`;
      err.querySelector(".cf-chat-retry").onclick = () => requestReply();
      msgs.appendChild(err);
    }
    // Two house slots at the bottom of the thread, inside the scroll area.
    const adHost = el("div", "cf-chat-ads");
    msgs.appendChild(adHost);
    CF_TIERS.ads.mountAd("chat", adHost, { onCta: openProfile, listing: chat.listing });
    CF_TIERS.ads.mountAd("chat", adHost, { onCta: openProfile, listing: chat.listing });
    if (!adHost.childElementCount) adHost.remove();
    msgs.scrollTop = msgs.scrollHeight;
  }

  function sendChat(text) {
    if (!chat || chat.busy) return;
    chat.thread.messages.push({ role: "user", text, ts: Date.now() });
    chat.error = null;
    saveThread(chat.listing.id, chat.thread);
    requestReply();
  }

  // Ask the backend for a reply to the thread's last user message. Also used
  // by Retry, which re-sends the same history without duplicating the question.
  async function requestReply() {
    if (!chat || chat.busy) return;
    const session = chat; // guard against the view being closed mid-flight
    const thread = session.thread;
    const last = thread.messages[thread.messages.length - 1];
    if (!last || last.role !== "user") return;
    session.busy = true;
    session.stage = thread.context ? "thinking" : "details";
    session.stream = "";
    session.error = null;
    setComposerBusy(true);
    renderChatMessages();

    const history = thread.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-CHAT_HISTORY_SENT)
      .map((m) => ({ role: m.role, text: m.text }));

    try {
      const data = await runJob(
        {
          cmd: "chat",
          intent: intentInput.value.trim(),
          listing: session.listing,
          history,
          context: thread.context || null
        },
        (p) => {
          if (chat !== session) return;
          if (p.stage === "delta" && typeof p.text === "string") {
            session.stream += p.text;
            if (session.els.streamEl && session.els.streamEl.isConnected) {
              session.els.streamEl.querySelector(".cf-msg-body").innerHTML = renderMd(session.stream);
              session.els.msgs.scrollTop = session.els.msgs.scrollHeight;
            } else renderChatMessages();
          } else if (p.stage === "details" || p.stage === "thinking") {
            session.stage = p.stage;
            if (!session.stream) renderChatMessages();
          }
        }
      );
      const reply = (data && typeof data.reply === "string" && data.reply.trim()) || session.stream || "";
      if (!reply) throw new Error(`${providerLabel} returned an empty reply.`);
      thread.messages.push({
        role: "assistant",
        text: reply,
        sources: Array.isArray(data && data.sources) ? data.sources : [],
        // Which model answered — shown only when the ladder fell back.
        model: data && data.fallback && data.model ? String(data.model) : "",
        ts: Date.now()
      });
      if (data && data.context) thread.context = data.context;
      await saveThread(session.listing.id, thread);
    } catch (e) {
      session.error = e.message || String(e);
    } finally {
      session.busy = false;
      session.stage = null;
      session.stream = "";
      session.els.streamEl = null;
      if (chat === session) {
        setComposerBusy(false);
        renderChatMessages();
        chat.els.input.focus();
      }
    }
  }

  // ---- Init ----------------------------------------------------------------

  async function init() {
    await CF_TIERS.load();
    buildPanel();
    const cfg = await chrome.storage.local.get([
      "cf_intent",
      "cf_skipPlaceholder",
      "cf_onlyNew",
      "cf_maxListings"
    ]);
    if (cfg.cf_intent) intentInput.value = cfg.cf_intent;
    skipPlaceholderEl.checked = cfg.cf_skipPlaceholder !== false; // default on
    onlyNewEl.checked = !!cfg.cf_onlyNew; // default off
    rebuildMaxPicker(cfg.cf_maxListings);
    await refreshQuotaUI();
    CF_TIERS.onChange(async () => {
      rebuildMaxPicker();
      // Mid-scan: leave the list and the Stop button alone; afterScan()
      // re-renders (or gates) once the scan settles.
      if (!scan) {
        // Read the class, not viewMode: an async view (profile, history,
        // chat) can finish behind the gate and overwrite viewMode.
        const wasGated = panel.classList.contains("cf-gated");
        if (applyGate()) return;
        CF_TIERS.ads.unmountAll();
        if (wasGated) setMode("results"); // signing in always lands on results
        if (wasGated || viewMode === "results") render();
        else if (viewMode === "chat" && chat) renderChatMessages();
        else if (viewMode === "profile") showProfile();
      }
      await refreshQuotaUI();
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshQuotaUI(); });
    await loadChats(); // so cards can show thread indicators synchronously
    if (!applyGate()) render(); // empty state (+ prescan ad slot) before the first scan
    togglePanel(true);
  }

  // Keep the chat cache in sync with writes from other tabs.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.cf_chats) chatsCache = changes.cf_chats.newValue || {};
    if (changes.cf_scanQuota) refreshQuotaUI();
    if ((changes.cf_usage || changes.cf_usageCaps || changes.cf_errors) && viewMode === "usage") showUsage();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "cf-toggle") togglePanel(true);
    if (msg?.type === "cf-scan") {
      togglePanel(true);
      if (!scan) onScan(); // ignore while a scan is already running
    }
  });

  init();
})();
