// Dry-run posted-pay coverage for Washington roles.
// Reads live ATS list payloads and prints coverage. Does not write data/ files.
// Workday is skipped: list responses have no pay, and extra detail requests are not allowed.
//
//   node scripts/salary-coverage.mjs
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  salaryFromAmazon,
  salaryFromAshby,
  salaryFromGreenhouse,
  salaryFromLever,
  salaryFromWorkable,
} from "./salary.mjs";

const root = path.resolve(import.meta.dirname, "..");
const UA = { "User-Agent": "FrontierBeyond jobs page (frontierbeyond.com/jobs)" };
const WA_PLACES = [
  "Seattle", "Redmond", "Kent", "Bellevue", "Bothell", "Tukwila", "Kirkland", "Everett", "Renton",
  "Tacoma", "Woodinville", "Issaquah", "Mukilteo", "Puyallup", "SeaTac", "Sedro-Woolley", "Gig Harbor",
  "Spokane", "Richland", "Lynnwood", "Auburn", "Federal Way", "Spanaway", "Brewster", "Olympia", "Vancouver, WA",
  "Arlington, WA", "Fife", "Frederickson", "Moses Lake", "Bremerton", "Marysville", "Burlington, WA", "Kenmore",
];
const waPattern = new RegExp(`\\b(${WA_PLACES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b|,\\s*WA\\b|\\bWA\\s*(,|$|-|\\d)|Washington(?!,? ?D\\.?C)(?! DC)`, "i");

async function getJson(url, timeoutMs = 60000) {
  const response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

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
  const keys = head.map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, ""));
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] || "").trim()])));
}

async function loadSources() {
  const fallback = JSON.parse(await readFile(path.join(root, "data", "job-sources.json"), "utf8"));
  const csvUrl = process.env.JOBS_COMPANIES_CSV || "https://docs.google.com/spreadsheets/d/e/2PACX-1vRFvoXwkBn0Xv6BlHg4M-o63_nmxcf1FV78UK1gRNLLhD4FwuBCDJ7iK84HxgSfEVcbwt8ra7DLr5Rd/pub?gid=893154918&single=true&output=csv";
  try {
    const text = await (await fetch(csvUrl, { headers: UA, signal: AbortSignal.timeout(20000) })).text();
    const rows = parseCsv(text).filter((r) => r.company && !/^skip/i.test(r.status || ""));
    if (rows.length) return rows.map((r) => ({ company: r.company, ats: (r.ats || "").toLowerCase() || null, slug: r.slug || null, waHq: /yes|true|hq/i.test(r.wahq || "") }));
  } catch {}
  return fallback;
}

async function waJobs(source) {
  if (source.ats === "greenhouse") {
    const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${source.slug}/jobs?content=true`);
    return (data.jobs || []).map((j) => ({ title: j.title, location: j.location?.name || "", salary: salaryFromGreenhouse(j) }));
  }
  if (source.ats === "lever") {
    const data = await getJson(`https://api.lever.co/v0/postings/${source.slug}?mode=json`);
    return (Array.isArray(data) ? data : []).map((j) => ({ title: j.text, location: [j.categories?.location, ...(j.categories?.allLocations || [])].filter(Boolean).join(" / "), salary: salaryFromLever(j) }));
  }
  if (source.ats === "ashby") {
    const data = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${source.slug}?includeCompensation=true`);
    return (data.jobs || []).filter((j) => j.isListed !== false).map((j) => ({ title: j.title, location: [j.location, ...(j.secondaryLocations || []).map((l) => l.location)].filter(Boolean).join(" / "), salary: salaryFromAshby(j) }));
  }
  if (source.ats === "workable") {
    const data = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${source.slug}`);
    return (data.jobs || []).map((j) => ({ title: j.title, location: [j.city, j.state, j.country].filter(Boolean).join(", "), salary: salaryFromWorkable(j) }));
  }
  if (source.ats === "amazon") {
    const out = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const data = await getJson(`https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(source.slug)}&loc_query=Washington%2C%20United%20States&country=USA&result_limit=100&offset=${offset}`);
      for (const j of data.jobs || []) {
        if (!/leo|kuiper|satellite|spacecraft|antenna|payload|avionics|aerospace|\brf\b|gnc|propulsion|launch|ground (station|segment|control)|phased array|orbit/i.test(j.title)) continue;
        out.push({ title: j.title, location: j.normalized_location || j.location || "", salary: salaryFromAmazon(j) });
      }
      if (!data.jobs || data.jobs.length < 100) break;
    }
    return out;
  }
  return null;
}

const sources = (await loadSources()).filter((s) => s.ats && s.slug && s.ats !== "manual" && s.ats !== "none");
const report = [];
for (const source of sources) {
  if (source.ats === "workday") {
    report.push({ company: source.company, ats: source.ats, wa: null, withSalary: 0, skipped: "Workday list payloads have no pay; detail fetches skipped to avoid 429s" });
    continue;
  }
  try {
    const jobs = (await waJobs(source) || []).filter((j) => waPattern.test(j.location));
    const paid = jobs.filter((j) => j.salary.salaryMin != null);
    report.push({
      company: source.company,
      ats: source.ats,
      wa: jobs.length,
      withSalary: paid.length,
      samples: paid.slice(0, 2).map((j) => ({ title: j.title, location: j.location, salaryText: j.salary.salaryText, salaryMin: j.salary.salaryMin, salaryMax: j.salary.salaryMax, salaryPeriod: j.salary.salaryPeriod })),
    });
    console.log(`${source.company} (${source.ats}): ${paid.length}/${jobs.length}`);
  } catch (error) {
    report.push({ company: source.company, ats: source.ats, error: String(error.message || error) });
    console.warn(`${source.company} (${source.ats}): ${error.message || error}`);
  }
}

const measured = report.filter((r) => r.wa != null);
const wa = measured.reduce((n, r) => n + r.wa, 0);
const paid = measured.reduce((n, r) => n + r.withSalary, 0);
const byAts = {};
for (const row of measured) {
  byAts[row.ats] ||= { wa: 0, withSalary: 0 };
  byAts[row.ats].wa += row.wa;
  byAts[row.ats].withSalary += row.withSalary;
}
console.log("\nCoverage by ATS");
for (const [ats, row] of Object.entries(byAts)) console.log(`  ${ats}: ${row.withSalary}/${row.wa}`);
console.log(`Total measured WA roles: ${paid}/${wa}`);
console.log(JSON.stringify({ wa, paid, byAts, report }, null, 2));
