import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

const { registerRunEvidence } = createRequire(import.meta.url)('../cypress/support/run-evidence.cjs');
const SPEC_A = 'cypress/e2e/a.cy.ts';

const temporaryDirectories = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function makeDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'forestgeo-nightly-evidence-'));
  temporaryDirectories.push(directory);
  return directory;
}

const at = '2026-12-19T00:00:00.000Z';

function fakeCypress(directory) {
  const handlers = {};
  return { on: (name, handler) => (handlers[name] = handler), handlers, file: join(directory, 'nested', 'run.ndjson') };
}
const readLines = file =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));

test('run evidence: registers nothing when TEST_EVIDENCE_FILE is unset and the four run events when it is set', () => {
  const fake = fakeCypress(makeDirectory());
  const saved = process.env.TEST_EVIDENCE_FILE;
  try {
    delete process.env.TEST_EVIDENCE_FILE;
    registerRunEvidence(fake.on);
    assert.deepEqual(Object.keys(fake.handlers), []);
    process.env.TEST_EVIDENCE_FILE = fake.file;
    registerRunEvidence(fake.on);
    assert.deepEqual(Object.keys(fake.handlers).sort(), ['after:run', 'after:spec', 'before:run', 'before:spec']);
  } finally {
    if (saved === undefined) delete process.env.TEST_EVIDENCE_FILE;
    else process.env.TEST_EVIDENCE_FILE = saved;
  }
});

test('run evidence: the four events of a real-shaped run are written with the allow-listed fields only', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const spec = { relative: SPEC_A, name: 'a.cy.ts', absolute: `/abs/${SPEC_A}` };
  fake.handlers['before:run']({ browser: { name: 'chrome', version: '157.0.7', path: '/x' }, cypressVersion: '14.5.4', specs: [spec], config: {} });
  fake.handlers['before:spec'](spec);
  fake.handlers['after:spec'](spec, {
    stats: { tests: 2, passes: 2, failures: 0, pending: 0, skipped: 0, suites: 1, duration: 5, startedAt: at, endedAt: at },
    tests: [
      { title: ['Suite', 'one'], state: 'passed', displayError: null },
      { title: ['Suite', 'two'], state: 'passed', displayError: null }
    ],
    error: null
  });
  fake.handlers['after:run']({
    totalTests: 2,
    totalPassed: 2,
    totalFailed: 0,
    totalPending: 0,
    totalSkipped: 0,
    totalSuites: 1,
    totalDuration: 5,
    browserName: 'chrome',
    browserVersion: '157.0.7',
    browserPath: '/x',
    cypressVersion: '14.5.4',
    osName: 'linux',
    osVersion: '1',
    startedTestsAt: at,
    endedTestsAt: at,
    config: { secret: 'must not be written' },
    runs: [{}]
  });
  const lines = readLines(fake.file);
  assert.deepEqual(
    lines.map(line => line.event),
    ['before:run', 'before:spec', 'after:spec', 'after:run']
  );
  assert.equal(JSON.stringify(lines).includes('must not be written'), false, 'after:run writes the allow-list only');
  assert.equal('status' in lines.at(-1), false);
});

test('run evidence: a failed test keeps its title path and first error line, and the spec error its non-empty lines joined', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const spec = { relative: SPEC_A };
  fake.handlers['after:spec'](spec, {
    stats: { tests: 2, passes: 1, failures: 1, pending: 0, skipped: 0 },
    tests: [
      { title: ['Suite', 'ok'], state: 'passed', displayError: null },
      { title: ['Suite', 'bad'], state: 'failed', displayError: '\nAssertionError: expected 1 to equal 2\n  + expected - actual' }
    ],
    error: 'Error: bundle failed\n\n  at x\n'
  });
  const [line] = readLines(fake.file);
  assert.deepEqual(line.failedTests, [{ title: 'Suite > bad', message: 'AssertionError: expected 1 to equal 2' }]);
  assert.deepEqual(line.states, { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 });
  assert.equal(line.error, 'Error: bundle failed | at x');
});

test('run evidence: every failed test of a spec is kept, not a sample', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const tests = Array.from({ length: 25 }, (_, index) => ({ title: ['Suite', `bad ${index}`], state: 'failed', displayError: `AssertionError: no ${index}` }));
  fake.handlers['after:spec']({ relative: SPEC_A }, { stats: { tests: 25, passes: 0, failures: 25, pending: 0, skipped: 0 }, tests, error: null });
  const [line] = readLines(fake.file);
  assert.equal(line.failedTests.length, 25);
  assert.equal(line.failedTests.at(-1).title, 'Suite > bad 24');
});

test('run evidence: a crashed spec keeps the cause behind the generic first line, cut to 500 characters', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const cause = 'SyntaxError: /tmp/proj/cypress/e2e/syntax.cy.js: Unexpected token, expected "," (1:13)';
  const crash = `Oops...we found an error preparing this test file:\n\n  > cypress/e2e/syntax.cy.js\n\nThe error was:\n\nError: Webpack Compilation Error\nModule build failed (from babel-loader):\n${cause}\n\n> 1 | describe('x' {\n    |              ^\n  2 |\n    at handle (/cache/webpack-preprocessor/dist/index.js:296:23)\n${'    at frame (/cache/x.js:1:1)\n'.repeat(40)}`;
  const crashedStats = { tests: 0, passes: 0, failures: 1, pending: 0, skipped: 0 };
  fake.handlers['after:spec']({ relative: 'cypress/e2e/syntax.cy.js' }, { stats: crashedStats, tests: [], error: crash });
  fake.handlers['after:spec']({ relative: SPEC_A }, { stats: crashedStats, tests: [], error: 'Oops...\n\n   \nThe error was:\n' });
  const [long, short] = readLines(fake.file);
  assert.ok(
    long.error.startsWith(
      'Oops...we found an error preparing this test file: | > cypress/e2e/syntax.cy.js | The error was: | Error: Webpack Compilation Error'
    ),
    long.error
  );
  assert.ok(long.error.includes(cause), `the cause of the crash is kept: ${long.error}`);
  assert.equal(long.error.length, 500, 'the summary is cut to 500 characters');
  assert.equal(short.error, 'Oops... | The error was:', 'blank lines are dropped and a short error is not padded');
});
