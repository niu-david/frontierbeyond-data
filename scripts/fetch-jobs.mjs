// Daily scan of open roles at Washington State space and hard tech companies.
//
//   node scripts/fetch-jobs.mjs [--out DIR]             refresh jobs.json, roles-ledger.json, history.json
//   node scripts/fetch-jobs.mjs --discover [--out DIR]  look for job boards for companies with no board set
//                                                     and write job-discovery.json for a human to review
//
// Company list: data/job-sources.json, plus the published "Jobs Companies" sheet tab when
// JOBS_COMPANIES_CSV is set (sheet rows win). Roles that can't be scanned come from the
// published "Jobs Manual Roles" tab (JOBS_MANUAL_CSV).
//
// Runs on GitHub Actions (free). The output is a public data file the /jobs/ page reads
// live, so a refresh never needs a Netlify deploy.
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  salaryFields,
  salaryFromAmazon,
  salaryFromAshby,
  salaryFromGreenhouse,
  salaryFromLever,
  salaryFromManual,
  salaryFromSmartRecruiters,
  salaryFromWorkable,
  salaryFromWorkday,
} from "./salary.mjs";

const root = path.resolve(import.meta.dirname, "..");
const outIndex = process.argv.indexOf("--out");
const outDir = outIndex > -1 ? path.resolve(process.argv[outIndex + 1]) : path.join(root, "data");
await mkdir(outDir, { recursive: true });
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const UA = { "User-Agent": "FrontierBeyond jobs page (frontierbeyond.com/jobs)" };

// ---- Helpers ------------------------------------------------------------------------

async function getJson(url, init = {}, timeoutMs = 20000) {
  try {
    const response = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) { if (process.env.DEBUG_BOARDS) console.warn(`  ${response.status} ${url}`); return null; }
    return await response.json();
  } catch { return null; }
}

const withSalary = (job, parsed) => ({ ...job, ...salaryFields(parsed) });

async function getText(url) {
  try {
    const response = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(20000) });
    return response.ok ? await response.text() : null;
  } catch { return null; }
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

const WA_PLACES = [
  "Seattle", "Redmond", "Kent", "Bellevue", "Bothell", "Tukwila", "Kirkland", "Everett", "Renton",
  "Tacoma", "Woodinville", "Issaquah", "Mukilteo", "Puyallup", "SeaTac", "Sedro-Woolley", "Gig Harbor",
  "Spokane", "Richland", "Lynnwood", "Auburn", "Federal Way", "Spanaway", "Brewster", "Olympia", "Vancouver, WA",
  "Arlington, WA", "Fife", "Frederickson", "Moses Lake", "Bremerton", "Marysville", "Burlington, WA", "Kenmore",
];
const waPattern = new RegExp(`\\b(${WA_PLACES.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b|,\\s*WA\\b|\\bWA\\s*(,|$|-|\\d)|Washington(?!,? ?D\\.?C)(?! DC)`, "i");
const remotePattern = /\bremote\b/i;

// Job-function buckets for the filters. First match wins.
const FUNCTIONS = [
  ["Software & Data", /software|firmware|embedded|devops|\bdata\b|machine learning|\bml\b|\bai\b(?!&)|cloud|platform engineer|web|full[- ]?stack|backend|frontend|cyber|security engineer|\bit\b|information technology|network engineer/i],
  ["GNC & Flight", /\bgnc\b|guidance|navigation|flight (dynamics|software|operations)|astrodynamic|mission (operations|design|engineer)|autonomy|controls? engineer|spacecraft operations/i],
  ["Engineering", /engineer|scientist|propulsion|structures|thermal|avionics|\brf\b|antenna|electrical|mechanical|systems|test|design|analyst|physicist|chemist|metallurg|material/i],
  ["Manufacturing & Ops", /technician|machinist|manufactur|assembl|production|quality|inspector|weld|supply chain|procurement|buyer|logistics|facilities|operations|maintenance|planner|warehouse|shipping|composite|fabricat|operator|mechanic|electrician|safety/i],
  ["Business", /sales|business development|marketing|finance|account|legal|counsel|recruit|people|talent|\bhr\b|human resources|program manager|project manager|product manager|executive|director|chief|office|communications|contracts|admin|assistant|coordinator|strategy|government relations|policy/i],
];
export const jobFunction = (title) => FUNCTIONS.find(([, pattern]) => pattern.test(title))?.[0] || "Other";

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// ---- Workday rate limits --------------------------------------------------------------
// Workday answers 429 when it's asked too fast, sometimes on the first request, and it can
// hit several companies in one run. So: wait as long as Retry-After says, otherwise back off
// 15s, 30s, 60s, 120s (plus jitter), and leave gaps between companies and between pages.

