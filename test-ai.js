/**
 * Verification script for lib/aiParser.js and POST /api/parse-workload.
 * Run with: node test-ai.js
 */

const assert = require('assert');
const http = require('http');
const app = require('./api/index');
const { validateWorkloadInput } = require('./lib/validator');
const { parseWorkloadDescription } = require('./lib/aiParser');

function postJson(port, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/parse-workload',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function avg(arr) {
  return arr.reduce((sum, v) => sum + v, 0) / arr.length;
}

async function runHttpTests() {
  const origKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  const server = app.listen(0);
  const { port } = server.address();

  try {
    // (a) Missing / non-string / whitespace / short / overly long descriptions -> 400
    const badDescriptions = [
      ['missing body field', {}],
      ['non-string description', { description: 12345 }],
      ['whitespace only', { description: '               ' }],
      ['too short', { description: 'too short' }],
      ['over 2000 chars', { description: 'a'.repeat(2001) }],
    ];

    for (const [label, body] of badDescriptions) {
      const res = await postJson(port, body);
      assert.strictEqual(res.status, 400, `Expected 400 for: ${label}`);
      assert.strictEqual(typeof res.body.error, 'string', `Missing error string for: ${label}`);
    }
    console.log(`PASS: invalid descriptions (${badDescriptions.length} cases -> 400)`);

    // (b) Campus/exam workload with GEMINI_API_KEY unset -> fallback mode
    const examDesc =
      'College exam portal for 2000 students, heavy traffic from 9 AM to 5 PM peaking at 180 RPS, 250 GB storage, 120 GB monthly egress, must stay on campus';
    const examRes = await postJson(port, { description: examDesc });
    assert.strictEqual(examRes.status, 200);
    assert.strictEqual(examRes.body.parser, 'fallback');
    assert.ok(Array.isArray(examRes.body.assumptions));

    const { workload: examW, estimate: examEst } = examRes.body;
    assert.strictEqual(examW.mustStayOnCampus, true);
    assert.strictEqual(examW.users, 2000);
    assert.strictEqual(examW.storageGb, 250);
    assert.strictEqual(examW.dataOutGb, 120);
    assert.strictEqual(examW.traffic.length, 24);
    assert.strictEqual(Math.max(...examW.traffic), 180);

    const daytimeAvg = avg(examW.traffic.slice(9, 17));
    const nightAvg = avg(examW.traffic.slice(0, 6));
    assert.ok(daytimeAvg > nightAvg * 5, `Expected strong daytime spike (${daytimeAvg} vs ${nightAvg})`);

    const { name: _examName, ...examCheck } = examW;
    assert.strictEqual(validateWorkloadInput(examCheck).valid, true);
    assert.strictEqual(examEst.recommendation.deploymentModel, 'Private');
    console.log('PASS: campus/exam workload -> fallback, mustStayOnCampus=true, daytime spike, valid estimate');

    // (c) SaaS / e-commerce workload -> valid costs and recommendation
    const ecomDesc =
      'Online e-commerce store for 5000 shoppers, evening peak traffic reaching 220 RPS, 1 TB storage, 500 GB monthly egress, no OS control needed';
    const ecomRes = await postJson(port, { description: ecomDesc });
    assert.strictEqual(ecomRes.status, 200);
    assert.strictEqual(ecomRes.body.parser, 'fallback');

    const { workload: ecomW, estimate: ecomEst } = ecomRes.body;
    assert.strictEqual(ecomW.users, 5000);
    assert.strictEqual(ecomW.storageGb, 1024);
    assert.strictEqual(ecomW.dataOutGb, 500);
    assert.strictEqual(ecomW.needsOsControl, false);
    assert.strictEqual(ecomW.mustStayOnCampus, false);
    assert.strictEqual(Math.max(...ecomW.traffic), 220);

    const eveningAvg = avg(ecomW.traffic.slice(18, 22));
    const ecomNightAvg = avg(ecomW.traffic.slice(0, 6));
    assert.ok(eveningAvg > ecomNightAvg * 3, `Expected evening peak (${eveningAvg} vs ${ecomNightAvg})`);

    assert.ok(ecomEst.costComparison.iaasOnDemand.total > 0);
    assert.ok(ecomEst.costComparison.iaasReserved.total > 0);
    assert.ok(ecomEst.costComparison.paas.total > 0);
    assert.ok(ecomEst.costComparison.saas.total > 0);
    assert.ok(ecomEst.costComparison.onPremise.total > 0);
    assert.ok(['IaaS', 'PaaS', 'SaaS'].includes(ecomEst.recommendation.serviceModel));
    assert.strictEqual(ecomEst.recommendation.deploymentModel, 'Public');

    const { name: _ecomName, ...ecomCheck } = ecomW;
    assert.strictEqual(validateWorkloadInput(ecomCheck).valid, true);
    console.log('PASS: e-commerce workload -> valid evening peak, costs, and recommendation');

    // (d) Direct fallback checks (missing key, Docker/root/HIPAA/batch hints)
    const batch = await parseWorkloadDescription(
      'Nightly ETL batch job using Docker containers with root access, HIPAA compliance, 50 employees, 80 GB disk'
    );
    assert.strictEqual(batch.parser, 'fallback');
    assert.strictEqual(batch.workload.needsOsControl, true);
    assert.strictEqual(batch.workload.mustStayOnCampus, true);
    assert.ok(avg(batch.workload.traffic.slice(0, 5)) > avg(batch.workload.traffic.slice(10, 16)) * 5);
    assert.ok(batch.assumptions.length > 0);
    console.log('PASS: fallback parser detects OS control, HIPAA residency, and night batch curve');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey;
    else delete process.env.GEMINI_API_KEY;
  }
}

