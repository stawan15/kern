(() => {
  const header = document.querySelector("[data-header]");
  const navToggle = document.querySelector("[data-nav-toggle]");
  const nav = document.querySelector("[data-nav]");

  function closeNav() {
    if (!header || !navToggle) return;
    header.classList.remove("nav-open");
    navToggle.setAttribute("aria-expanded", "false");
    navToggle.setAttribute("aria-label", "Open menu");
  }

  if (header && navToggle && nav) {
    navToggle.addEventListener("click", () => {
      const open = header.classList.toggle("nav-open");
      navToggle.setAttribute("aria-expanded", String(open));
      navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });

    nav.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("a")) closeNav();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && header.classList.contains("nav-open")) {
        closeNav();
        navToggle.focus();
      }
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth > 860 && header.classList.contains("nav-open")) closeNav();
    });
  }


  const ticker = document.querySelector("[data-ticker]");
  const tickerToggle = document.querySelector("[data-ticker-toggle]");
  if (ticker && tickerToggle) {
    tickerToggle.addEventListener("click", () => {
      const paused = ticker.classList.toggle("is-paused");
      tickerToggle.setAttribute("aria-pressed", String(paused));
      tickerToggle.setAttribute("aria-label", paused ? "Play ticker" : "Pause ticker");
      tickerToggle.textContent = paused ? "Play" : "Pause";
    });
  }

  function syncHeader() {
    if (!header) return;
    header.classList.toggle("is-scrolled", window.scrollY > 8);
  }
  syncHeader();
  window.addEventListener("scroll", syncHeader, { passive: true });

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Fall back to a selection copy when clipboard permission is denied.
      }
    }
    const active = document.activeElement;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.tabIndex = -1;
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    try {
      try {
        area.focus({ preventScroll: true });
      } catch {
        area.focus();
      }
      area.select();
      if (typeof area.setSelectionRange === "function") {
        area.setSelectionRange(0, area.value.length);
      }
      const copied = document.execCommand("copy");
      if (!copied) throw new Error("copy failed");
    } finally {
      area.remove();
      if (active && active !== document.body && typeof active.focus === "function") {
        active.focus({ preventScroll: true });
      }
    }
  }

  const copyTimers = new WeakMap();
  for (const button of document.querySelectorAll("[data-copy]")) {
    const label = button.querySelector(".copy-text");
    if (label) {
      button.dataset.originalLabel = label.textContent ?? "";
    }
    const originalAria = button.getAttribute("aria-label");
    if (originalAria !== null) button.dataset.originalAria = originalAria;

    button.addEventListener("click", async () => {
      const selector = button.getAttribute("data-copy");
      const target = selector ? document.querySelector(selector) : null;
      if (!target) return;
      const status = button
        .closest(".code-card, .cta-card, .hero-install")
        ?.querySelector("[data-copy-status]");

      const existingTimer = copyTimers.get(button);
      if (existingTimer) {
        window.clearTimeout(existingTimer);
        copyTimers.delete(button);
      }

      let copied = false;
      try {
        await copyText(target.textContent ?? "");
        copied = true;
        button.classList.add("is-copied");
        if (label) label.textContent = "Copied";
        if (originalAria !== null) {
          button.setAttribute(
            "aria-label",
            originalAria.replace(/^Copy\b/i, "Copied"),
          );
        }
        if (status) {
          status.classList.remove("is-error");
          status.textContent = button.dataset.copySuccess ?? "Copied to clipboard.";
        }
      } catch {
        button.classList.remove("is-copied");
        if (label) label.textContent = button.dataset.originalLabel ?? "Copy";
        if (originalAria !== null) {
          button.setAttribute("aria-label", button.dataset.originalAria ?? originalAria);
        }
        if (status) {
          status.classList.add("is-error");
          status.textContent = "Copy failed — select the command manually.";
        }
      }
      if (!copied) return;

      const timer = window.setTimeout(() => {
        button.classList.remove("is-copied");
        if (label) label.textContent = button.dataset.originalLabel ?? "Copy";
        if (originalAria !== null) {
          button.setAttribute("aria-label", button.dataset.originalAria ?? originalAria);
        }
        if (status) {
          status.classList.remove("is-error");
          status.textContent = "";
        }
        copyTimers.delete(button);
      }, 2200);
      copyTimers.set(button, timer);
    });
  }
})();
