import "./base.css";
import "./header.css";
import "./homepage/home.css";

// The homepage under the site's header. When it cannot be loaded or started, index.html's plain page takes its place.
const home = document.getElementById("home")!;
import("./homepage/index.ts").then(({ mount }) => {
  mount(home);
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); // the section did not exist when the browser looked for it
}).catch((error) => {
  console.error("Homepage:", error);
  home.replaceChildren();
  document.getElementById("homePlain")!.classList.add("show");
});
