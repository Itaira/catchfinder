document.getElementById("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

document.getElementById("scan").addEventListener("click", async () => {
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
