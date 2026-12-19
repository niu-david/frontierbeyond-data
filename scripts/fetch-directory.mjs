// Company directory and resources, from the published "Directory Feed" and "Resources Feed"
// sheet tabs. Runs after fetch-jobs.mjs in the daily workflow.
//
//   node scripts/fetch-directory.mjs [--out DIR]
//
// Writes data/companies.json (frontierbeyond.com/companies) and data/resources.json
// (frontierbeyond.com/resources). Each file is guarded on its own: if its tab can't be read,
// or its row count falls by more than half, that file keeps yesterday's version, the reason
// goes into status.json (guard), and the workflow opens a data-guard issue and fails.
// FORCE_WRITE=1 (the workflow's force input) accepts a real drop.
//
// Open-role counts, logos and brand colors come from data/jobs.json, matched by company name
// first and slug second (directory slugs don't always match the jobs slugs).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const outIndex = process.argv.indexOf("--out");
const outDir = outIndex > -1 ? path.resolve(process.argv[outIndex + 1]) : path.join(root, "data");
await mkdir(outDir, { recursive: true });
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const generatedAt = new Date().toISOString();
const force = process.env.FORCE_WRITE === "1";
const UA = { "User-Agent": "FrontierBeyond directory (frontierbeyond.com/companies)" };

async function getText(url) {
  try {
    const response = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(20000) });
    return response.ok ? await response.text() : null;
  } catch { return null; }
}

// Same parser as fetch-jobs.mjs, but keeps header names as written (snake_case in these tabs).
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head = [], ...body] = rows.filter((r) => r.some((c) => c.trim()));
  const keys = head.map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""));
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] || "").trim()])));
}

