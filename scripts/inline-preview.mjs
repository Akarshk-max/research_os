/* Builds a single self-contained HTML file from dist/ for visual review.
   Not a shipping artefact — the desktop app loads dist/ normally. */
import fs from "node:fs";
import path from "node:path";

const dist = "dist";
let html = fs.readFileSync(path.join(dist, "index.html"), "utf8");

html = html.replace(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>/g, (_m, src) => {
  const code = fs.readFileSync(path.join(dist, src.replace(/^\.?\//, "")), "utf8");
  return `<script type="module">\n${code}\n</script>`;
});
html = html.replace(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_m, href) => {
  const css = fs.readFileSync(path.join(dist, href.replace(/^\.?\//, "")), "utf8");
  return `<style>\n${css}\n</style>`;
});

fs.writeFileSync("preview.html", html);
console.log("preview.html written:", (html.length / 1024).toFixed(0) + "KB");
