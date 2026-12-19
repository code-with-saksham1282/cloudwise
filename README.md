# CloudWise — Cloud Service-Model, Elasticity & FinOps Advisor

CloudWise helps students, architects, and FinOps teams evaluate **IaaS vs. PaaS vs. SaaS vs. On-Premise** cloud architectures from either structured workload parameters or a plain-English description. All pricing rates, utilisation targets, billing durations, scaling delays, and validation bounds are driven from a single source of truth ([config.js](config.js)).

- **Live Deployment:** [https://cloudwise-theta.vercel.app](https://cloudwise-theta.vercel.app)
- **Health Endpoint:** [`GET /health`](https://cloudwise-theta.vercel.app/health)

## Core Features

- **AI-Assisted Workload Parsing** — Converts plain-English descriptions into validated 24-hour CloudWise workloads using the Gemini REST API (when `GEMINI_API_KEY` is configured, 8s timeout via `AbortController`). Automatically falls back to a deterministic rule-based parser (extracting users, RPS, GB/TB storage & egress, OS-control hints, on-campus/compliance flags, shared academic hints, and realistic 24-hour curves for exam spikes, 9–5 office/campus, e-commerce evening peaks, nightly batch jobs, or steady 24/7 loads).
- **24-Hour Elasticity & SLA Simulation** — Simulates hourly instance scaling for IaaS VM tiers (`Small`, `Medium`, `Large`) and `PaaS` with a 70% target utilisation ceiling, 1-hour scale-up delay, and immediate scale-down. Logs SLA breach hours (`>70% Target SLA Breach` and `>100% Hard Overload`), fixed-peak vs. elastic instance-hours, over-provisioning waste %, and monthly ₹ savings.
- **30-Day Monthly Cost Comparison** — Separates `compute`, `storage`, `transfer`, and `total` (in Indian Rupees, `₹`) across On-Demand IaaS (auto-picking cheapest VM when `vmSize: "auto"`), Reserved IaaS (40% off × 720 hrs × peak instances), PaaS, SaaS (storage & transfer bundled), and On-Premise (`₹2,40,000 / 36 + ₹3,000/month` per server).
- **Rule-Based Recommendation Engine** — Recommends one service model (`IaaS`, `PaaS`, or `SaaS`) and one deployment model (`Public`, `Private`, `Hybrid`, or `Community`) with explicit human-readable reasons derived from inputs and costs.
- **Mixed IaaS Plan Optimizer (Bonus 1)** — Searches every Reserved base count from `0` to `peakInstances` to find the lowest-cost Reserved + On-Demand burst split, reporting exact savings vs. pure On-Demand and pure Reserved.
- **60-Month On-Premise Break-Even TCO (Bonus 2)** — Tracks cumulative On-Premise (`upfrontCapEx + month × monthlyUpkeep`) against the cheapest Cloud plan across months 1–60, highlighting the exact break-even month (or flagging if it exceeds 60 months / never breaks even).
- **MongoDB Atlas Persistence & Comparison** — Saves scenarios (`cw-<6-hex>`) with cached serverless connections, lists the latest 25 scenarios, supports shareable URLs (`/?scenario=<id>` and `/scenario/<id>`), deletes scenarios, and renders side-by-side comparisons with exact `b − a` rupee deltas.
- **Interactive Dashboard & Export** — Dark/slate FinOps UI using vanilla HTML/CSS/JS + Chart.js CDN (no build step), 24-hour traffic curve editor with presets, JSON report export, and print-friendly PDF styling (`@media print`).

## Architecture & Folder Structure

```text
cloudwise/
├── api/
│   └── index.js          # Express app (local server + Vercel serverless export)
├── lib/
│   ├── aiParser.js       # Gemini REST parser + deterministic rule-based fallback
│   ├── calculator.js     # Elasticity, cost, recommendation, mixed plan, break-even
│   ├── db.js             # MongoDB Atlas helper with global serverless connection caching
│   └── validator.js      # Strict input validator driven by config.js bounds
├── public/
│   ├── index.html        # Single-page dashboard markup (Chart.js via CDN)
│   ├── styles.css        # Responsive dark FinOps styling + @media print rules
│   └── app.js            # Interactive state, API calls, Chart.js charts, export/compare
├── config.js             # Single source of truth for all rates, capacities & thresholds
├── vercel.json           # Vercel rewrites (/health, /api/*, /scenario/*)
├── .env.example          # Safe environment variable template
├── package.json          # express, dotenv, mongodb + npm start script
├── test-calc.js          # Unit & HTTP tests for validator, calculator & /api/estimate
├── test-ai.js            # Unit & HTTP tests for AI parser & Gemini fallback paths
└── test-smoke.js         # Live/local end-to-end smoke test script
```

## API Reference

| Method | Path | Description | Status Codes |
| --- | --- | --- | --- |
| `GET` | `/health` | Returns `{ roll_no, problem, commit }` | `200` |
| `GET` | `/api/config` | Returns the active `config.js` parameters | `200` |
| `POST` | `/api/estimate` | Validates workload and returns full estimate | `200`, `400` |
| `POST` | `/api/parse-workload` | Parses plain-English description + returns estimate | `200`, `400`, `500` |
| `POST` | `/api/scenarios` | Validates, estimates, and persists a scenario | `201`, `400`, `503`, `500` |
| `GET` | `/api/scenarios` | Lists latest 25 saved scenarios (summary fields) | `200`, `503`, `500` |
| `GET` | `/api/scenarios/compare?a=<id1>&b=<id2>` | Compares two scenarios with exact `b − a` deltas | `200`, `400`, `404`, `503`, `500` |
| `GET` | `/api/scenarios/:id` | Fetches one saved scenario by `scenarioId` | `200`, `404`, `503`, `500` |
| `DELETE` | `/api/scenarios/:id` | Deletes one saved scenario by `scenarioId` | `200`, `404`, `503`, `500` |

### Sample Requests & Responses

**`GET /health`**
```json
{
  "roll_no": "22CS001",
  "problem": 2,
  "commit": "a1b2c3d"
}
```

**`POST /api/estimate`**
```json
{
  "users": 2000,
  "traffic": [12,10,10,10,10,12,16,25,45,130,160,180,160,160,180,160,130,45,20,14,12,12,12,12],
  "storageGb": 250,
  "dataOutGb": 120,
  "needsOsControl": false,
  "mustStayOnCampus": true,
  "isSharedAcademic": false,
  "vmSize": "auto"
}
```
Response (`200`):
```json
{
  "selectedVmSize": "small",
  "peakRps": 180,
  "simulations": { "iaas": { "small": {}, "medium": {}, "large": {} }, "paas": {} },
  "costComparison": {
    "iaasOnDemand": { "vmSize": "small", "vmName": "Small", "compute": 0, "storage": 500, "transfer": 600, "total": 0 },
    "iaasReserved": {},
    "paas": {},
    "saas": {},
    "onPremise": {}
  },
  "recommendation": {
    "serviceModel": "IaaS",
    "deploymentModel": "Private",
    "reasons": ["..."]
  },
  "mixedPlan": { "bestPlan": {}, "savingsVsPureOnDemand": 0, "savingsVsPureReserved": 0 },
  "breakEven": { "horizonMonths": 60, "breaksEven": false, "breakEvenMonth": null, "series": [] }
}
```

**`POST /api/parse-workload`**
```json
{
  "description": "College exam portal for 2000 students, heavy traffic from 9 AM to 5 PM peaking at 180 RPS, 250 GB storage, 120 GB monthly egress, must stay on campus"
}
```
Response (`200`):
```json
{
  "workload": {
    "name": "College Exam Portal",
    "users": 2000,
    "traffic": [10.8, 10.8, "...24 values..."],
    "storageGb": 250,
    "dataOutGb": 120,
    "needsOsControl": false,
    "mustStayOnCampus": true,
    "isSharedAcademic": false,
    "vmSize": "auto"
  },
  "assumptions": ["..."],
  "parser": "fallback",
  "estimate": { "...": "same shape as POST /api/estimate" }
}
```

**`POST /api/scenarios`** (accepts flat workload fields or `{ name, notes, input }`)
```json
{
  "name": "Campus Exam Portal",
  "notes": "Mid-sem estimate",
  "input": {
    "users": 2000,
    "traffic": [12,10,10,10,10,12,16,25,45,130,160,180,160,160,180,160,130,45,20,14,12,12,12,12],
    "storageGb": 250,
    "dataOutGb": 120,
    "needsOsControl": false,
    "mustStayOnCampus": true
  }
}
```
Response (`201`):
```json
{
  "scenarioId": "cw-a1b2c3",
  "shareUrl": "/scenario/cw-a1b2c3",
  "scenario": { "scenarioId": "cw-a1b2c3", "name": "Campus Exam Portal", "input": {}, "result": {}, "createdAt": "..." }
}
```

**`GET /api/scenarios/compare?a=cw-a1b2c3&b=cw-d4e5f6`**
```json
{
  "a": { "scenarioId": "cw-a1b2c3" },
  "b": { "scenarioId": "cw-d4e5f6" },
  "delta": {
    "basis": "b - a",
    "iaasOnDemand": 1350,
    "iaasReserved": 4734,
    "paas": 0,
    "saas": 148500,
    "onPremise": 0,
    "mixedPlan": 1350,
    "overProvisioningWastePct": 12.5
  }
}
```

## Local Setup & Testing

```bash
# 1. Install dependencies (Node.js 18+ recommended; uses native fetch)
npm install

# 2. Configure environment variables
cp .env.example .env
# Edit .env to set MONGODB_URI (required for scenario persistence)
# and optionally GEMINI_API_KEY, GEMINI_MODEL, ROLL_NO, PORT

# 3. Start locally
npm start
# Open http://localhost:3000
```

Run the test suites:

```bash
# Validator, calculator, elasticity, mixed plan, break-even, and /api/estimate tests
node test-calc.js

# AI parser, fallback extractor, and /api/parse-workload tests
node test-ai.js

# End-to-end smoke test against local server or live deployment
node test-smoke.js
node test-smoke.js https://cloudwise-theta.vercel.app
```

> **Note on Vercel Deployment:** Set `MONGODB_URI`, `MONGODB_DB`, `ROLL_NO`, and (optionally) `GEMINI_API_KEY` / `GEMINI_MODEL` in your Vercel Project Settings → Environment Variables. `VERCEL_GIT_COMMIT_SHA` is supplied automatically by Vercel for `GET /health`.
