// CF_AUTH: PKCE helpers (RFC 7636), authorize URL, redirect parsing, refresh timing.
const vm = require("vm"), fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const ctx = { console, crypto: require("crypto").webcrypto, TextEncoder, URL, URLSearchParams, btoa, atob };
ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, "auth-core.js"), "utf8"), ctx, { filename: "auth-core.js" });
(async () => {
  const A = ctx.CF_AUTH; const checks = {};
  const v = A.randomVerifier();
  checks["verifier 43..128 url-safe chars"] = /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
  checks["two verifiers differ"] = A.randomVerifier() !== v;
  const ch = await A.challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
  checks["challenge = base64url(sha256) (RFC 7636 vector)"] = ch === "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
  const url = new URL(A.authorizeUrl({ supabaseUrl: "https://p.supabase.co", redirect: "https://abc.chromiumapp.org/", challenge: "C" }));
  checks["authorize url"] = url.origin + url.pathname === "https://p.supabase.co/auth/v1/authorize" && url.searchParams.get("provider") === "google" && url.searchParams.get("redirect_to") === "https://abc.chromiumapp.org/" && url.searchParams.get("code_challenge") === "C" && url.searchParams.get("code_challenge_method") === "s256";
  checks["parse code"] = A.parseRedirect("https://abc.chromiumapp.org/?code=xyz").code === "xyz";
  checks["parse error"] = A.parseRedirect("https://abc.chromiumapp.org/?error=access_denied&error_description=User+denied").error === "User denied";
  checks["parse cancel"] = A.parseRedirect(undefined).cancelled === true;
  checks["needsRefresh: fresh → false"] = A.needsRefresh(Date.now() + 60 * 60 * 1000) === false;
  checks["needsRefresh: <5 min → true"] = A.needsRefresh(Date.now() + 4 * 60 * 1000) === true;
  checks["needsRefresh: missing → true"] = A.needsRefresh(0) === true;
  let fail = 0; for (const [k, ok] of Object.entries(checks)) { console.log((ok ? "PASS " : "FAIL ") + k); if (!ok) fail++; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("FAIL threw:", e.message); process.exit(1); });
