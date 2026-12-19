/**
 * Quick verification script for lib/validator.js, lib/calculator.js,
 * and the POST /api/estimate HTTP endpoint.
 * Run with: node test-calc.js
 */

const assert = require('assert');
const http = require('http');
const { validateWorkloadInput } = require('./lib/validator');
const { calculateEstimate } = require('./lib/calculator');
const app = require('./api/index');

function makeTraffic(fillValue, overrides = {}) {
  const arr = new Array(24).fill(fillValue);
  for (const [hour, rps] of Object.entries(overrides)) {
    arr[Number(hour)] = rps;
  }
  return arr;
}

function postJson(port, rawBody) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/estimate',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(rawBody),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      }
    );
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

function runValidatorTests() {
  const base = {
    users: 10,
    traffic: makeTraffic(70),
    storageGb: 100,
    dataOutGb: 50,
    needsOsControl: false,
    mustStayOnCampus: false,
  };

  // Defaults apply cleanly
  const ok = validateWorkloadInput(base);
  assert.strictEqual(ok.valid, true);
  assert.strictEqual(ok.data.isSharedAcademic, false);
  assert.strictEqual(ok.data.vmSize, 'auto');

  const invalidCases = [
    ['null body', null],
    ['array body', []],
    ['users = 0', { ...base, users: 0 }],
    ['users > 1M', { ...base, users: 1000001 }],
    ['users float', { ...base, users: 10.5 }],
    ['users string', { ...base, users: '10' }],
    ['traffic 23 items', { ...base, traffic: new Array(23).fill(10) }],
    ['traffic 25 items', { ...base, traffic: new Array(25).fill(10) }],
    ['traffic negative', { ...base, traffic: makeTraffic(10, { 5: -1 }) }],
    ['traffic NaN', { ...base, traffic: makeTraffic(10, { 2: NaN }) }],
    ['traffic Infinity', { ...base, traffic: makeTraffic(10, { 0: Infinity }) }],
    ['traffic string', { ...base, traffic: makeTraffic(10, { 1: '10' }) }],
    ['storageGb negative', { ...base, storageGb: -5 }],
    ['dataOutGb NaN', { ...base, dataOutGb: NaN }],
    ['needsOsControl string', { ...base, needsOsControl: 'false' }],
    ['mustStayOnCampus missing', { ...base, mustStayOnCampus: undefined }],
    ['isSharedAcademic non-bool', { ...base, isSharedAcademic: 1 }],
    ['vmSize invalid', { ...base, vmSize: 'xlarge' }],
  ];

  for (const [label, payload] of invalidCases) {
    const res = validateWorkloadInput(payload);
    assert.strictEqual(res.valid, false, `Expected failure for: ${label}`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0, `Missing errors for: ${label}`);
  }

  console.log(`PASS: validator (${invalidCases.length + 1} cases)`);
}

