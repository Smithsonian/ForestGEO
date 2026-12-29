// cypress/support/run-evidence.cjs
// Appends one JSON line per Cypress run event to TEST_EVIDENCE_FILE so the nightly report can tell a
// complete run from an aborted one. Registers nothing when the variable is unset (PR gate, local runs).
const fs = require('fs');
const path = require('path');

const TITLE_SEPARATOR = ' > ';
const STAT_KEYS = ['tests', 'passes', 'failures', 'pending', 'skipped'];
const TEST_STATES = ['passed', 'failed', 'pending', 'skipped'];
const ERROR_SEPARATOR = ' | ';
const ERROR_SUMMARY_LIMIT = 500;

function firstLine(text) {
  if (typeof text !== 'string') return null;
  return (
    text
      .split('\n')
      .map(line => line.trim())
      .find(Boolean) ?? null
  );
}

function errorSummary(text) {
  if (typeof text !== 'string') return null;
  const summary = text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join(ERROR_SEPARATOR)
    .slice(0, ERROR_SUMMARY_LIMIT);
  return summary || null;
}

function countStates(tests) {
  const states = { total: tests.length, passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const test of tests) {
    if (TEST_STATES.includes(test.state)) states[test.state] += 1;
  }
  return states;
}

function pick(source, keys) {
  return Object.fromEntries(keys.filter(key => source && key in source).map(key => [key, source[key]]));
}

function registerRunEvidence(on, evidenceFile = process.env.TEST_EVIDENCE_FILE) {
  if (!evidenceFile) return;
  fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  const write = event => fs.appendFileSync(evidenceFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

  on('before:run', details =>
    write({
      event: 'before:run',
      browser: { name: details.browser?.name ?? 'unknown', version: details.browser?.version ?? 'unknown' },
      cypressVersion: details.cypressVersion,
      specs: details.specs.map(spec => spec.relative)
    })
  );

  on('before:spec', spec => write({ event: 'before:spec', spec: spec.relative }));

  on('after:spec', (spec, results) => {
    const tests = results?.tests ?? [];
    write({
      event: 'after:spec',
      spec: spec.relative,
      stats: pick(results?.stats, STAT_KEYS),
      states: countStates(tests),
      failedTests: tests
        .filter(test => test.state === 'failed')
        .map(test => ({ title: test.title.join(TITLE_SEPARATOR), message: firstLine(test.displayError) ?? '' })),
      error: errorSummary(results?.error)
    });
  });

  on('after:run', results =>
    write({
      event: 'after:run',
      ...pick(results, ['totalTests', 'totalPassed', 'totalFailed', 'totalPending', 'totalSkipped', 'browserName', 'browserVersion', 'cypressVersion']),
      runCount: results?.runs?.length
    })
  );
}

module.exports = { registerRunEvidence };
