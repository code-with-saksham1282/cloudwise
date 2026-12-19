const crypto = require('crypto');
const path = require('path');
const { execSync } = require('child_process');

// Load local .env variables (no-op on Vercel where env vars are injected directly)
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const config = require('../config');
const { validateWorkloadInput } = require('../lib/validator');
const { calculateEstimate } = require('../lib/calculator');
const { getScenariosCollection } = require('../lib/db');
const { parseWorkloadDescription } = require('../lib/aiParser');

const app = express();
const publicDir = path.join(__dirname, '..', 'public');

// Resolve the 7-character commit hash once at startup
function getCommitHash() {
  const vercelSha = (process.env.VERCEL_GIT_COMMIT_SHA || '').trim();
  if (vercelSha) {
    return vercelSha.slice(0, 7);
  }

  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
      .slice(0, 7);
  } catch {
    return 'unknown';
  }
}

const COMMIT_HASH = getCommitHash();
const SCENARIO_LIST_LIMIT = 25;
const MAX_ID_ATTEMPTS = 5;
const MIN_DESCRIPTION_LENGTH = 10;
const MAX_DESCRIPTION_LENGTH = 2000;

function generateScenarioId() {
  return `cw-${crypto.randomBytes(3).toString('hex')}`;
}

function roundDiff(bVal, aVal) {
  const diff = bVal - aVal;
  const sign = diff < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(diff) + Number.EPSILON) * 100)) / 100;
}

function getWastePct(scenario) {
  const selectedVm = scenario?.result?.selectedVmSize;
  return scenario?.result?.simulations?.iaas?.[selectedVm]?.overProvisioningWastePct ?? 0;
}

function handleDbError(res, err) {
  if (err && err.code === 'DB_NOT_CONFIGURED') {
    return res.status(503).json({
      error: err.message,
      code: 'DB_NOT_CONFIGURED',
    });
  }
  console.error('MongoDB error:', err);
  return res.status(500).json({ error: 'Database operation failed.' });
}

// Parse JSON request bodies for API endpoints
app.use(express.json());

// Return clean JSON 400 error if request body contains malformed JSON
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload.' });
  }
  return next(err);
});

// Health check: confirms identity, assigned problem number, and deployed commit
app.get('/health', (req, res) => {
  res.json({
    roll_no: (process.env.ROLL_NO || '').trim() || 'UNSET',
    problem: config.problemNumber,
    commit: COMMIT_HASH,
  });
});

// Expose the single-source-of-truth config to the frontend
app.get('/api/config', (req, res) => {
  res.json(config);
});

// Validate workload input and return elasticity, cost, recommendation, and bonus analytics
app.post('/api/estimate', (req, res) => {
  const result = validateWorkloadInput(req.body);
  if (!result.valid) {
    return res.status(400).json({ errors: result.errors });
  }

  const estimate = calculateEstimate(result.data);
  return res.json(estimate);
});

// Parse natural-language workload description (Gemini with automatic rule-based fallback) and estimate costs
app.post('/api/parse-workload', async (req, res) => {
  const rawDescription = req.body && req.body.description;
  if (typeof rawDescription !== 'string') {
    return res.status(400).json({
      error: 'description must be a non-empty string between 10 and 2000 characters.',
    });
  }

  const description = rawDescription.trim();
  if (
    description.length < MIN_DESCRIPTION_LENGTH ||
    description.length > MAX_DESCRIPTION_LENGTH
  ) {
    return res.status(400).json({
      error: `description must be between ${MIN_DESCRIPTION_LENGTH} and ${MAX_DESCRIPTION_LENGTH} characters.`,
    });
  }

  try {
    const { workload, assumptions, parser } = await parseWorkloadDescription(description);
    const { name, ...calculatorInput } = workload;
    const estimate = calculateEstimate(calculatorInput);

    return res.json({
      workload,
      assumptions,
      parser,
      estimate,
    });
  } catch (err) {
    console.error('Workload parse error:', err);
    return res.status(500).json({ error: 'Failed to parse workload description.' });
  }
});

// Save a new scenario (accepts flat workload fields or nested { name, notes, input })
app.post('/api/scenarios', async (req, res) => {
  const body = req.body;
  const isObjectBody = body && typeof body === 'object' && !Array.isArray(body);
  const workloadPayload =
    isObjectBody && Object.prototype.hasOwnProperty.call(body, 'input')
      ? body.input
      : body;

  const validation = validateWorkloadInput(workloadPayload);
  const errors = validation.valid ? [] : [...validation.errors];

  let name = 'Untitled Scenario';
  let notes = '';
  if (isObjectBody) {
    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        errors.push('name must be a string.');
      } else {
        name = body.name.trim() || 'Untitled Scenario';
      }
    }
    if (body.notes !== undefined) {
      if (typeof body.notes !== 'string') {
        errors.push('notes must be a string.');
      } else {
        notes = body.notes.trim();
      }
    }
  }

  if (errors.length > 0) {
    return res.status(400).json({ errors });
  }

  try {
    const scenarios = await getScenariosCollection();
    const result = calculateEstimate(validation.data);
    let scenario = null;

    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
      const doc = {
        scenarioId: generateScenarioId(),
        name,
        notes,
        input: validation.data,
        result,
        createdAt: new Date(),
      };

      try {
        // Spread doc so MongoDB does not mutate the response object with _id
        await scenarios.insertOne({ ...doc });
        scenario = doc;
        break;
      } catch (insertErr) {
        if (insertErr && insertErr.code === 11000 && attempt < MAX_ID_ATTEMPTS - 1) {
          continue;
        }
        throw insertErr;
      }
    }

    return res.status(201).json({
      scenarioId: scenario.scenarioId,
      shareUrl: `/scenario/${scenario.scenarioId}`,
      scenario,
    });
  } catch (err) {
    return handleDbError(res, err);
  }
});

