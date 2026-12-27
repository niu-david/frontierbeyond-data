// Posted pay-range extraction for Washington job listings.
// Prefers structured ATS compensation, then parses disclosed ranges from text.
// Never invents numbers: missing or ambiguous pay stays empty.

const WA_HINT = /\b(?:washington(?:\s+state)?|seattle|redmond|kent|tukwila|bellevue|kirkland|everett|renton|tacoma|bothell|woodinville|mukilteo|spokane|richland)\b|,\s*WA\b|\bWA\b/i;
const OTHER_PLACE = /\b(?:california|colorado|virginia|texas|florida|alabama|arizona|massachusetts|new york|pennsylvania|ohio|illinois|oregon|denver|hawthorne|herndon|palo alto|los angeles|san carlos|cape canaveral|houston|littleton|irvine|long beach|vandenberg|mcgregor|bastrop|starbase)\b/i;
const OTHER_STATE = /,\s*(?:CA|CO|VA|TX|FL|NY|MA|AL|AZ|PA|OH|IL|OR|UT|SC|MS)\b|\b(?:CA|CO|VA|TX|FL|NY)\b/;
const OTHER_GEO = { test: (text) => OTHER_PLACE.test(text) || OTHER_STATE.test(text), source: `${OTHER_PLACE.source}|${OTHER_STATE.source}`, flags: "g" };

const SALARY_HINT = /\b(?:salary|pay(?:\s+range|\s+scale)?|compensation|wage|hourly|base\s+pay|base\s+salary|pay\s+range|pay\s+scale)\b/i;
const HOUR_HINT = /\b(?:\/\s*h(?:ou)?r|per\s+hour|hourly|an\s+hour)\b/i;
const MONTH_HINT = /\b(?:\/\s*mo(?:nth)?|per\s+month|monthly|a\s+month)\b/i;
const YEAR_HINT = /\b(?:\/\s*y(?:ea)?r|per\s+year|annually|annual|a\s+year|USD\s+annually)\b/i;
const FALSE_CONTEXT = /\b(?:rais(?:e|ed|ing)|funding|funded|valuation|revenue|series\s+[a-e]|401\s*\(?k\)?|403\s*b|life\s+insurance|relocation|stipend|sign[- ]on|equity|budget|contract(?:s|ed)?|out[- ]of[- ]pocket|childcare|reimbursement)\b/i;
const FALSE_UNIT = /\b(?:million|billion|per\s+day|\/\s*day|a\s+day)\b/i;

const RANGE_RE = /\$?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([kKmMbB](?![A-Za-z]))?\s*(?:[-–—−]|to)\s*\$?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([kKmMbB](?![A-Za-z]))?/g;
const SINGLE_PAY_RE = /(?:pay(?:\s+range)?|salary(?:\s+range)?|hourly(?:\s+pay|\s+rate)?|compensation|base\s+rate(?:\s+of)?)\b[^$\n]{0,48}\$\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*\/\s*h(?:ou)?r|\s*per\s+hour)?/gi;
const LEVEL_PAY_RE = /(?:level\s*\d+|entry|mid|max)\s*:?\s*\$\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*\/\s*h(?:ou)?r|\s*per\s+hour)?/gi;
const HOURLY_PAY_RE = /\$\s*(\d+(?:\.\d+)?)\s*(?:\/\s*h(?:ou)?r|per\s+hour)/gi;
const BASE_RATE_RE = /base\s+rate(?:\s+of)?\s*\$\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/gi;
const AMAZON_LINE_RE = /USA,\s*([A-Z]{2}),\s*([^-\n]+?)\s*-\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s*-\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s*USD\s+(annually|hourly|monthly)/gi;

export function emptySalary() {
  return { salaryMin: null, salaryMax: null, salaryCurrency: null, salaryPeriod: null, salaryText: null };
}

export function salaryFields(parsed) {
  if (!parsed || parsed.salaryMin == null || parsed.salaryMax == null) return {};
  return {
    salaryMin: parsed.salaryMin,
    salaryMax: parsed.salaryMax,
    salaryCurrency: parsed.salaryCurrency || "USD",
    salaryPeriod: parsed.salaryPeriod || null,
    salaryText: parsed.salaryText || formatSalaryText(parsed),
  };
}

