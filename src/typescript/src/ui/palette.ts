// Colours of the simulated worlds. Graphs, brain views and text take theirs from base.css: ui/themeColors.ts.
export const FOOD = "#4ade80";
export const POISON = "#e040fb";
export const OTHER = "#7dd3fc"; // the rest of a generation
export const LABEL = "#8fae9f"; // unused, as AXIS: remove both when the Live ground pictures are next rebuilt, their hash covers this file (mapImage.test.ts)
export const AXIS = "rgba(143, 174, 159, 0.5)";
export const BACKGROUND = "#0b1d16";
export const WALL = "#9fb8ad";
export const FLOOR = "#102d36"; // the deep silt floor of a world
export const SILT_SHADOW = [2, 9, 12] as const; // rgb of the shadow around rock and ground patches
export const RAY_NONE = "#9db3a8"; // a ray that hit nothing
export const RAY_WALL = "#facc15";
