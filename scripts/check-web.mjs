#!/usr/bin/env node
/**
 * Build check for the local UI (DESIGN-V2 §10.2, §10.4): the bundle must
 * satisfy the CSP `default-src 'self'; frame-ancestors 'none'` — no inline
 * <script> (Vite's modulepreload polyfill is an inline module script), no
 * inline event handlers in index.html, and the assets it references exist.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "dist", "web");
const index = join(web, "index.html");
const problems = [];
if (!existsSync(index)) {
  problems.push("dist/web/index.html is missing (vite build did not run)");
} else {
  const html = readFileSync(index, "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scripts) {
    if (!/\bsrc=/.test(attrs)) problems.push(`inline <script> without src: ${body.slice(0, 80)}`);
    if (body.trim()) problems.push(`<script> has inline content: ${body.slice(0, 80)}`);
  }
  if (!scripts.some(([, attrs]) => /\bsrc=["']\/assets\//.test(attrs))) problems.push("no built module script referenced from index.html");
  if (/\son[a-z]+\s*=/i.test(html)) problems.push("inline event handler attribute in index.html");
  for (const m of html.matchAll(/(?:src|href)=["'](\/[^"']+)["']/g)) {
    const rel = m[1].replace(/^\//, "");
    if (!existsSync(join(web, rel))) problems.push(`referenced asset missing: ${m[1]}`);
  }
}
if (problems.length) {
  console.error(`[check-web] FAIL:\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}
console.log("[check-web] ok: dist/web satisfies the CSP build rules");
