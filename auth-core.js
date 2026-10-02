// Catch Finder — PKCE helpers for Google sign-in through Supabase Auth.
// Pure (Web Crypto only); loaded into the service worker via importScripts.
// eslint-disable-next-line no-unused-vars
const CF_AUTH = (() => {
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  function randomVerifier() {
    const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
    return b64url(bytes); // 43 chars, unreserved charset
  }
  async function challengeFor(verifier) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return b64url(new Uint8Array(digest));
  }
  function authorizeUrl({ supabaseUrl, redirect, challenge }) {
    const u = new URL(supabaseUrl.replace(/\/+$/, "") + "/auth/v1/authorize");
    u.searchParams.set("provider", "google");
    u.searchParams.set("redirect_to", redirect);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "s256");
    return u.toString();
  }
  // launchWebAuthFlow resolves undefined when the user closes the popup.
  function parseRedirect(url) {
    if (!url) return { cancelled: true };
    const u = new URL(url);
    const code = u.searchParams.get("code");
    if (code) return { code };
    const err = u.searchParams.get("error_description") || u.searchParams.get("error");
    return err ? { error: err } : { cancelled: true };
  }
  function needsRefresh(expiresAt, now = Date.now(), skewMs = 5 * 60 * 1000) {
    return !(Number(expiresAt) > 0) || Number(expiresAt) - now < skewMs;
  }
  return { randomVerifier, challengeFor, authorizeUrl, parseRedirect, needsRefresh };
})();
globalThis.CF_AUTH = CF_AUTH;