const readJson = async (file, fallback) => { try { return JSON.parse(await readFile(path.join(outDir, file), "utf8")); } catch { return fallback; } };
const list = (s) => (s || "").split(/[,;]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const isUrl = (s) => /^https?:\/\//i.test(s || "") ? s : null;
const LOCAL = /^(WA|OR)$/i;

// Reads one feed, builds its file, and writes it unless a guard trips. Returns its status entry.
async function writeFeed({ name, file, url, build }) {
  const previous = await readJson(file, null);
  const previousCount = previous?.list?.length || 0;
  const guard = [];
  const text = url ? await getText(url) : null;
  // An unpublished tab can come back as an HTML page with no slug/name columns.
  const rows = text ? parseCsv(text).filter((r) => r.slug && r.name) : [];
  if (!url) guard.push(`${name}: feed URL not set`);
  else if (!rows.length) guard.push(`${name}: sheet unavailable or empty (is the tab still published?)`);
  // Duplicate slugs would collide on future per-company pages; keep the first and say so.
  const seen = new Set();
  const items = (rows.length ? build(rows) : []).filter((x) => (seen.has(x.slug) ? (console.warn(`Duplicate slug skipped in ${file}: ${x.slug}`), false) : seen.add(x.slug)));
  if (rows.length && previousCount && items.length < previousCount * 0.5) guard.push(`${name}: fell from ${previousCount} to ${items.length}`);

  const keepOld = guard.length > 0 && !force;
  if (keepOld) console.warn(`GUARD: kept yesterday's ${file}. ${guard.join("; ")}.`);
  else {
    await writeFile(path.join(outDir, file), JSON.stringify({ updated: today, generatedAt, count: items.length, list: items }) + "\n");
    console.log(`${file}: ${items.length} ${name}.${force && guard.length ? ` Forced past: ${guard.join("; ")}.` : ""}`);
  }
  return { entry: { file, count: keepOld ? previousCount : items.length, updated: keepOld ? previous?.updated || null : today, kept: keepOld || undefined }, guard: keepOld ? guard : [], forced: force && guard.length ? guard : [] };
}

// ---- Companies ----------------------------------------------------------------------

const CLASSIFICATIONS = ["Core Space", "Space Enabling", "Space Applications"];
const jobs = await readJson("jobs.json", { list: [] });
const jobsByName = new Map(jobs.list.map((c) => [c.company.toLowerCase(), c]));
const jobsBySlug = new Map(jobs.list.map((c) => [c.slug, c]));

const companies = await writeFeed({
  name: "companies",
  file: "companies.json",
  url: process.env.DIRECTORY_CSV,
  build: (rows) => rows.map((r) => {
    const classification = CLASSIFICATIONS.find((c) => c.toLowerCase() === r.classification.toLowerCase()) || null;
    if (!classification) console.warn(`Unknown classification for ${r.name}: "${r.classification}"`);
    const hq = { city: r.hq_city || null, state: r.hq_state || null };
    const local = { city: r.local_office_city || null, state: r.local_office_state || null };
    // The city on the card: the Washington/Oregon site. HQ when it's local, otherwise the
    // local office. Blank when neither names a city (the page then shows the state).
    const site = LOCAL.test(hq.state || "") ? hq : LOCAL.test(local.state || "") ? local : { city: null, state: null };
    const job = jobsByName.get(r.name.toLowerCase()) || jobsBySlug.get(r.slug) || jobsBySlug.get(slugify(r.name));
    // openRoles is null when the company's jobs aren't tracked, so the page can tell
    // "no roles found" from "not checked".
    const tracked = job && job.status !== "not-tracked";
    return {
      slug: r.slug,
      name: r.name,
      classification,
      description: r.description,
      category: (r.primary_category || "").toLowerCase() || null,
      tags: list(r.tags),
      city: site.city,
      state: site.state || "WA",
      hq,
      localOffice: local.city || local.state ? local : null,
      website: isUrl(r.website),
      careersUrl: isUrl(r.careers_url) || job?.careersUrl || null,
      linkedin: isUrl(r.linkedin),
      episodes: list(r.episode_slugs),
      openRoles: tracked ? job.roles.length : null,
      jobsSlug: job?.slug || null, // for links to frontierbeyond.com/jobs/?company=<jobsSlug>
      logo: job?.logo || null,
      logoBg: job?.logoBg || null,
      color: job?.color || null,
      lastVerified: /^\d{4}-\d{2}-\d{2}$/.test(r.last_verified) ? r.last_verified : null,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" })),
});

// ---- Resources ----------------------------------------------------------------------

const resources = await writeFeed({
  name: "resources",
  file: "resources.json",
  url: process.env.RESOURCES_CSV,
  build: (rows) => rows.map((r) => ({
    slug: r.slug,
    name: r.name,
    category: (r.category || "").toLowerCase() || null,
    description: r.description,
    audience: list(r.audience),
    cost: (r.cost || "").toLowerCase() || null,
    city: r.city || null,
    state: r.state || null,
    url: isUrl(r.url),
    // Optional "featured" column (yes/true/1): an editorial pick, shown with a Featured label.
    // Never paid. Missing column = nothing featured.
    featured: /^(y|yes|true|1|featured)$/i.test(r.featured || "") || undefined,
    lastVerified: /^\d{4}-\d{2}-\d{2}$/.test(r.last_verified) ? r.last_verified : null,
  })),
});

// ---- Status -------------------------------------------------------------------------
// fetch-jobs.mjs has already written status.json for today; add the feeds to it.
const status = await readJson("status.json", { updated: today });
status.generatedAt = generatedAt;
status.feeds = { companies: companies.entry, resources: resources.entry };
const guard = [...companies.guard, ...resources.guard];
status.guard = [...(status.guard || []).filter((g) => !/^(companies|resources):/.test(g)), ...guard];
const forced = [...(status.forced || []).filter((g) => !/^(companies|resources):/.test(g)), ...companies.forced, ...resources.forced];
status.forced = forced.length ? forced : undefined;
await writeFile(path.join(outDir, "status.json"), JSON.stringify(status, null, 1) + "\n");