// List the latest 25 saved scenarios (summary fields only, newest first)
app.get('/api/scenarios', async (req, res) => {
  try {
    const scenarios = await getScenariosCollection();
    const docs = await scenarios
      .find(
        {},
        {
          projection: {
            _id: 0,
            scenarioId: 1,
            name: 1,
            notes: 1,
            createdAt: 1,
            'input.users': 1,
            'result.peakRps': 1,
            'result.selectedVmSize': 1,
            'result.recommendation.serviceModel': 1,
            'result.recommendation.deploymentModel': 1,
            'result.costComparison.iaasOnDemand.total': 1,
            'result.costComparison.iaasReserved.total': 1,
            'result.costComparison.paas.total': 1,
            'result.costComparison.saas.total': 1,
            'result.costComparison.onPremise.total': 1,
            'result.mixedPlan.bestPlan.total': 1,
          },
        }
      )
      .sort({ createdAt: -1 })
      .limit(SCENARIO_LIST_LIMIT)
      .toArray();

    const summaries = docs.map((doc) => ({
      scenarioId: doc.scenarioId,
      name: doc.name,
      notes: doc.notes,
      createdAt: doc.createdAt,
      users: doc.input?.users,
      peakRps: doc.result?.peakRps,
      selectedVmSize: doc.result?.selectedVmSize,
      serviceModel: doc.result?.recommendation?.serviceModel,
      deploymentModel: doc.result?.recommendation?.deploymentModel,
      costs: {
        iaasOnDemand: doc.result?.costComparison?.iaasOnDemand?.total,
        iaasReserved: doc.result?.costComparison?.iaasReserved?.total,
        paas: doc.result?.costComparison?.paas?.total,
        saas: doc.result?.costComparison?.saas?.total,
        onPremise: doc.result?.costComparison?.onPremise?.total,
        mixedIaas: doc.result?.mixedPlan?.bestPlan?.total,
      },
    }));

    return res.json({ scenarios: summaries });
  } catch (err) {
    return handleDbError(res, err);
  }
});

// Compare two saved scenarios (registered BEFORE /:id so "compare" is not treated as an ID)
app.get('/api/scenarios/compare', async (req, res) => {
  const aId = typeof req.query.a === 'string' ? req.query.a.trim() : '';
  const bId = typeof req.query.b === 'string' ? req.query.b.trim() : '';

  if (!aId || !bId) {
    return res.status(400).json({
      error: 'Both query parameters "a" and "b" are required.',
    });
  }

  try {
    const scenarios = await getScenariosCollection();
    const docs = await scenarios
      .find({ scenarioId: { $in: [aId, bId] } }, { projection: { _id: 0 } })
      .toArray();

    const byId = new Map(docs.map((doc) => [doc.scenarioId, doc]));
    const a = byId.get(aId);
    const b = byId.get(bId);

    if (!a || !b) {
      const missing = [];
      if (!a) missing.push(aId);
      if (!b) missing.push(bId);
      return res.status(404).json({
        error: 'One or more scenarios were not found.',
        missing,
      });
    }

    const aCost = a.result.costComparison;
    const bCost = b.result.costComparison;

    const delta = {
      basis: 'b - a',
      iaasOnDemand: roundDiff(bCost.iaasOnDemand.total, aCost.iaasOnDemand.total),
      iaasReserved: roundDiff(bCost.iaasReserved.total, aCost.iaasReserved.total),
      paas: roundDiff(bCost.paas.total, aCost.paas.total),
      saas: roundDiff(bCost.saas.total, aCost.saas.total),
      onPremise: roundDiff(bCost.onPremise.total, aCost.onPremise.total),
      mixedPlan: roundDiff(
        b.result.mixedPlan.bestPlan.total,
        a.result.mixedPlan.bestPlan.total
      ),
      overProvisioningWastePct: roundDiff(getWastePct(b), getWastePct(a)),
    };

    return res.json({ a, b, delta });
  } catch (err) {
    return handleDbError(res, err);
  }
});

// Fetch a single saved scenario by scenarioId
app.get('/api/scenarios/:id', async (req, res) => {
  try {
    const scenarios = await getScenariosCollection();
    const scenario = await scenarios.findOne(
      { scenarioId: req.params.id },
      { projection: { _id: 0 } }
    );

    if (!scenario) {
      return res.status(404).json({ error: 'Scenario not found.' });
    }

    return res.json(scenario);
  } catch (err) {
    return handleDbError(res, err);
  }
});

// Delete a saved scenario by scenarioId
app.delete('/api/scenarios/:id', async (req, res) => {
  try {
    const scenarios = await getScenariosCollection();
    const result = await scenarios.deleteOne({ scenarioId: req.params.id });

    if (!result || result.deletedCount === 0) {
      return res.status(404).json({ error: 'Scenario not found.' });
    }

    return res.json({ deleted: true, scenarioId: req.params.id });
  } catch (err) {
    return handleDbError(res, err);
  }
});

// Serve static files (HTML, CSS, JS) from /public
app.use(express.static(publicDir));

// Explicitly serve the dashboard entry point at GET /
app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Support shareable scenario URLs locally (handled by vercel.json in production)
app.get('/scenario/:id', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Start the HTTP server only when executed directly (`npm start`), not when imported by Vercel
if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`CloudWise running at http://localhost:${port}`);
  });
}

// Export the Express app for Vercel serverless functions
module.exports = app;
