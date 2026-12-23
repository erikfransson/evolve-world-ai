// The realms of the Live map that have a founder: name, place (share of the map's width and height), the founder seeded there and its lineage colour.
// Copied from sim/maps/clock.ts (regions, in the order the server seeds them) so the page does not load the map; homeFieldGuide.test.ts compares the two.
export interface Realm {
  title: string;
  founder: string; // id in public/live-founders.json
  x: number;
  y: number;
  hue: number; // the lineage's hue in the Live World, HSL degrees
  ink: number; // the same colour as an OKLCH hue, so all six inks are equally dark on paper and equally bright at night
}

export const REALMS: readonly Realm[] = [
  { title: "The Crags", founder: "juggernaut", x: 0.35, y: 0.15, hue: 120, ink: 145 },
  { title: "The Blight", founder: "oracle", x: 0.693, y: 0.228, hue: 55, ink: 95 },
  { title: "The Mire", founder: "gentle", x: 0.851, y: 0.599, hue: 300, ink: 328 },
  { title: "The Bloom", founder: "grazer", x: 0.62, y: 0.852, hue: 0, ink: 27 },
  { title: "The Flats", founder: "rammer", x: 0.275, y: 0.803, hue: 230, ink: 266 },
  { title: "The Steppe", founder: "pathfinder", x: 0.19, y: 0.433, hue: 185, ink: 200 },
];

export const realmOf = (founder: string): Realm | undefined => REALMS.find((r) => r.founder === founder);
