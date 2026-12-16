export function initCopyHandler(): void {
  const w = window as unknown as { __fbCopyBound?: boolean };
  if (w.__fbCopyBound) return;
  w.__fbCopyBound = true;

  let live = document.getElementById("fb-copy-live");
  if (!live) {
    live = document.createElement("span");
    live.id = "fb-copy-live";
    live.className = "fb-sr-only";
    live.setAttribute("role", "status");
    live.setAttribute("aria-live", "polite");
    live.setAttribute("aria-atomic", "true");
    document.body.appendChild(live);
  }

  document.addEventListener("click", async (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest("button[data-fb-copy]") as HTMLButtonElement | null;
    if (!btn) return;
    const targetId = btn.getAttribute("data-fb-copy") || "";
    const target = document.getElementById(targetId);
    const tip = btn.nextElementSibling as HTMLElement | null;
    if (!target) return;

    let msg = "Copied";
    try {
      await navigator.clipboard.writeText(target.textContent?.trim() || "");
    } catch {
      msg = "Copy failed";
    }
    if (tip) tip.textContent = msg;
    if (live) live.textContent = `${msg}: ${btn.getAttribute("aria-label") || "snippet"}`;
    setTimeout(() => {
      if (tip) tip.textContent = "";
    }, 1800);
  });
}
