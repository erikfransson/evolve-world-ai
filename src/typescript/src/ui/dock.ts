// The panel beside the world: tabs that show one pane at a time, and a button on the world that folds the whole panel away (remembered under storageKey).
export interface Dock {
  show(pane: string): void;
}

export function initDock(layout: HTMLElement, storageKey = ""): Dock {
  const tabs = [...layout.querySelectorAll<HTMLButtonElement>(".dock-tabs [data-pane]")];
  const show = (pane: string): void => {
    const focused = document.activeElement;
    for (const t of tabs) {
      const on = t.dataset.pane === pane;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")!)!.hidden = !on;
    }
    if (focused?.closest(".pane[hidden]")) tabs.find((t) => t.dataset.pane === pane)?.focus({ preventScroll: true }); // hiding its pane would drop the focus
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => show(t.dataset.pane!));
    t.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const next = tabs[(i + step + tabs.length) % tabs.length]!;
      show(next.dataset.pane!);
      next.focus();
    });
  });

  const toggle = layout.querySelector<HTMLButtonElement>(".dock-toggle");
  if (toggle) {
    let open = true;
    try {
      open = localStorage.getItem(storageKey) !== "closed";
    } catch {
      // storage blocked: open
    }
    const apply = (): void => {
      layout.classList.toggle("dock-closed", !open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.title = open ? "Hide the panel" : "Show the panel";
      toggle.setAttribute("aria-label", toggle.title);
    };
    toggle.addEventListener("click", () => {
      open = !open;
      apply();
      try {
        localStorage.setItem(storageKey, open ? "open" : "closed");
      } catch {
        // storage blocked: holds for this page only
      }
    });
    apply();
  }
  return { show };
}

// Popovers made of <details class="pop">: a click elsewhere or Escape closes them.
export function initPopovers(): void {
  const openOnes = (): NodeListOf<HTMLDetailsElement> => document.querySelectorAll<HTMLDetailsElement>("details.pop[open]");
  document.addEventListener("pointerdown", (e) => {
    for (const d of openOnes()) if (!d.contains(e.target as Node)) d.open = false;
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    for (const d of openOnes()) {
      d.open = false;
      d.querySelector("summary")?.focus();
    }
  });
}
