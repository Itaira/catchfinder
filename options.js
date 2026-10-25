const fields = {
  geminiKey: "cf_geminiKey",
  geminiRankModel: "cf_geminiRankModel",
  geminiInspectModel: "cf_geminiInspectModel",
  apiKey: "cf_apiKey",
  rankModel: "cf_rankModel",
  inspectModel: "cf_inspectModel",
  intent: "cf_intent"
};

const defaults = {
  cf_provider: "gemini",
  cf_geminiKey: "",
  cf_geminiRankModel: "gemini-3.5-flash-lite",
  cf_geminiInspectModel: "gemini-3.8-flash",
  cf_apiKey: "",
  cf_rankModel: "claude-haiku-4-5",
  cf_inspectModel: "claude-sonnet-4-6",
  cf_intent: ""
};

const PROVIDERS = ["gemini", "claude", "nano"];

// ---- Provider picker --------------------------------------------------------

function currentProvider() {
  const checked = document.querySelector('input[name="provider"]:checked');
  return checked ? checked.value : defaults.cf_provider;
}

function showProvider(p) {
  if (!PROVIDERS.includes(p)) p = defaults.cf_provider;
  for (const radio of document.querySelectorAll('input[name="provider"]')) {
    radio.checked = radio.value === p;
    radio.closest(".provider").classList.toggle("selected", radio.value === p);
  }
  for (const id of PROVIDERS) {
    document.getElementById("section-" + id).classList.toggle("active", id === p);
  }
  if (p === "nano") refreshNanoStatus();
}

document.getElementById("providers").addEventListener("change", (e) => {
  if (e.target.name === "provider") showProvider(e.target.value);
});

// ---- Chrome built-in (Gemini Nano) -----------------------------------------

const NANO_LABELS = {
  available: ["ok", "Ready — the on-device model is downloaded."],
  downloadable: ["warn", "Model not downloaded yet. Click the button below to fetch it."],
  downloading: ["warn", "Model is downloading… you can leave this page open."],
  unavailable: ["bad", "Not available on this device (unsupported hardware, low disk space, or the built-in AI is disabled)."],
  unsupported: ["bad", "This Chrome doesn't support built-in AI. Update Chrome or pick another provider."]
};

function setNanoStatus(state, text) {
  const line = document.getElementById("nanoStatus");
  line.classList.remove("ok", "warn", "bad");
  if (state) line.classList.add(state);
  document.getElementById("nanoStatusText").textContent = text;
}

// Ask the background worker for availability; it may not answer if it's
// mid-reload or doesn't implement nanoStatus yet, so fall back to asking the
// Prompt API from this page directly.
async function queryNanoStatus() {
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ cmd: "nanoStatus" });
  } catch (_) {
    res = null;
  }
  if (res && res.availability) return res;

  if (typeof LanguageModel === "undefined") return { availability: "unsupported" };
  try {
    const a = await LanguageModel.availability();
    return { availability: a === "available" || a === "downloadable" || a === "downloading" ? a : "unavailable" };
  } catch (e) {
    return { availability: "unavailable", detail: e && e.message };
  }
}

async function refreshNanoStatus() {
  setNanoStatus("", "Checking availability…");
  const btn = document.getElementById("nanoDownload");
  const res = await queryNanoStatus();
  const [state, text] = NANO_LABELS[res.availability] || ["bad", "Couldn't determine availability."];
  setNanoStatus(state, res.detail ? `${text} (${res.detail})` : text);
  btn.disabled = res.availability !== "downloadable" && res.availability !== "downloading";
  btn.textContent = res.availability === "available" ? "Model ready" : "Download on-device model";
}

async function downloadNano() {
  const btn = document.getElementById("nanoDownload");
  const prog = document.getElementById("nanoProgress");
  const bar = document.getElementById("nanoProgressBar");
  if (typeof LanguageModel === "undefined") {
    setNanoStatus("bad", NANO_LABELS.unsupported[1]);
    return;
  }
  btn.disabled = true;
  bar.style.width = "0%";
  prog.classList.add("show");
  setNanoStatus("warn", "Starting download… (0%)");
  try {
    const session = await LanguageModel.create({
      monitor(m) {
        m.addEventListener("downloadprogress", (e) => {
          // Newer Chrome reports e.loaded as 0..1; older builds report bytes.
          const frac = e.total ? e.loaded / e.total : e.loaded;
          const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
          bar.style.width = pct + "%";
          setNanoStatus("warn", `Downloading on-device model… (${pct}%)`);
        });
      }
    });
    if (session && session.destroy) session.destroy();
    bar.style.width = "100%";
    setTimeout(() => prog.classList.remove("show"), 800);
    await refreshNanoStatus();
  } catch (e) {
    prog.classList.remove("show");
    setNanoStatus("bad", "Download failed: " + ((e && e.message) || String(e)));
    btn.disabled = false;
  }
}

document.getElementById("nanoDownload").addEventListener("click", downloadNano);

// ---- Load / save -------------------------------------------------------------

// ---- Tier (Cloud dims the picker; Free gets the settings ad slot) ------------

function applyTier() {
  const pro = CF_TIERS.isPro();
  const cloud = CF_TIERS.isCloud();
  document.getElementById("providers").classList.toggle("dimmed", cloud);
  document.getElementById("proNote").style.display = cloud ? "" : "none";
  CF_TIERS.ads.unmountAll();
  if (!pro) {
    CF_TIERS.ads.mountAd("settings", document.getElementById("settings-ad"), {
      onCta: () => { document.getElementById("proSoon").style.display = ""; }
    });
  }
}
document.getElementById("devPro").addEventListener("change", (e) =>
  e.target.checked ? chrome.storage.local.set({ cf_devTier: "pro" }) : chrome.storage.local.remove("cf_devTier"));

async function load() {
  await CF_TIERS.load();
  applyTier();
  CF_TIERS.onChange(applyTier);
  if (/dev/i.test(chrome.runtime.getManifest().version_name || "")) {
    document.getElementById("devRow").style.display = "";
    const { cf_devTier } = await chrome.storage.local.get("cf_devTier");
    document.getElementById("devPro").checked = cf_devTier === "pro";
  }
  const cfg = await chrome.storage.local.get([...Object.values(fields), "cf_provider"]);
  for (const [id, key] of Object.entries(fields)) {
    const v = cfg[key] != null ? cfg[key] : defaults[key];
    if (v !== undefined && v !== null) document.getElementById(id).value = v;
  }
  // Migration rule: existing users with a Claude key stay on Claude; everyone
  // else defaults to Gemini.
  let provider = cfg.cf_provider;
  if (!PROVIDERS.includes(provider)) provider = cfg.cf_apiKey ? "claude" : "gemini";
  showProvider(provider);
}

async function save() {
  const out = { cf_provider: currentProvider() };
  for (const [id, key] of Object.entries(fields)) {
    out[key] = document.getElementById(id).value.trim();
  }
  await chrome.storage.local.set(out);
  const saved = document.getElementById("saved");
  saved.classList.add("show");
  setTimeout(() => saved.classList.remove("show"), 1500);
}

document.getElementById("save").addEventListener("click", save);
load();
