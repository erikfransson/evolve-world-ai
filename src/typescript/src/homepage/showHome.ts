import { HOME_VARIANTS } from "./variant.ts";
import type { HomeEntry } from "./variant.ts";

// The first design, or the one the address names (?home=b).
export function startVariant(search: string, variants = HOME_VARIANTS): HomeEntry {
  const id = new URLSearchParams(search).get("home");
  return variants.find((v) => v.id === id) ?? variants[0]!;
}

// Shows the design in host. onError runs when it cannot be loaded or mounted. The promise settles when it is up.
export async function showHome(host: HTMLElement, onError: () => void, variants = HOME_VARIANTS): Promise<void> {
  const entry = startVariant(location.search, variants);
  try {
    const variant = await entry.load();
    const root = document.createElement("div");
    root.className = `home-${entry.id}`;
    host.append(root);
    variant.mount(root);
  } catch (error) {
    console.error(`Homepage design ${entry.id}:`, error);
    host.replaceChildren();
    onError();
  }
}
