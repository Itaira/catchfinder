// While CF_TIERS.isGated() (off by default — sign-in is optional) the popup
// offers only "Sign in to start"; otherwise, "Scan current search".
const $ = (id) => document.getElementById(id);
const note = (text) => { $("note").textContent = text; $("note").style.display = text ? "block" : "none"; };

function applyGate() {
  const open = !CF_TIERS.isGated();
  $("signin").hidden = open;
  $("scan").hidden = !open;
  $("intro").textContent = open
    ? "Open a Facebook Marketplace search, then scan it."
    : "Sign in with Google to start. The Free plan costs nothing.";
}

$("signin").addEventListener("click", () => {
  $("signin").disabled = true;
  note("");
  chrome.runtime.sendMessage({ cmd: "signIn" }, (r) => {
    $("signin").disabled = false;
    if (!r || !r.ok) note((r && r.error) || "Sign-in failed. Try again.");
    // success: cf_account changes → CF_TIERS.onChange → applyGate()
  });
});

document.getElementById("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

document.getElementById("scan").addEventListener("click", async () => {
  if (CF_TIERS.isGated()) return applyGate();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/facebook\.com\/marketplace/.test(tab.url || "")) {
    document.getElementById("note").style.display = "block";
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "cf-scan" });
    window.close();
  } catch (_) {
    document.getElementById("note").textContent =
      "Reload the Marketplace tab, then try again.";
    document.getElementById("note").style.display = "block";
  }
});

CF_TIERS.onChange(applyGate);
CF_TIERS.load().then(applyGate);
