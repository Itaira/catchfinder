// Landing-page motion: the header blends into the page at the top and turns
// into a floating pill once you scroll, the hero video loops, rotating
// words in headlines, sticky feature "films" that blur in and out as they
// scroll past, the statement's words lighting up, and blocks fading up as
// they enter. Without JS (or with reduced motion) everything is simply visible.
(() => {
  document.documentElement.classList.add("js");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const ease = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };

  // Header: transparent and full width at the very top, a pill once the page moves.
  const head = document.querySelector(".site-head");
  const onHead = () => head && head.classList.toggle("floating", scrollY > 8);

  // Hero video: with reduced motion, hold on the poster instead of looping.
  const demo = document.querySelector(".device video");
  if (demo && reduced) { demo.removeAttribute("autoplay"); demo.pause(); }

  // Rotating words: cycle the spans inside each .rotator. A film with a
  // provider picker selects the option that matches the current word.
  if (!reduced) {
    document.querySelectorAll(".rotator").forEach((r, k) => {
      const items = [...r.children];
      if (items.length < 2) return;
      const film = r.closest(".film");
      const opts = film ? [...film.querySelectorAll(".opt")] : [];
      let i = 0;
      setTimeout(() => setInterval(() => {
        const cur = items[i];
        cur.classList.remove("on"); cur.classList.add("out");
        setTimeout(() => cur.classList.remove("out"), 600);
        i = (i + 1) % items.length;
        items[i].classList.add("on");
        opts.forEach((o, j) => o.classList.toggle("sel", j === i));
      }, 2600), k * 900);
    });
  }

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
  const onWords = () => {
    if (!words.length) return;
    const r = words[0].parentElement.getBoundingClientRect(), vh = innerHeight;
    const progress = reduced ? 1 : clamp((vh * 0.85 - r.top) / (r.height + vh * 0.3));
    const n = Math.round(progress * words.length);
    words.forEach((w, i) => w.classList.toggle("on", i < n));
  };

  // Films: --vis rises as a film scrolls in and falls as it leaves. The CSS
  // only uses it on wide screens without reduced motion.
  const films = [...document.querySelectorAll(".film")];
  const onFilms = () => {
    const vh = innerHeight;
    films.forEach((f) => {
      const r = f.getBoundingClientRect();
      const p = clamp((vh - r.top) / (r.height + vh)); // 0 entering .. 1 gone
      f.style.setProperty("--vis", Math.min(ease(0.12, 0.36, p), 1 - ease(0.7, 0.9, p)).toFixed(3));
    });
  };

  let queued = false;
  const frame = () => { queued = false; onHead(); onWords(); onFilms(); };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(frame); } };
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);
  frame();

  // Fade-up (with a soft blur) for blocks below the hero.
  const targets = document.querySelectorAll(".numbers .wrap > div, .section-head, .plan, .faq details, .pricing .after, .closing .wrap");
  if (reduced || !("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
  }), { rootMargin: "0px 0px -8% 0px" });
  targets.forEach((t) => {
    const sib = t.parentElement ? [...t.parentElement.children].indexOf(t) : 0;
    t.classList.add("reveal");
    t.style.transitionDelay = (t.matches(".numbers .wrap > div, .plan") ? sib * 90 : 0) + "ms";
    io.observe(t);
  });
})();