const WORKDAY = {
  retries: 4,
  backoffMs: 15_000,          // first wait after a 429 with no Retry-After; doubles each time
  maxWaitMs: 10 * 60_000,     // most time one company may spend waiting on retries
  companyGapMs: 30_000,       // between Workday companies, plus up to 50%
  pageGapMs: 2_000,           // between pages, plus up to 50%
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => Math.round(ms * (1 + Math.random() * 0.5)); // never shorter than ms

// Retry-After is either seconds or an HTTP date. Returns ms, or null if missing or unreadable.
function retryAfterMs(value) {
  const text = (value || "").trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = /[a-z]/i.test(text) ? Date.parse(text) : NaN;
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

// One page of a Workday board, with retries. `budget.ms` is shared by all of a company's pages.
async function workdayPage(url, init, budget) {
  for (let attempt = 0; ; attempt += 1) {
    let wait = 4000 * (attempt + 1); // network errors and other bad responses: short retries
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (response.ok) return await response.json();
      const header = response.headers.get("retry-after");
      if (process.env.DEBUG_BOARDS) console.warn(`  ${response.status} ${url}${response.status === 429 ? ` (Retry-After: ${header ?? "none"})` : ""}`);
      if (response.status === 429) {
        const backoff = jitter(WORKDAY.backoffMs * 2 ** attempt);
        const asked = retryAfterMs(header);
        // Never sooner than asked. A second of our own on top covers rounding and "0".
        wait = asked === null ? backoff : asked + jitter(1000);
      }
    } catch {}
    if (attempt >= WORKDAY.retries) return null;
    // Asked to wait longer than we can: stop, rather than knock again too early.
    if (wait > budget.ms) { console.warn(`  Workday: giving up, next retry needs ${Math.round(wait / 1000)}s`); return null; }
    budget.ms -= wait;
    if (process.env.DEBUG_BOARDS) console.warn(`  retry ${attempt + 1}/${WORKDAY.retries} in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
}
let workdayUsed = false;

// ---- Job boards ---------------------------------------------------------------------
// Each returns [{ title, location, url, posted, remote }] or null if the board can't be read.

const boards = {
  async greenhouse(slug) {
    // content=true is still one request per board and includes the posted description.
    // pay_input_ranges live on per-job URLs; those extra calls are skipped.
    const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`, {}, 60000);
    return data?.jobs ? data.jobs.map((j) => withSalary({ title: j.title, location: j.location?.name || "", url: j.absolute_url, posted: (j.first_published || j.updated_at || "").slice(0, 10) || null }, salaryFromGreenhouse(j))) : null;
  },
  async lever(slug) {
    const data = await getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`);
    return Array.isArray(data) ? data.map((j) => withSalary({ title: j.text, location: [j.categories?.location, ...(j.categories?.allLocations || [])].filter(Boolean).join(" / "), url: j.hostedUrl, posted: j.createdAt ? new Date(j.createdAt).toISOString().slice(0, 10) : null, remote: j.workplaceType === "remote" }, salaryFromLever(j))) : null;
  },
  async ashby(slug) {
    const data = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`);
    return data?.jobs ? data.jobs.filter((j) => j.isListed !== false).map((j) => withSalary({ title: j.title, location: [j.location, ...(j.secondaryLocations || []).map((l) => l.location)].filter(Boolean).join(" / "), url: j.jobUrl, posted: j.publishedAt?.slice(0, 10) || null, remote: Boolean(j.isRemote) }, salaryFromAshby(j))) : null;
  },
  async smartrecruiters(slug) {
    const out = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const data = await getJson(`https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=100&offset=${offset}`);
      if (!data?.content) return null; // never a partial list, see workday
      for (const j of data.content) out.push(withSalary({ title: j.name, location: [j.location?.city, j.location?.region, j.location?.country].filter(Boolean).join(", "), url: `https://jobs.smartrecruiters.com/${slug}/${j.id}`, posted: j.releasedDate?.slice(0, 10) || null, remote: Boolean(j.location?.remote) }, salaryFromSmartRecruiters(j)));
      if (data.content.length < 100) break;
    }
    return out;
  },
  async workable(slug) {
    const data = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${slug}`);
    return data?.jobs ? data.jobs.map((j) => withSalary({ title: j.title, location: [j.city, j.state, j.country].filter(Boolean).join(", "), url: j.url || j.shortlink, posted: j.published_on || null, remote: Boolean(j.telecommuting) }, salaryFromWorkable(j))) : null;
  },
  // slug: "tenant/wdN/site", e.g. "blueorigin/wd5/BlueOrigin". Searches "Washington" to keep it small.
  async workday(slug) {
    const [tenant, wd, site] = slug.split("/");
    const base = `https://${tenant}.${wd}.myworkdayjobs.com`;
    const headers = { "Content-Type": "application/json", Accept: "application/json", "Accept-Language": "en-US", Origin: base, Referer: `${base}/${site}`, "User-Agent": "Mozilla/5.0 (compatible; FrontierBeyondJobs/1.0; +https://frontierbeyond.com/jobs/)" };
    const out = [];
    const budget = { ms: WORKDAY.maxWaitMs };
    if (workdayUsed) await sleep(jitter(WORKDAY.companyGapMs));
    workdayUsed = true;
    for (let offset = 0; offset < 2000; offset += 20) {
      const data = await workdayPage(`${base}/wday/cxs/${tenant}/${site}/jobs`, { method: "POST", headers, body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: "Washington" }) }, budget);
      if (!data?.jobPostings) return null; // a partial list would mark the missing roles closed
      // List payload only. Per-job Workday detail URLs are not fetched, to avoid extra 429s.
      for (const j of data.jobPostings) out.push(withSalary({ title: j.title, location: j.locationsText || "", url: `${base}/${site}${j.externalPath}`, posted: null }, salaryFromWorkday(j)));
      if (data.jobPostings.length < 20 || offset + 20 >= (data.total || 0)) break;
      await sleep(jitter(WORKDAY.pageGapMs));
    }
    return out;
  },
  // slug: a search on amazon.jobs, e.g. "Leo" (Amazon Leo, formerly Project Kuiper).
  async amazon(slug) {
    const out = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const data = await getJson(`https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(slug)}&loc_query=Washington%2C%20United%20States&country=USA&result_limit=100&offset=${offset}`);
      if (!data?.jobs) return null; // never a partial list, see workday
      // amazon.jobs search also matches roles that only mention the program; keep space-hardware roles.
      for (const j of data.jobs.filter((x) => /leo|kuiper|satellite|spacecraft|antenna|payload|avionics|aerospace|\brf\b|gnc|propulsion|launch|ground (station|segment|control)|phased array|orbit/i.test(x.title))) out.push(withSalary({ title: j.title, location: j.normalized_location || j.location || "", url: `https://www.amazon.jobs${j.job_path}`, posted: j.posted_date ? new Date(j.posted_date).toISOString().slice(0, 10) : null }, salaryFromAmazon(j)));
      if (data.jobs.length < 100) break;
    }
    return out;
  },
};

