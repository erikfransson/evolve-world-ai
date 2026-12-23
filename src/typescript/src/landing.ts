import "./base.css";
import "./header.css";
import "./homepage/home.css";
import { showHome } from "./homepage/showHome.ts";

// The homepage: the site's header over the design (homepage/variant.ts lists them).
const plain = document.getElementById("homePlain")!;
void showHome(document.getElementById("home")!, () => plain.classList.add("show"))
  .then(() => location.hash && document.getElementById(location.hash.slice(1))?.scrollIntoView()); // the section did not exist when the browser looked for it