async function runGeminiFallbackTests() {
  const origKey = process.env.GEMINI_API_KEY;
  const origFetch = global.fetch;

  try {
    process.env.GEMINI_API_KEY = 'fake-test-key';

    // 1. Valid Gemini JSON output -> parser: "gemini"
    global.fetch = async (url, opts) => {
      assert.ok(String(url).includes('generateContent'));
      assert.strictEqual(opts.headers['x-goog-api-key'], 'fake-test-key');
      const fakeOutput = {
        name: 'Gemini Parsed Portal',
        users: 1200,
        traffic: new Array(24).fill(50),
        storageGb: 300,
        dataOutGb: 150,
        needsOsControl: false,
        mustStayOnCampus: false,
        isSharedAcademic: true,
        vmSize: 'medium',
        assumptions: ['Parsed via Gemini test mock'],
      };
      return {
        ok: true,
        async json() {
          return {
            candidates: [{ content: { parts: [{ text: JSON.stringify(fakeOutput) }] } }],
          };
        },
      };
    };

    const okGemini = await parseWorkloadDescription('Shared academic research portal for 1200 students');
    assert.strictEqual(okGemini.parser, 'gemini');
    assert.strictEqual(okGemini.workload.name, 'Gemini Parsed Portal');
    assert.strictEqual(okGemini.workload.isSharedAcademic, true);
    assert.strictEqual(okGemini.workload.vmSize, 'medium');

    // 2. HTTP error from Gemini -> graceful fallback
    global.fetch = async () => ({ ok: false, status: 500, async json() { return {}; } });
    const errFallback = await parseWorkloadDescription('College portal for 400 students, 100 GB storage');
    assert.strictEqual(errFallback.parser, 'fallback');
    assert.strictEqual(errFallback.workload.users, 400);

    // 3. Invalid JSON / failed validation from Gemini -> graceful fallback
    global.fetch = async () => ({
      ok: true,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: '{"users": -5, "traffic": [1,2]}' }] } }],
        };
      },
    });
    const invalidFallback = await parseWorkloadDescription('Steady API for 300 users at 40 RPS');
    assert.strictEqual(invalidFallback.parser, 'fallback');
    assert.strictEqual(invalidFallback.workload.users, 300);

    // 4. Timeout AbortError -> graceful fallback
    global.fetch = async () => {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    };
    const timeoutFallback = await parseWorkloadDescription('Steady telemetry service for 100 devices');
    assert.strictEqual(timeoutFallback.parser, 'fallback');
    assert.ok(timeoutFallback.assumptions.some((a) => a.includes('timed out')));

    console.log('PASS: Gemini primary mode + error/invalid/timeout graceful fallback');
  } finally {
    global.fetch = origFetch;
    if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey;
    else delete process.env.GEMINI_API_KEY;
  }
}

(async () => {
  await runHttpTests();
  await runGeminiFallbackTests();
  console.log('ALL AI PARSER TESTS PASSED');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
