import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseSalaryText,
  salaryFromAshby,
  salaryFromAmazon,
  salaryFromGreenhouse,
  salaryFromLever,
  salaryFromManual,
  salaryFromWorkday,
  salaryFields,
} from "./salary.mjs";

describe("structured ATS pay", () => {
  it("reads Lever salaryRange", () => {
    const parsed = salaryFromLever({
      salaryRange: { min: 175000, max: 225000, currency: "USD", interval: "per-year-salary" },
      categories: { location: "Redmond, WA" },
    });
    assert.equal(parsed.salaryMin, 175000);
    assert.equal(parsed.salaryMax, 225000);
    assert.equal(parsed.salaryPeriod, "year");
    assert.equal(parsed.salaryCurrency, "USD");
  });

  it("reads Ashby salary components and ignores equity", () => {
    const parsed = salaryFromAshby({
      location: "Tukwila, Washington",
      shouldDisplayCompensationOnJobPostings: true,
      compensation: {
        compensationTierSummary: "$100K – $180K • 0.01% – 0.05%",
        scrapeableCompensationSalarySummary: "$100K - $180K",
        compensationTiers: [{
          title: null,
          components: [
            { compensationType: "EquityPercentage", interval: "NONE", minValue: 0.01, maxValue: 0.05 },
            { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 100000, maxValue: 180000, summary: "$100K – $180K" },
          ],
        }],
      },
    });
    assert.equal(parsed.salaryMin, 100000);
    assert.equal(parsed.salaryMax, 180000);
    assert.equal(parsed.salaryPeriod, "year");
  });

  it("reads Ashby hourly pay", () => {
    const parsed = salaryFromAshby({
      location: "Los Angeles",
      shouldDisplayCompensationOnJobPostings: true,
      compensation: {
        compensationTiers: [{
          components: [
            { compensationType: "Salary", interval: "1 HOUR", currencyCode: "USD", minValue: 28, maxValue: 45 },
          ],
        }],
      },
    });
    assert.equal(parsed.salaryMin, 28);
    assert.equal(parsed.salaryMax, 45);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("falls back to Ashby description when compensation is hidden", () => {
    const parsed = salaryFromAshby({
      location: "Kent, Washington",
      shouldDisplayCompensationOnJobPostings: false,
      compensation: null,
      descriptionPlain: "Cowboy Space has raised $365 million from investors. The salary range for this position is $110,000 – $150,000 annually.",
    });
    assert.equal(parsed.salaryMin, 110000);
    assert.equal(parsed.salaryMax, 150000);
  });

  it("reads Greenhouse pay_input_ranges when present", () => {
    const parsed = salaryFromGreenhouse({
      location: { name: "Kent, Washington" },
      pay_input_ranges: [{ min_cents: 11589300, max_cents: 19315500, currency_type: "USD", title: "WA range" }],
    });
    assert.equal(parsed.salaryMin, 115893);
    assert.equal(parsed.salaryMax, 193155);
  });
});

describe("text ranges", () => {
  it("parses annual dollar ranges", () => {
    const parsed = parseSalaryText("The anticipated salary range for candidates in Tukwila, Washington is $110,000-$140,000 per year.", "Tukwila, WA");
    assert.equal(parsed.salaryMin, 110000);
    assert.equal(parsed.salaryMax, 140000);
    assert.equal(parsed.salaryPeriod, "year");
  });

  it("parses k-suffix ranges", () => {
    const parsed = parseSalaryText("Base salary: $200k-$250k DOE", "Redmond, Washington");
    assert.equal(parsed.salaryMin, 200000);
    assert.equal(parsed.salaryMax, 250000);
    assert.equal(parsed.salaryPeriod, "year");
  });

  it("parses hourly ranges", () => {
    const parsed = parseSalaryText("The anticipated hourly range for candidates in Washington state is $36-40 per hour.", "Tukwila, WA");
    assert.equal(parsed.salaryMin, 36);
    assert.equal(parsed.salaryMax, 40);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("parses decimal hourly ranges", () => {
    const parsed = parseSalaryText("Level 1 Range: $26.25 - $38.52/hour", "Kent, Washington");
    assert.equal(parsed.salaryMin, 26.25);
    assert.equal(parsed.salaryMax, 38.52);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("parses Greenhouse HTML entities", () => {
    const parsed = salaryFromGreenhouse({
      location: { name: "Greater Seattle Area" },
      content: "&lt;p&gt;Salary Range $110,000 &amp;mdash; $140,000 USD&lt;/p&gt;",
    });
    assert.equal(parsed.salaryMin, 110000);
    assert.equal(parsed.salaryMax, 140000);
  });

  it("combines multi-level posted ranges", () => {
    const parsed = parseSalaryText("Pay Range: Level 1: $95,000.00 - $115,000.00 Level 2: $115,000.00 - $140,000.00", "Redmond, WA");
    assert.equal(parsed.salaryMin, 95000);
    assert.equal(parsed.salaryMax, 140000);
    assert.equal(parsed.salaryPeriod, "year");
  });
});

describe("Washington multi-zone preference", () => {
  it("prefers the Seattle range over Denver", () => {
    const parsed = parseSalaryText("Base Salary: Seattle: $158,000 - $200,000 Denver: $150,000 - $195,000", "Greater Seattle Area, Greater Denver Area");
    assert.equal(parsed.salaryMin, 158000);
    assert.equal(parsed.salaryMax, 200000);
  });

  it("prefers the WA Amazon line over California", () => {
    const parsed = salaryFromAmazon({
      normalized_location: "Redmond, Washington, USA",
      description: "The base salary range for this position is listed below. USA, CA, NORTHRIDGE - 126,300.00 - 164,800.00 USD annually USA, WA, Redmond - 117,300.00 - 160,000.00 USD annually",
    });
    assert.equal(parsed.salaryMin, 117300);
    assert.equal(parsed.salaryMax, 160000);
    assert.equal(parsed.salaryPeriod, "year");
  });
});

describe("false-positive rejection", () => {
  it("ignores funding amounts", () => {
    const parsed = parseSalaryText("Starfish has raised over $150M in venture capital funding and built a team of engineers.", "Tukwila, Washington");
    assert.equal(parsed.salaryMin, null);
  });

  it("ignores billion-dollar engagement ranges", () => {
    const parsed = parseSalaryText("paid NRE programs converting toward $2B+ at deployment and $4–5B more in qualified engagement.", "United States");
    assert.equal(parsed.salaryMin, null);
  });

  it("ignores 401k, insurance, relocation, and stipends", () => {
    const text = "Benefits include 401(k) matching, $100k life insurance, relocation support, a $3k relocation stipend, and $100/month for out-of-pocket expenses.";
    const parsed = parseSalaryText(text, "Seattle, WA");
    assert.equal(parsed.salaryMin, null);
  });

  it("does not treat a single dollar figure as a range", () => {
    const parsed = parseSalaryText("The founding team has been successful in raising $100s of millions in venture funding.", "Seattle, WA");
    assert.equal(parsed.salaryMin, null);
  });

  it("still finds salary next to a funding mention", () => {
    const parsed = parseSalaryText("The founding team has been successful in raising $100s of millions in venture funding. COMPENSATION $113,000 — $190,000 USD", "Seattle, Washington");
    assert.equal(parsed.salaryMin, 113000);
    assert.equal(parsed.salaryMax, 190000);
  });

  it("does not treat the English word or as Oregon", () => {
    const parsed = parseSalaryText("Protected status, or any other legally protected status. Salary Range $110,000 — $140,000 USD", "Greater Seattle Area");
    assert.equal(parsed.salaryMin, 110000);
    assert.equal(parsed.salaryMax, 140000);
  });

  it("does not swallow the next word as a k suffix", () => {
    const parsed = parseSalaryText("Pay range: $92,000-$115,000 Karman Space and Defense is an Equal Opportunity Employer.", "Seattle, Washington");
    assert.equal(parsed.salaryMin, 92000);
    assert.equal(parsed.salaryMax, 115000);
  });
});

describe("single posted rates", () => {
  it("reads a labeled hourly rate as min=max", () => {
    const parsed = parseSalaryText("Pay range: Level 1: $22.50/hour", "Redmond, WA");
    assert.equal(parsed.salaryMin, 22.5);
    assert.equal(parsed.salaryMax, 22.5);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("combines labeled level rates", () => {
    const parsed = parseSalaryText("Pay Range: Level 1: $29.00/hour Level 2: $31.50/hour Level 3: $34.50/hour", "Redmond, WA");
    assert.equal(parsed.salaryMin, 29);
    assert.equal(parsed.salaryMax, 34.5);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("reads a role-labeled hourly rate", () => {
    const parsed = parseSalaryText("Pay range: Recruiting Coordinator: $29.00/hour", "Redmond, WA");
    assert.equal(parsed.salaryMin, 29);
    assert.equal(parsed.salaryMax, 29);
    assert.equal(parsed.salaryPeriod, "hour");
  });

  it("reads entry/mid/max hourly pay", () => {
    const parsed = parseSalaryText("The hourly pay for this position is Entry $46/hour - mid $52/hour - max $58/hour.", "Kent, Washington");
    assert.equal(parsed.salaryMin, 46);
    assert.equal(parsed.salaryMax, 58);
    assert.equal(parsed.salaryPeriod, "hour");
  });
});

describe("empty and Workday-safe behavior", () => {
  it("returns empty fields when no pay is disclosed", () => {
    const parsed = parseSalaryText("This role is based in Seattle and requires a security clearance.", "Seattle, WA");
    assert.deepEqual(salaryFields(parsed), {});
  });

  it("does not invent Workday pay from requisition ids", () => {
    const parsed = salaryFromWorkday({
      title: "Software Engineer - DevSecOps (Senior or Lead)",
      locationsText: "USA - Tukwila, WA",
      bulletFields: ["JR2026521072"],
    });
    assert.equal(parsed.salaryMin, null);
  });

  it("reads optional manual sheet salary columns", () => {
    const parsed = salaryFromManual({ salarymin: "90000", salarymax: "120000", location: "Seattle, WA" });
    assert.equal(parsed.salaryMin, 90000);
    assert.equal(parsed.salaryMax, 120000);
  });
});
