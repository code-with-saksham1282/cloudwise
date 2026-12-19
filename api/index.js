const path = require('path');
const { execSync } = require('child_process');

// Load local .env variables (no-op on Vercel where env vars are injected directly)
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const config = require('../config');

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