// ---- Company list -------------------------------------------------------------------

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
let sources = JSON.parse(await readFile(path.join(root, "data", "job-sources.json"), "utf8"));
// Problems that mean today's scan shouldn't replace yesterday's files (see "Guards" below).
const guard = [];
if (process.env.JOBS_COMPANIES_CSV) {
  const text = await getText(process.env.JOBS_COMPANIES_CSV);
  // An unpublished or broken tab can come back as an HTML page with no Company column.
  const rows = text ? parseCsv(text).filter((r) => r.company) : [];
  if (!rows.length) guard.push("companies sheet unavailable or empty (is the Jobs Feed tab still published?)");
  if (rows.length) {
    const byName = new Map(sources.map((s) => [s.company.toLowerCase(), s]));
    sources = rows.filter((r) => !/^skip/i.test(r.status || "")).map((r) => {
      const base = byName.get(r.company.toLowerCase()) || {};
      return { ...base, company: r.company, city: r.city || r.citywa || base.city || "", waHq: /yes|true|hq/i.test(r.wahq || "") || base.waHq || false, ats: (r.ats || base.ats || "").toLowerCase() || null, slug: r.slug || r.boardslug || base.slug || null, careersUrl: r.careersurl || base.careersUrl || null, website: r.website || base.website || null, featured: /^feature/i.test(r.status || ""), episode: r.episode || r.episodeurl || null, logo: r.logo || r.logourl || base.logo || null, logoBg: /^#[0-9a-f]{6}$/i.test(r.logobackground || r.logobg || "") ? (r.logobackground || r.logobg) : null };
    });
  } else console.warn("Companies sheet unavailable; using data/job-sources.json for logos only.");
}

// ---- Discovery ----------------------------------------------------------------------

function candidates(source) {
  const base = source.company.toLowerCase().replace(/\(.*?\)/g, "").replace(/&/g, "and").replace(/[^a-z0-9 ]/g, "").trim();
  const words = base.split(/\s+/);
  const joined = words.join("");
  const set = new Set([joined, words.join("-"), words[0], `${words[0]}space`, `${joined}inc`, `${joined}space`, `${joined}aerospace`]);
  for (const suffix of ["inc", "industries", "technologies", "technology", "systems", "corporation", "corp", "space", "aerospace", "engineering", "energy"]) {
    if (words.at(-1) === suffix && words.length > 1) { set.add(words.slice(0, -1).join("")); set.add(words.slice(0, -1).join("-")); }
  }
  return [...set].filter((s) => s.length > 2);
}

// Finds a job board linked from the company's own careers page or website.
const LINKED = [
  ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i],
  ["lever", /jobs\.lever\.co\/([a-z0-9_-]+)/i],
  ["ashby", /jobs\.ashbyhq\.com\/([a-z0-9_.%-]+)/i],
  ["smartrecruiters", /(?:jobs|careers)\.smartrecruiters\.com\/([a-z0-9_-]+)/i],
  ["workable", /apply\.workable\.com\/([a-z0-9_-]+)/i],
  ["workday", /([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/],
];

if (process.argv.includes("--discover")) {
  const found = [];
  const check = async (source, ats, slug, how) => {
    const jobs = await boards[ats](slug);
    if (!jobs) return false;
    found.push({ company: source.company, ats, slug, how, jobs: jobs.length, waJobs: jobs.filter((j) => waPattern.test(j.location)).length, sample: jobs.slice(0, 3).map((j) => `${j.title} (${j.location})`) });
    return true;
  };
  for (const source of sources.filter((s) => !s.ats)) {
    let hit = false;
    for (const page of [source.careersUrl, source.website, source.website && `${source.website.replace(/\/$/, "")}/careers`].filter(Boolean)) {
      const html = await getText(page);
      for (const [ats, pattern] of LINKED) {
        const m = html?.match(pattern);
        if (!m) continue;
        const slug = ats === "workday" ? `${m[1]}/${m[2]}/${m[3]}` : decodeURIComponent(m[1]);
        if (await check(source, ats, slug, `linked from ${page}`)) hit = true;
      }
      if (hit) break;
    }
    if (hit) continue;
    for (const slug of candidates(source)) {
      for (const ats of ["greenhouse", "lever", "ashby", "workable"]) {
        const jobs = await boards[ats](slug);
        if (jobs && jobs.length) found.push({ company: source.company, ats, slug, how: "name guess (check it's the right company)", jobs: jobs.length, waJobs: jobs.filter((j) => waPattern.test(j.location)).length, sample: jobs.slice(0, 3).map((j) => `${j.title} (${j.location})`) });
      }
    }
  }
  await writeFile(path.join(outDir, "job-discovery.json"), JSON.stringify(found, null, 1) + "\n");
  console.log(`Discovery: ${found.length} possible boards for ${new Set(found.map((f) => f.company)).size} companies.`);
  process.exit(0);
}

// ---- Refresh ------------------------------------------------------------------------

const readJson = async (file, fallback) => { try { return JSON.parse(await readFile(path.join(outDir, file), "utf8")); } catch { return fallback; } };
const previous = await readJson("jobs.json", null);
const ledger = await readJson("roles-ledger.json", {});

const companies = [];
for (const source of sources) {
  const boardUrl = { greenhouse: `https://job-boards.greenhouse.io/${source.slug}`, lever: `https://jobs.lever.co/${source.slug}`, ashby: `https://jobs.ashbyhq.com/${source.slug}`, smartrecruiters: `https://jobs.smartrecruiters.com/${source.slug}`, workable: `https://apply.workable.com/${source.slug}`, workday: source.slug && `https://${source.slug.split("/")[0]}.${source.slug.split("/")[1]}.myworkdayjobs.com/${source.slug.split("/")[2]}`, amazon: `https://www.amazon.jobs/en/search?base_query=${encodeURIComponent(source.slug || "")}&loc_query=Washington` }[source.ats];
  const entry = { featured: Boolean(source.featured) || undefined, episode: source.episode || undefined, company: source.company, slug: slugify(source.company), city: source.city || "", waHq: Boolean(source.waHq), careersUrl: source.careersUrl || (source.slug && boardUrl) || source.website || null, ats: source.ats || null, status: "not-tracked", roles: [] };
  if (source.ats && boards[source.ats] && source.slug) {
    const jobs = await boards[source.ats](source.slug);
    if (jobs === null) {
      console.warn(`Board error: ${source.company} (${source.ats} ${source.slug})`);
      entry.status = "error";
      const old = previous?.list?.find?.((c) => c.company === entry.company);
      if (old) Object.assign(entry, { roles: old.roles, status: "stale" });
    } else {
      entry.status = "ok";
      entry.roles = jobs
        .map((j) => ({ ...j, remote: Boolean(j.remote) || remotePattern.test(j.location) }))
        .filter((j) => waPattern.test(j.location) || (source.waHq && j.remote && !j.location))
        .filter((j) => !/general application|amazing candidate|talent (pool|community|network)|don.t see|future opportunit|interest form|resume drop/i.test(j.title))
        .map((j) => ({ id: j.url, title: String(j.title).trim(), location: j.location, url: j.url, function: jobFunction(j.title), remote: j.remote, posted: j.posted || null, ...salaryFields(j) }));
    }
  }
  companies.push(entry);
}

// Roles that can't be scanned automatically, kept by hand in the sheet.
if (process.env.JOBS_MANUAL_CSV) {
  const text = await getText(process.env.JOBS_MANUAL_CSV);
  if (text) {
    for (const r of parseCsv(text).filter((x) => x.company && x.title && !/^(closed|skip)/i.test(x.status || ""))) {
      let entry = companies.find((c) => c.company.toLowerCase() === r.company.toLowerCase());
      if (!entry) { entry = { company: r.company, slug: slugify(r.company), city: "", waHq: false, careersUrl: null, ats: null, status: "manual", roles: [] }; companies.push(entry); }
      if (entry.status === "not-tracked") entry.status = "manual";
      const url = r.url || r.link || entry.careersUrl || "";
      entry.roles.push({ id: url ? `${url}#${r.title}` : `${r.company}#${r.title}`, title: r.title, location: r.location || r.city || "Washington", url, function: r.function || jobFunction(r.title), remote: /remote/i.test(r.location || ""), posted: /^\d{4}-\d{2}-\d{2}$/.test(r.posted || "") ? r.posted : null, manual: true, ...salaryFields(salaryFromManual(r)) });
    }
  }
}

// First seen / last seen for every role ever listed (drives "New" tags and the benchmark).
const openIds = new Set();
for (const c of companies) {
  const seen = new Set();
  c.roles = c.roles.filter((r) => (seen.has(r.id) ? false : seen.add(r.id)));
  for (const r of c.roles) {
    openIds.add(r.id);
    const known = ledger[r.id];
    if (known) { known.lastSeen = today; delete known.closed; }
    else ledger[r.id] = { company: c.company, title: r.title, function: r.function, firstSeen: today, lastSeen: today };
    r.firstSeen = ledger[r.id].firstSeen;
  }
  c.roles.sort((a, b) => b.firstSeen.localeCompare(a.firstSeen) || a.title.localeCompare(b.title));
}
let closedToday = 0;
for (const [id, role] of Object.entries(ledger)) {
  if (!openIds.has(id) && !role.closed) { role.closed = today; closedToday += 1; }
}

// Logos: kept in logos/ with logos/meta.json recording where each came from and its brand
// color. Order: Logo URL from the sheet, then the site's own icons (apple-touch-icon, large
// icons, og:image), then Google's favicon service. Re-fetched when the sheet's URL changes,
// and refreshed every 60 days. The page shows a lettered tile when there's no logo.
const logoDir = path.join(outDir, "logos");
await mkdir(logoDir, { recursive: true });
let sharp = null;
try { sharp = (await import("sharp")).default; } catch { console.warn("sharp not installed; logo colors skipped."); }
const metaPath = path.join(logoDir, "meta.json");
let meta = {};
try { meta = JSON.parse(await readFile(metaPath, "utf8")); } catch {}
const haveFiles = new Map((await readdir(logoDir)).filter((f) => f !== "meta.json").map((f) => [f.replace(/\.[a-z]+$/, ""), f]));

async function siteIcons(website) {
  const html = await getText(website);
  if (!html) return [];
  const found = [];
  for (const m of html.matchAll(/<link[^>]+>/gi)) {
    const tag = m[0];
    if (!/rel=["'][^"']*(apple-touch-icon|icon)[^"']*["']/i.test(tag)) continue;
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1];
    const size = Number(tag.match(/sizes=["'](\d+)/i)?.[1] || (/apple-touch/i.test(tag) ? 180 : 32));
    if (href) found.push([size, new URL(href, website).href]);
  }
  // (og:image is skipped: it's usually a photo or banner, not the logo.)
  return found.filter(([s]) => s >= 64).sort((x, y) => y[0] - x[0]).map(([, u]) => u);
}

// Most common saturated color in the logo (ignores white, black and grays).
async function brandColor(bytes) {
  if (!sharp) return null;
  try {
    const { data, info } = await sharp(bytes, { density: 72 }).resize(48, 48, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
      if (a < 128) continue;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const sat = max ? (max - min) / max : 0;
      if (sat < 0.35 || max < 50 || (max > 240 && sat < 0.5)) continue;
      const key = `${r >> 4},${g >> 4},${b >> 4}`;
      const e = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
      e.n += 1; e.r += r; e.g += g; e.b += b;
      buckets.set(key, e);
    }
    const best = [...buckets.values()].sort((x, y) => y.n - x.n)[0];
    if (!best || best.n < (info.width * info.height) * 0.02) return null;
    const hex = (v) => Math.round(v / best.n).toString(16).padStart(2, "0");
    return `#${hex(best.r)}${hex(best.g)}${hex(best.b)}`;
  } catch { return null; }
}

for (const c of companies) {
  const source = sources.find((s) => s.company === c.company) || {};
  const m = meta[c.slug] || {};
  const stale = !m.fetched || daysBetween(m.fetched, today) > 60 || /og-image|hero|banner|share\.(jpg|png)/i.test(m.src || "");
  const sheetChanged = source.logo && source.logo !== m.src;
  // locked: a logo supplied by hand (logos/meta.json) is never replaced automatically.
  if (!m.locked && (sheetChanged || stale || !haveFiles.has(c.slug)) && (source.logo || source.website)) {
    let host = "";
    try { host = new URL(source.website).hostname; } catch {}
    const tries = [source.logo, ...(source.website ? await siteIcons(source.website) : []), host && `https://www.google.com/s2/favicons?domain=${host}&sz=128`].filter(Boolean);
    for (const url of tries) {
      try {
        const response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
        const type = response.headers.get("content-type") || "";
        let bytes = Buffer.from(await response.arrayBuffer());
        const fromGoogle = url.includes("google.com/s2/favicons");
        if (!response.ok || !/image\/(png|jpeg|svg|webp|x-icon|vnd.microsoft.icon)/.test(type) || bytes.length < 120 || (fromGoogle && bytes.length < 700)) continue; // tiny Google icon = generic globe
        let ext = type.includes("svg") ? "svg" : type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : type.includes("icon") ? "ico" : "png";
        // Trim empty margins around raster logos so they fill the square.
        if (sharp && ext !== "svg" && ext !== "ico") {
          try { bytes = await sharp(bytes).trim({ threshold: 12 }).png().toBuffer(); ext = "png"; } catch {}
        }
        const old = haveFiles.get(c.slug);
        if (old && old !== `${c.slug}.${ext}`) await rm(path.join(logoDir, old), { force: true });
        await writeFile(path.join(logoDir, `${c.slug}.${ext}`), bytes);
        haveFiles.set(c.slug, `${c.slug}.${ext}`);
        meta[c.slug] = { src: url, fetched: today, color: ext === "ico" ? null : await brandColor(bytes) };
        break;
      } catch {}
    }
  }
  if (haveFiles.has(c.slug)) c.logo = `logos/${haveFiles.get(c.slug)}`;
  if (meta[c.slug]?.color) c.color = meta[c.slug].color;
  if (source.logoBg || meta[c.slug]?.bg) c.logoBg = source.logoBg || meta[c.slug].bg;
}
await writeFile(metaPath, JSON.stringify(meta, null, 1) + "\n");

const total = companies.reduce((sum, c) => sum + c.roles.length, 0);
const hiring = companies.filter((c) => c.roles.length);
const firstRun = !previous;
const generatedAt = new Date().toISOString();

// ---- Guards -------------------------------------------------------------------------
// A bad run (sheet unpublished, a parsing bug, a mass board outage) must never wipe the
// public files. If the company list or the role count falls by more than half, or the sheet
// can't be read, the jobs files (jobs.json, roles-ledger.json, history.json) keep yesterday's
// version and status.json records why; the workflow then opens an issue and fails the run.
// These three move together: writing the ledger alone would mark every missing role closed.
// Other data files (companies.json, resources.json) get their own check when they're added.
// To accept a real drop, run the workflow by hand with force set to true.
const force = process.env.FORCE_WRITE === "1";
const previousCompanies = previous?.list?.length || 0;
const previousTotal = previous?.total || 0;
if (!companies.length) guard.push("no companies in today's scan");
else if (previousCompanies && companies.length < previousCompanies * 0.5) guard.push(`companies fell from ${previousCompanies} to ${companies.length}`);
if (previousTotal >= 20 && total < previousTotal * 0.5) guard.push(`roles fell from ${previousTotal} to ${total}`);
const keepOld = guard.length > 0 && !force;

if (!keepOld) {
  await writeFile(path.join(outDir, "jobs.json"), JSON.stringify({ updated: today, generatedAt, scope: "Washington State", total, companies: companies.length, hiringCompanies: hiring.length, list: companies }) + "\n");
  await writeFile(path.join(outDir, "roles-ledger.json"), JSON.stringify(ledger) + "\n");

  // One point per day: totals by company and by function, plus roles opened and closed.
  const history = (await readJson("history.json", [])).filter((p) => p.date !== today);
  const byFunction = {};
  for (const c of companies) for (const r of c.roles) byFunction[r.function] = (byFunction[r.function] || 0) + 1;
  history.push({
    date: today, total,
    opened: firstRun ? null : Object.values(ledger).filter((r) => r.firstSeen === today).length,
    closed: firstRun ? null : closedToday,
    byCompany: Object.fromEntries(hiring.map((c) => [c.company, c.roles.length])),
    byFunction,
  });
  history.sort((a, b) => a.date.localeCompare(b.date));
  await writeFile(path.join(outDir, "history.json"), JSON.stringify(history) + "\n");
}

// Size check: past ~3 MB the page gets slow on phones and it's time to move to a database.
// status.json is written on every run (generatedAt changes), so every run makes a commit and a
// missing day in the git history means the run itself failed.
let bytes = 0;
for (const f of ["jobs.json", "history.json"]) bytes += await stat(path.join(outDir, f)).then((s) => s.size, () => 0);
const status = {
  updated: keepOld ? previous?.updated || null : today,
  generatedAt,
  bytes, overLimit: bytes > 3_000_000,
  errors: companies.filter((c) => c.status === "error" || c.status === "stale").map((c) => c.company),
  guard: keepOld ? guard : [],
  forced: force && guard.length ? guard : undefined,
};
await writeFile(path.join(outDir, "status.json"), JSON.stringify(status, null, 1) + "\n");

if (keepOld) console.warn(`GUARD: kept yesterday's jobs files. ${guard.join("; ")}.`);
else console.log(`Jobs ${today}: ${total} Washington roles at ${hiring.length} companies. Board errors: ${status.errors.join(", ") || "none"}. Data size ${(bytes / 1e6).toFixed(2)} MB.${force && guard.length ? ` Forced past: ${guard.join("; ")}.` : ""}`);
