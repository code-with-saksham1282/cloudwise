/**
 * End-to-end smoke test for a running CloudWise server (local or deployed).
 * Usage:
 *   node test-smoke.js
 *   node test-smoke.js https://cloudwise-theta.vercel.app
 */

const assert = require('assert');

const rawBase = process.argv[2] || 'http://localhost:3000';
const baseUrl = rawBase.replace(/\/+$/, '');

const sampleWorkload = {
  users: 200,
  traffic: [
    12, 10, 10, 10, 10, 12,
    18, 30, 50, 110, 135, 150,
    145, 140, 150, 135, 115, 50,
    25, 18, 14, 12, 12, 12,
  ],
  storageGb: 150,
  dataOutGb: 80,
  needsOsControl: false,
  mustStayOnCampus: false,
  isSharedAcademic: false,
  vmSize: 'auto',
};

const sampleDescription =
  'College exam portal for 2000 students, heavy traffic from 9 AM to 5 PM peaking at 180 RPS, 250 GB storage, 120 GB monthly egress, must stay on campus';

async function check(label, fn) {
  try {
    await fn();
    console.log(`PASS: ${label}`);
  } catch (err) {
    console.error(`FAIL: ${label} — ${err.message}`);
    throw err;
  }
}

async function run() {
  console.log(`Running CloudWise smoke test against ${baseUrl}`);
  let failed = false;

  const checks = [
    [
      'GET / (HTML dashboard)',
      async () => {
        const res = await fetch(`${baseUrl}/`);
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        assert.ok(ct.includes('text/html'), `Unexpected content-type: ${ct}`);
        const html = await res.text();
        assert.ok(html.includes('CloudWise'), 'HTML missing CloudWise title/content');
      },
    ],
    [
      'GET /styles.css',
      async () => {
        const res = await fetch(`${baseUrl}/styles.css`);
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        assert.ok(ct.includes('text/css'), `Unexpected content-type: ${ct}`);
        const css = await res.text();
        assert.ok(css.length > 100, 'CSS payload unexpectedly empty');
      },
    ],
    [
      'GET /app.js',
      async () => {
        const res = await fetch(`${baseUrl}/app.js`);
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        assert.ok(ct.includes('javascript'), `Unexpected content-type: ${ct}`);
        const js = await res.text();
        assert.ok(js.includes('/api/estimate'), 'app.js missing /api/estimate call');
      },
    ],
    [
      'GET /health',
      async () => {
        const res = await fetch(`${baseUrl}/health`);
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const data = await res.json();
        assert.strictEqual(typeof data.roll_no, 'string');
        assert.strictEqual(data.problem, 2);
        assert.strictEqual(typeof data.commit, 'string');
      },
    ],
    [
      'POST /api/estimate',
      async () => {
        const res = await fetch(`${baseUrl}/api/estimate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sampleWorkload),
        });
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const data = await res.json();
        assert.ok(data.costComparison && data.recommendation && data.mixedPlan && data.breakEven);
        assert.ok(['IaaS', 'PaaS', 'SaaS'].includes(data.recommendation.serviceModel));
        assert.ok(
          ['Public', 'Private', 'Hybrid', 'Community'].includes(
            data.recommendation.deploymentModel
          )
        );
        assert.strictEqual(data.breakEven.series.length, 60);
      },
    ],
    [
      'POST /api/parse-workload',
      async () => {
        const res = await fetch(`${baseUrl}/api/parse-workload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: sampleDescription }),
        });
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const data = await res.json();
        assert.ok(data.workload && Array.isArray(data.workload.traffic));
        assert.strictEqual(data.workload.traffic.length, 24);
        assert.ok(Array.isArray(data.assumptions));
        assert.ok(['gemini', 'fallback'].includes(data.parser));
        assert.ok(data.estimate && data.estimate.costComparison);
      },
    ],
    [
      'GET /api/scenarios',
      async () => {
        const res = await fetch(`${baseUrl}/api/scenarios`);
        assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
        const data = await res.json();
        assert.ok(Array.isArray(data.scenarios), 'Expected scenarios array');
      },
    ],
  ];

  for (const [label, fn] of checks) {
    try {
      await check(label, fn);
    } catch {
      failed = true;
    }
  }

  if (failed) {
    console.error('SMOKE TEST FAILED');
    process.exit(1);
  }
  console.log('ALL SMOKE CHECKS PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
