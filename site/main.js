// Landing-page motion: the statement's words light up as it scrolls through
// the viewport, and sections fade up as they enter. Without JS (or with
// reduced motion) everything is simply visible.
(() => {
  document.documentElement.classList.add("js");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Statement: wrap each word; highlight the "hunting" words.
  const HL = /^(best|rare|undervalued)$/i;
  const words = [];
  document.querySelectorAll(".reveal-words").forEach((p) => {
    const parts = p.textContent.trim().split(/\s+/);
    p.textContent = "";
    parts.forEach((t, i) => {
      const w = document.createElement("span");
      w.className = "w" + (HL.test(t.replace(/[^\w]/g, "")) ? " hl" : "");
      w.textContent = t;
      p.append(w, i < parts.length - 1 ? " " : "");
      words.push(w);
    });
  });
  if (words.length) {
    const p = words[0].parentElement;
    const update = () => {
      const r = p.getBoundingClientRect(), vh = innerHeight;
      const progress = reduced ? 1 : Math.min(1, Math.max(0, (vh * 0.85 - r.top) / (r.height + vh * 0.3)));
      const n = Math.round(progress * words.length);
      words.forEach((w, i) => w.classList.toggle("on", i < n));
    };
    addEventListener("scroll", update, { passive: true });
    addEventListener("resize", update);
    update();
  }

  // Fade-up for sections below the hero.
  const targets = document.querySelectorAll(".numbers .wrap > div, .section-head, .step, .compare, .faq details, .pricing .after");
  if (reduced || !("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
  }), { rootMargin: "0px 0px -8% 0px" });
  targets.forEach((t, i) => { t.classList.add("reveal"); t.style.transitionDelay = (t.matches(".numbers .wrap > div") ? (i % 3) * 90 : 0) + "ms"; io.observe(t); });
})();
