# FrontierBeyond jobs data

Open roles at space and hard tech companies in **Washington State**, scanned every morning
from public company job boards. Powers [frontierbeyond.com/jobs](https://frontierbeyond.com/jobs/).

- `data/jobs.json`: today's open Washington roles, grouped by company
- `data/history.json`: one point per day (totals by company and role type) for hiring trends
- `data/roles-ledger.json`: first-seen and last-seen dates for every role
- `data/status.json`: last run, data size, and any boards that failed
- `data/job-sources.json`: fallback company list (the live list is a Google Sheet tab)

The scan (`scripts/fetch-jobs.mjs`) runs in `.github/workflows/daily-jobs.yml`.
Repository variables `JOBS_COMPANIES_CSV` and `JOBS_MANUAL_CSV` point to the published sheet tabs.

Job listings belong to the companies that posted them; always apply on the company's own page.
