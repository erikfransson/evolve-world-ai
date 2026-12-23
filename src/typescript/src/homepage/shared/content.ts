// The words and links every homepage design shares.
export interface PageLink {
  title: string;
  text: string;
  go: string; // the card's call to action
  href: string;
}

export const PAGES = {
  live: {
    title: "Live World",
    text: "One shared world of six realms that never stops evolving. Follow a creature to see what it senses, or add your own and see if its family survives.",
    go: "Open Live World",
    href: "live/",
  },
  ecosystem: {
    title: "Ecosystem",
    text: "Your own world in this tab. Creatures share regrowing food, bump into each other and pass their brains on to their children. Tune the world and watch what evolves.",
    go: "Open Ecosystem",
    href: "ecosystem/",
  },
  trials: {
    title: "Trials",
    text: "Each creature is tested alone in its own arena. Press Start and watch generations of brains learn to find food.",
    go: "Open Trials",
    href: "trials/",
  },
  arena: {
    title: "RL Arena",
    text: "Design a creature, train it in small worlds and watch its brain improve. Save your favourites.",
    go: "Open RL Arena",
    href: "arena/",
  },
} as const satisfies Record<string, PageLink>;

export type PageId = keyof typeof PAGES;

// How it works.
export const STEPS = [
  {
    title: "Sense",
    text: "Each creature sees the world through a fan of rays that pick up food, poison, walls and other creatures.",
  },
  {
    title: "Think",
    text: "A small neural network takes what it sees and what it remembers, and sets how it turns and its thrust, the push that moves it forward.",
  },
  {
    title: "Evolve",
    text: "Creatures that eat well have children with slightly changed brains. Over many generations, better behaviour takes over.",
  },
] as const;

export const AUTHOR = "Created by Erik Fransson";
export const REPO = "https://github.com/erikfransson/evolve-world-ai";
export const ISSUES = `${REPO}/issues`;