export function decodeHtml(value) {
  let text = String(value || "");
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(/&nbsp;/gi, " ")
      .replace(/&mdash;/gi, "—")
      .replace(/&ndash;/gi, "–")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&amp;/gi, "&");
    if (next === text) break;
    text = next;
  }
  return text;
}

export function htmlToText(value) {
  return decodeHtml(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function parseAmount(raw, suffix) {
  if (raw == null) return null;
  const n = Number(String(raw).replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const unit = (suffix || "").toLowerCase();
  if (unit === "m" || unit === "b") return null;
  if (unit === "k") return n * 1000;
  return n;
}

function inferPeriod(min, max, context) {
  if (HOUR_HINT.test(context)) return "hour";
  if (MONTH_HINT.test(context)) return "month";
  if (YEAR_HINT.test(context)) return "year";
  if (max <= 250 && min >= 7) return "hour";
  if (max >= 1000) return "year";
  if (max <= 20000 && min >= 500) return "month";
  return null;
}

function plausible(min, max, period) {
  if (!(min > 0) || !(max > 0) || max < min) return false;
  if (max / min > 8) return false;
  if (period === "hour") return min >= 7 && max <= 500;
  if (period === "month") return min >= 500 && max <= 50000;
  if (period === "year") return min >= 15000 && max <= 1500000;
  return false;
}

function formatMoney(n, period) {
  if (period === "hour" || period === "month") {
    return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

export function formatSalaryText({ salaryMin, salaryMax, salaryPeriod }) {
  const span = salaryMin === salaryMax
    ? formatMoney(salaryMin, salaryPeriod)
    : `${formatMoney(salaryMin, salaryPeriod)}–${formatMoney(salaryMax, salaryPeriod)}`;
  if (salaryPeriod === "hour") return `${span} per hour`;
  if (salaryPeriod === "month") return `${span} per month`;
  if (salaryPeriod === "year") return `${span} per year`;
  return span;
}

function windowAround(text, start, end, radius = 90) {
  return text.slice(Math.max(0, start - radius), Math.min(text.length, end + radius));
}

function geoScore(context, jobLocation) {
  const wa = WA_HINT.test(context) || WA_HINT.test(jobLocation || "");
  const other = OTHER_GEO.test(context) && !WA_HINT.test(context);
  if (WA_HINT.test(context)) return 3;
  if (other) return 0;
  if (wa) return 2;
  return 1;
}

function lastHintIndex(text, pattern) {
  const flags = pattern.flags?.includes("g") ? pattern.flags : `${pattern.flags || ""}g`;
  const re = new RegExp(pattern.source, flags);
  let last = -1;
  for (const match of text.matchAll(re)) last = match.index ?? last;
  return last;
}

function localGeoScore(text, start, end, jobLocation) {
  const before = text.slice(Math.max(0, start - 48), start);
  const waAt = lastHintIndex(before, WA_HINT);
  const otherAt = Math.max(lastHintIndex(before, OTHER_PLACE), lastHintIndex(before, OTHER_STATE));
  if (waAt > otherAt) return 3;
  if (otherAt > waAt) return 0;
  const after = text.slice(end, Math.min(text.length, end + 20));
  if (WA_HINT.test(after) && !OTHER_GEO.test(after)) return 3;
  if (OTHER_GEO.test(after) && !WA_HINT.test(after)) return 0;
  return geoScore(windowAround(text, start, end, 70), jobLocation);
}

function collectAmazonRanges(text, jobLocation) {
  const found = [];
  for (const match of text.matchAll(AMAZON_LINE_RE)) {
    const state = match[1];
    const min = parseAmount(match[3]);
    const max = parseAmount(match[4]);
    const period = /hour/i.test(match[5]) ? "hour" : /month/i.test(match[5]) ? "month" : "year";
    if (!plausible(min, max, period)) continue;
    found.push({
      min, max, period, currency: "USD",
      geo: state === "WA" ? 3 : 0,
      salary: 3,
      raw: match[0].replace(/\s+/g, " ").trim(),
    });
  }
  return found;
}

function collectTextRanges(text, jobLocation) {
  const found = [];
  RANGE_RE.lastIndex = 0;
  for (const match of text.matchAll(RANGE_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const end = start + raw.length;
    const context = windowAround(text, start, end);
    const min = parseAmount(match[1], match[2]);
    const max = parseAmount(match[3], match[4]);
    if (min == null || max == null) continue;
    if (FALSE_UNIT.test(raw) || /[mb]\b/i.test(match[2] || "") || /[mb]\b/i.test(match[4] || "")) continue;
    if (FALSE_CONTEXT.test(context) && !SALARY_HINT.test(context)) continue;
    if (FALSE_UNIT.test(context) && !SALARY_HINT.test(context) && !HOUR_HINT.test(context)) continue;
    // Bare "4-5" without $ or k is not a posted pay range.
    if (!/\$/.test(raw) && !/[kK]/.test(raw) && !HOUR_HINT.test(context) && !SALARY_HINT.test(context) && min < 1000) continue;
    const period = inferPeriod(min, max, context);
    if (!plausible(min, max, period)) continue;
    const salary = SALARY_HINT.test(context) || HOUR_HINT.test(context) || YEAR_HINT.test(context) ? 2 : 1;
    found.push({
      min, max, period, currency: "USD",
      geo: localGeoScore(text, start, end, jobLocation),
      salary,
      raw: raw.replace(/\s+/g, " ").trim(),
    });
  }
  return found;
}

function collectSingleRates(text, jobLocation) {
  if (!SALARY_HINT.test(text) && !HOUR_HINT.test(text)) return [];
  const values = [];
  const push = (re) => {
    for (const match of text.matchAll(re)) values.push({ raw: match[0], amount: parseAmount(match[1]), index: match.index ?? 0 });
  };
  push(BASE_RATE_RE);
  if (!values.length) push(LEVEL_PAY_RE);
  if (!values.length) push(HOURLY_PAY_RE);
  if (!values.length) push(SINGLE_PAY_RE);
  const usable = values.filter((v) => v.amount != null);
  if (!usable.length) return [];
  const min = Math.min(...usable.map((v) => v.amount));
  const max = Math.max(...usable.map((v) => v.amount));
  const context = windowAround(text, usable[0].index, usable[0].index + usable[0].raw.length);
  const chosenPeriod = inferPeriod(min, max, `${usable.map((v) => v.raw).join(" ")} ${context}`);
  if (!chosenPeriod) return [];
  if (min !== max && !plausible(min, max, chosenPeriod) && !(chosenPeriod === "hour" && min >= 7 && max <= 500 && max / min <= 8)) return [];
  if (min === max && !plausible(min, min, chosenPeriod)) return [];
  return [{
    min, max, period: chosenPeriod, currency: "USD",
    geo: geoScore(context, jobLocation),
    salary: 2,
    raw: usable.map((v) => v.raw).join("; "),
  }];
}

function pickRanges(candidates, jobLocation) {
  if (!candidates.length) return null;
  const waJob = WA_HINT.test(jobLocation || "");
  let pool = candidates.filter((c) => c.salary >= 1);
  const waTagged = pool.filter((c) => c.geo >= 3);
  if (waTagged.length) pool = waTagged;
  else if (waJob) {
    const local = pool.filter((c) => c.geo >= 2);
    if (local.length) pool = local;
    else pool = pool.filter((c) => c.geo >= 1);
  }
  pool = pool.filter((c) => c.salary >= 2 || pool.every((x) => x.salary < 2) || c.geo >= 3);
  if (!pool.length && waJob) pool = candidates.filter((c) => c.salary >= 2);
  if (!pool.length) return null;

  const periods = [...new Set(pool.map((c) => c.period))];
  const period = periods.includes("year") && periods.length > 1
    ? (pool.filter((c) => c.period === "year").length >= pool.length / 2 ? "year" : pool[0].period)
    : pool[0].period;
  const same = pool.filter((c) => c.period === period);
  const min = Math.min(...same.map((c) => c.min));
  const max = Math.max(...same.map((c) => c.max));
  if (!plausible(min, max, period) && same.length === 1) return null;
  // Combined multi-level spans can be wider than a single band.
  if (min <= 0 || max < min) return null;
  if (period === "hour" && (min < 7 || max > 500)) return null;
  if (period === "year" && (min < 15000 || max > 1500000)) return null;
  if (period === "month" && (min < 500 || max > 50000)) return null;
  const parsed = {
    salaryMin: min,
    salaryMax: max,
    salaryCurrency: same[0].currency || "USD",
    salaryPeriod: period,
    salaryText: formatSalaryText({ salaryMin: min, salaryMax: max, salaryPeriod: period }),
  };
  return parsed;
}

export function parseSalaryText(text, jobLocation = "") {
  const clean = htmlToText(text);
  if (!clean) return emptySalary();
  const amazon = collectAmazonRanges(clean, jobLocation);
  const ranges = amazon.length ? amazon : collectTextRanges(clean, jobLocation);
  const picked = pickRanges(ranges.length ? ranges : collectSingleRates(clean, jobLocation), jobLocation);
  return picked || emptySalary();
}

function periodFromAts(value) {
  const text = String(value || "").toLowerCase();
  if (/hour/.test(text)) return "hour";
  if (/month/.test(text)) return "month";
  if (/week/.test(text)) return "week";
  if (/year|annual|salary/.test(text)) return "year";
  return null;
}

function structuredSalary({ min, max, currency, period, text }) {
  const salaryMin = Number(min);
  const salaryMax = Number(max);
  if (!Number.isFinite(salaryMin) || !Number.isFinite(salaryMax)) return emptySalary();
  const salaryPeriod = period || inferPeriod(salaryMin, salaryMax, text || "");
  if (!plausible(salaryMin, salaryMax, salaryPeriod) && !(salaryPeriod === "week" && salaryMin >= 100 && salaryMax <= 20000)) {
    return emptySalary();
  }
  const parsed = {
    salaryMin,
    salaryMax,
    salaryCurrency: currency || "USD",
    salaryPeriod,
    salaryText: text || formatSalaryText({ salaryMin, salaryMax, salaryPeriod }),
  };
  return parsed;
}

export function salaryFromLever(job) {
  const range = job?.salaryRange;
  if (range && range.min != null && range.max != null) {
    const parsed = structuredSalary({
      min: range.min,
      max: range.max,
      currency: range.currency || "USD",
      period: periodFromAts(range.interval) || "year",
    });
    if (parsed.salaryMin != null) return parsed;
  }
  const text = [job?.salaryDescriptionPlain, job?.salaryDescription, job?.descriptionPlain, job?.additionalPlain].filter(Boolean).join("\n");
  return parseSalaryText(text, job?.categories?.location || "");
}

function ashbyPeriod(interval) {
  const text = String(interval || "").toUpperCase();
  if (text.includes("HOUR")) return "hour";
  if (text.includes("MONTH")) return "month";
  if (text.includes("WEEK")) return "week";
  if (text.includes("YEAR")) return "year";
  return null;
}

function ashbyTierLocation(tier) {
  return [tier?.title, tier?.additionalInformation, tier?.tierSummary].filter(Boolean).join(" ");
}

export function salaryFromAshby(job) {
  const location = [job?.location, ...(job?.secondaryLocations || []).map((l) => l.location)].filter(Boolean).join(" / ");
  const compensation = job?.compensation;
  const display = job?.shouldDisplayCompensationOnJobPostings;
  if (compensation && display !== false) {
    const tiers = compensation.compensationTiers || [];
    const salaryComponents = [];
    for (const tier of tiers) {
      for (const component of tier.components || []) {
        if (component.compensationType !== "Salary") continue;
        if (component.minValue == null || component.maxValue == null) continue;
        salaryComponents.push({
          min: component.minValue,
          max: component.maxValue,
          currency: component.currencyCode || "USD",
          period: ashbyPeriod(component.interval) || "year",
          geo: geoScore(ashbyTierLocation(tier), location),
          text: component.summary || compensation.scrapeableCompensationSalarySummary || compensation.compensationTierSummary,
        });
      }
    }
    if (!salaryComponents.length) {
      for (const component of compensation.summaryComponents || []) {
        if (component.compensationType !== "Salary") continue;
        if (component.minValue == null || component.maxValue == null) continue;
        salaryComponents.push({
          min: component.minValue,
          max: component.maxValue,
          currency: component.currencyCode || "USD",
          period: ashbyPeriod(component.interval) || "year",
          geo: 1,
          text: compensation.scrapeableCompensationSalarySummary || compensation.compensationTierSummary,
        });
      }
    }
    if (salaryComponents.length) {
      const wa = salaryComponents.filter((c) => c.geo >= 3);
      const chosen = (wa.length ? wa : salaryComponents)[0];
      const parsed = structuredSalary(chosen);
      if (parsed.salaryMin != null) return parsed;
    }
    const summary = compensation.scrapeableCompensationSalarySummary || compensation.compensationTierSummary;
    if (summary) {
      const parsed = parseSalaryText(summary, location);
      if (parsed.salaryMin != null) return parsed;
    }
  }
  return parseSalaryText(job?.descriptionPlain || job?.descriptionHtml || "", location);
}

export function salaryFromGreenhouse(job) {
  const location = job?.location?.name || "";
  const ranges = job?.pay_input_ranges;
  if (Array.isArray(ranges) && ranges.length) {
    const wa = ranges.filter((r) => WA_HINT.test(`${r.title || ""} ${r.location || ""}`));
    const chosen = (wa.length ? wa : ranges)[0];
    const min = chosen.min_cents != null ? chosen.min_cents / 100 : chosen.min;
    const max = chosen.max_cents != null ? chosen.max_cents / 100 : chosen.max;
    const parsed = structuredSalary({
      min, max,
      currency: chosen.currency_type || chosen.currency || "USD",
      period: periodFromAts(chosen.interval || chosen.unit) || "year",
      text: chosen.title || null,
    });
    if (parsed.salaryMin != null) return parsed;
  }
  return parseSalaryText(job?.content || "", location);
}

export function salaryFromAmazon(job) {
  const location = job?.normalized_location || job?.location || "";
  const text = [job?.description, job?.basic_qualifications, job?.preferred_qualifications].filter(Boolean).join("\n");
  return parseSalaryText(text, location);
}

export function salaryFromWorkday(job) {
  // List payloads only: title, locations, bulletFields. No per-job detail requests.
  const text = [job?.title, job?.locationsText, ...(job?.bulletFields || [])].filter(Boolean).join(" ");
  return parseSalaryText(text, job?.locationsText || "");
}

export function salaryFromWorkable(job) {
  const location = [job?.city, job?.state, job?.country].filter(Boolean).join(", ");
  if (job?.salary && typeof job.salary === "object") {
    const parsed = structuredSalary({
      min: job.salary.min ?? job.salary.from,
      max: job.salary.max ?? job.salary.to,
      currency: job.salary.currency || "USD",
      period: periodFromAts(job.salary.period || job.salary.rate) || "year",
    });
    if (parsed.salaryMin != null) return parsed;
  }
  return parseSalaryText(job?.description || job?.full_description || "", location);
}

export function salaryFromSmartRecruiters(job) {
  const location = [job?.location?.city, job?.location?.region, job?.location?.country].filter(Boolean).join(", ");
  const comp = job?.compensation || job?.salary;
  if (comp && (comp.min != null || comp.max != null)) {
    const parsed = structuredSalary({
      min: comp.min ?? comp.max,
      max: comp.max ?? comp.min,
      currency: comp.currency || "USD",
      period: periodFromAts(comp.period || comp.interval) || "year",
    });
    if (parsed.salaryMin != null) return parsed;
  }
  return parseSalaryText(job?.jobAd?.sections?.jobDescription?.text || job?.jobAd?.sections?.qualifications?.text || "", location);
}

export function salaryFromManual(row) {
  const min = row.salarymin || row.salary_min || row.paymin || row.minpay;
  const max = row.salarymax || row.salary_max || row.paymax || row.maxpay;
  const text = row.salary || row.salarytext || row.salaryrange || row.payrange || row.pay || "";
  if (min && max) {
    const parsed = structuredSalary({
      min: String(min).replace(/[$,]/g, ""),
      max: String(max).replace(/[$,]/g, ""),
      currency: row.salarycurrency || row.currency || "USD",
      period: periodFromAts(row.salaryperiod || row.payperiod) || inferPeriod(Number(String(min).replace(/[$,]/g, "")), Number(String(max).replace(/[$,]/g, "")), text),
      text: text || null,
    });
    if (parsed.salaryMin != null) return parsed;
  }
  if (text) return parseSalaryText(text, row.location || row.city || "");
  return emptySalary();
}