function runCalculatorTests() {
  // 1. Flat workload: 0 breaches, auto selects small, SaaS cheapest, Public, never breaks even
  const flatInput = validateWorkloadInput({
    users: 10,
    traffic: makeTraffic(70),
    storageGb: 100,
    dataOutGb: 50,
    needsOsControl: false,
    mustStayOnCampus: false,
  }).data;

  const flat = calculateEstimate(flatInput);
  assert.strictEqual(flat.selectedVmSize, 'small');
  assert.strictEqual(flat.simulations.iaas.small.slaBreaches.length, 0);
  assert.strictEqual(flat.simulations.iaas.small.overProvisioningWastePct, 0);
  assert.strictEqual(flat.simulations.iaas.small.monthlySavingsFromElastic, 0);
  assert.deepStrictEqual(
    {
      compute: flat.costComparison.iaasOnDemand.compute,
      storage: flat.costComparison.iaasOnDemand.storage,
      transfer: flat.costComparison.iaasOnDemand.transfer,
      total: flat.costComparison.iaasOnDemand.total,
    },
    { compute: 2880, storage: 200, transfer: 250, total: 3330 }
  );
  assert.strictEqual(flat.costComparison.iaasReserved.total, 2178);
  assert.strictEqual(flat.costComparison.paas.total, 4770);
  assert.deepStrictEqual(
    {
      compute: flat.costComparison.saas.compute,
      storage: flat.costComparison.saas.storage,
      transfer: flat.costComparison.saas.transfer,
      total: flat.costComparison.saas.total,
    },
    { compute: 1500, storage: 0, transfer: 0, total: 1500 }
  );
  assert.strictEqual(flat.costComparison.onPremise.serversNeeded, 1);
  assert.strictEqual(flat.costComparison.onPremise.total, 9666.67);
  assert.strictEqual(flat.recommendation.serviceModel, 'SaaS');
  assert.strictEqual(flat.recommendation.deploymentModel, 'Public');
  assert.strictEqual(flat.breakEven.breaksEven, false);
  assert.strictEqual(flat.breakEven.breakEvenMonth, null);
  assert.strictEqual(flat.breakEven.series.length, 60);

  // 2. Mixed plan + >100% Hard Overload + Hybrid recommendation
  const burstTraffic = makeTraffic(70);
  for (let h = 18; h < 24; h += 1) burstTraffic[h] = 280;
  const burstInput = validateWorkloadInput({
    users: 1000,
    traffic: burstTraffic,
    storageGb: 0,
    dataOutGb: 0,
    needsOsControl: true,
    mustStayOnCampus: false,
    vmSize: 'small',
  }).data;

  const burst = calculateEstimate(burstInput);
  const sim = burst.simulations.iaas.small;
  assert.strictEqual(sim.peakInstances, 4);
  assert.strictEqual(sim.slaBreaches.length, 1);
  assert.deepStrictEqual(sim.slaBreaches[0], {
    hour: 18,
    hourLabel: '18:00',
    rps: 280,
    needed: 4,
    serving: 1,
    actualLoadPct: 280,
    severity: '>100% Hard Overload',
  });
  assert.strictEqual(burst.costComparison.iaasOnDemand.total, 4680);
  assert.strictEqual(burst.costComparison.iaasReserved.total, 6912);
  assert.strictEqual(burst.mixedPlan.bestPlan.reservedCount, 1);
  assert.strictEqual(burst.mixedPlan.bestPlan.maxBurstInstances, 3);
  assert.strictEqual(burst.mixedPlan.bestPlan.total, 3528);
  assert.strictEqual(burst.mixedPlan.savingsVsPureOnDemand, 1152);
  assert.strictEqual(burst.mixedPlan.savingsVsPureReserved, 3384);
  assert.strictEqual(burst.mixedPlan.evaluatedPlans[0].total, 4680);
  assert.strictEqual(burst.mixedPlan.evaluatedPlans[4].total, 6912);
  assert.strictEqual(burst.recommendation.serviceModel, 'IaaS');
  assert.strictEqual(burst.recommendation.deploymentModel, 'Hybrid');

  // 3. >70% Target SLA Breach + immediate scale-down after spike + Private + Community
  const mildSpikeInput = validateWorkloadInput({
    users: 200,
    traffic: makeTraffic(70, { 9: 80 }),
    storageGb: 50,
    dataOutGb: 20,
    needsOsControl: false,
    mustStayOnCampus: true,
    vmSize: 'small',
  }).data;
  const mild = calculateEstimate(mildSpikeInput);
  assert.strictEqual(mild.simulations.iaas.small.slaBreaches.length, 1);
  assert.strictEqual(mild.simulations.iaas.small.slaBreaches[0].hourLabel, '09:00');
  assert.strictEqual(mild.simulations.iaas.small.slaBreaches[0].actualLoadPct, 80);
  assert.strictEqual(mild.simulations.iaas.small.slaBreaches[0].severity, '>70% Target SLA Breach');
  assert.strictEqual(mild.simulations.iaas.small.servingInstances[10], 1); // immediate scale-down
  assert.strictEqual(mild.recommendation.serviceModel, 'IaaS');
  assert.strictEqual(mild.recommendation.deploymentModel, 'Private');

  const academicInput = validateWorkloadInput({
    users: 500,
    traffic: makeTraffic(100),
    storageGb: 0,
    dataOutGb: 0,
    needsOsControl: false,
    mustStayOnCampus: false,
    isSharedAcademic: true,
  }).data;
  const academic = calculateEstimate(academicInput);
  assert.strictEqual(academic.recommendation.deploymentModel, 'Community');

  // 4. PaaS cheapest check (high user count, 105 rps fits 1 PaaS @ ₹6 vs 2 small @ ₹8 or 1 medium @ ₹8)
  const paasInput = validateWorkloadInput({
    users: 500,
    traffic: makeTraffic(105),
    storageGb: 0,
    dataOutGb: 0,
    needsOsControl: false,
    mustStayOnCampus: false,
  }).data;
  const paasEst = calculateEstimate(paasInput);
  assert.strictEqual(paasEst.costComparison.paas.total, 4320); // 1 * 720 * 6
  assert.strictEqual(paasEst.costComparison.iaasOnDemand.total, 5760); // auto picks small (2*4=8) or medium (1*8=8)
  // Note: reserved IaaS (1 medium * 720 * 4.8 = 3456) beats PaaS 4320!
  assert.strictEqual(paasEst.costComparison.iaasReserved.total, 3456);
  assert.strictEqual(paasEst.recommendation.serviceModel, 'IaaS');

  // 5. Break-even inside 60 months (exact month 49)
  const beInput = validateWorkloadInput({
    users: 1000,
    traffic: makeTraffic(560),
    storageGb: 1000,
    dataOutGb: 0,
    needsOsControl: true,
    mustStayOnCampus: false,
    vmSize: 'large',
  }).data;
  const beEst = calculateEstimate(beInput);
  assert.strictEqual(beEst.costComparison.onPremise.serversNeeded, 2);
  assert.strictEqual(beEst.costComparison.iaasReserved.total, 15824);
  assert.strictEqual(beEst.breakEven.breaksEven, true);
  assert.strictEqual(beEst.breakEven.breakEvenMonth, 49);
  assert.ok(beEst.breakEven.series[47].difference > 0); // month 48: cloud still cheaper
  assert.ok(beEst.breakEven.series[48].difference <= 0); // month 49: on-prem breaks even

  console.log('PASS: calculator (elasticity, costs, recommendation, mixed plan, break-even)');
}

async function runHttpTests() {
  const server = app.listen(0);
  const { port } = server.address();

  try {
    const goodRes = await postJson(
      port,
      JSON.stringify({
        users: 10,
        traffic: makeTraffic(70),
        storageGb: 100,
        dataOutGb: 50,
        needsOsControl: false,
        mustStayOnCampus: false,
      })
    );
    assert.strictEqual(goodRes.status, 200);
    assert.strictEqual(goodRes.body.recommendation.serviceModel, 'SaaS');

    const badRes = await postJson(port, JSON.stringify({ users: -1, traffic: [] }));
    assert.strictEqual(badRes.status, 400);
    assert.ok(Array.isArray(badRes.body.errors) && badRes.body.errors.length >= 2);

    const malformedRes = await postJson(port, '{bad json');
    assert.strictEqual(malformedRes.status, 400);
    assert.strictEqual(malformedRes.body.error, 'Invalid JSON payload.');

    console.log('PASS: HTTP POST /api/estimate (200, 400 validation, 400 malformed JSON)');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

(async () => {
  runValidatorTests();
  runCalculatorTests();
  await runHttpTests();
  console.log('ALL TESTS PASSED');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
