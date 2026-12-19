const path = require('path');
const { execSync } = require('child_process');

// Load local .env variables (no-op on Vercel where env vars are injected directly)
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const config = require('../config');
const { validateWorkloadInput } = require('../lib/validator');
const { calculateEstimate } = require('../lib/calculator');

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

// Serve static files (HTML, CSS, JS) from /public
app.use(express.static(publicDir));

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
