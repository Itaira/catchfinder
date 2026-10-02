// Sign-in is mandatory: until signed in, the popup offers only "Sign in to
// start" (the worker runs the Google flow); afterwards, "Scan current search".
const $ = (id) => document.getElementById(id);
const note = (text) => { $("note").textContent = text; $("note").style.display = text ? "block" : "none"; };

function applyGate() {
  const signedIn = CF_TIERS.isSignedIn();
  $("signin").hidden = signedIn;
  $("scan").hidden = !signedIn;
  $("intro").textContent = signedIn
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
  if (!CF_TIERS.isSignedIn()) return applyGate();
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
