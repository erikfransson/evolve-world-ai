// One homepage design. showHome.ts gives mount a fresh, empty element with the class home-<id>.
export interface HomeVariant {
  mount(root: HTMLElement): () => void; // returns the unmount: stops every animation, timer and listener the design started
}

export interface HomeEntry {
  id: string; // its folder, and its name in the address (?home=b)
  load: () => Promise<HomeVariant>; // a dynamic import, so a visitor downloads only the design on screen
}

// The first one is the homepage. The others are kept to look at by link.
export const HOME_VARIANTS: readonly HomeEntry[] = [
  { id: "a", load: () => import("./a/index.ts") }, // Observatory
  { id: "b", load: () => import("./b/index.ts") }, // Field guide
  { id: "c", load: () => import("./c/index.ts") }, // Playground
  { id: "classic", load: () => import("./classic/index.ts") },
];
