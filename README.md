# FrontierBeyond jobs data

Open roles at space and hard tech companies in **Washington State**, scanned every morning
from public company job boards. Powers [frontierbeyond.com/jobs](https://frontierbeyond.com/jobs/).

- `data/jobs.json`: today's open Washington roles, grouped by company. When a posting discloses pay, each role may also include `salaryMin`, `salaryMax`, `salaryCurrency`, `salaryPeriod` (`year`, `hour`, or `month`), and `salaryText`. Missing ranges stay omitted; the scan never estimates pay.
- `data/history.json`: one point per day (totals by company and role type) for hiring trends
- `data/roles-ledger.json`: first-seen and last-seen dates for every role
- `data/status.json`: last run, data size, and any boards that failed
- `data/companies.json`: the company directory for frontierbeyond.com/companies (from the "Directory Feed" tab), with open-role counts and logos joined from jobs.json
- `data/resources.json`: PNW space resources for frontierbeyond.com/resources (from the "Resources Feed" tab)
- `data/job-sources.json`: fallback company list (the live list is a Google Sheet tab)

The scan (`scripts/fetch-jobs.mjs`, then `scripts/fetch-directory.mjs`) runs in `.github/workflows/daily-jobs.yml`.
Salary parsing lives in `scripts/salary.mjs`. `node --test scripts/salary.test.mjs` checks structured ATS pay, text ranges, Washington multi-zone postings, and false-positive rejection.
Workday boards are not asked for per-job detail pages, so posted pay is recorded only if it already appears in the list response.
`JOBS_COMPANIES_CSV` (the published "Jobs Feed" tab) and `JOBS_MANUAL_CSV` (the "Jobs Manual Roles" tab) are set in the workflow.

Guards: if the sheet can't be read, or companies or roles fall by more than half, the scan keeps yesterday's
`jobs.json`, `roles-ledger.json` and `history.json` (companies.json and resources.json are guarded the same way, each on its own), records why in `status.json`, opens a `data-guard` issue and
fails the run. To accept a real drop, run the workflow by hand with `force` = true. Every run writes `status.json`
with a `generatedAt` timestamp, so every run commits and a missing day in the history means a failed run.

Job listings belong to the companies that posted them; always apply on the company's own page.
