import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXPECTED_DEFAULT_SPECS } from './assert-default-e2e-suite.mjs';
import {
  LABELS,
  STATUS,
  buildRecord,
  classifyCypress,
  classifyStress,
  classifyVitest,
  escapeMarkdown,
  findInfraError,
  main,
  normalizeSpecPath,
  parseEvidence,
  renderRecordSection,
  summarize
} from './nightly-evidence.mjs';

const { registerRunEvidence } = createRequire(import.meta.url)('../cypress/support/run-evidence.cjs');
const FRONTEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(FRONTEND_ROOT, 'scripts', 'nightly-evidence.mjs');
const SPEC_A = 'cypress/e2e/a.cy.ts';
const SPEC_B = 'cypress/e2e/b.cy.ts';
const REVISION = '4eb7a8f7ee7179fef5b9b518d4c38a3505f261d6';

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

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function withoutTimestamp(line) {
  const { at: written, ...rest } = line;
  assert.match(written, ISO_TIMESTAMP, `every line carries an ISO timestamp, got ${written}`);
  assert.equal(new Date(written).toISOString(), written, 'the timestamp is a real instant');
  return rest;
}

test('run evidence: the four events of a real-shaped run are written as exactly the fields the report reads', () => {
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
    runs: [{}, {}]
  });
  const lines = readLines(fake.file);
  assert.equal(JSON.stringify(lines).includes('must not be written'), false, 'after:run writes the allow-list only');
  assert.deepEqual(lines.map(withoutTimestamp), [
    { event: 'before:run', browser: { name: 'chrome', version: '157.0.7' }, cypressVersion: '14.5.4', specs: [SPEC_A] },
    { event: 'before:spec', spec: SPEC_A },
    {
      event: 'after:spec',
      spec: SPEC_A,
      stats: { tests: 2, passes: 2, failures: 0, pending: 0, skipped: 0 },
      states: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      failedTests: [],
      error: null
    },
    {
      event: 'after:run',
      totalTests: 2,
      totalPassed: 2,
      totalFailed: 0,
      totalPending: 0,
      totalSkipped: 0,
      browserName: 'chrome',
      browserVersion: '157.0.7',
      cypressVersion: '14.5.4',
      runCount: 2
    }
  ]);
});

test('run evidence: pending and skipped tests are counted in their own states and stats are copied as given', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  fake.handlers['after:spec'](
    { relative: SPEC_A },
    {
      stats: { tests: 6, passes: 1, failures: 1, pending: 2, skipped: 2 },
      tests: [
        { title: ['S', 'ok'], state: 'passed', displayError: null },
        { title: ['S', 'bad'], state: 'failed', displayError: 'Error: boom' },
        { title: ['S', 'todo one'], state: 'pending', displayError: null },
        { title: ['S', 'todo two'], state: 'pending', displayError: null },
        { title: ['S', 'after a hook failure one'], state: 'skipped', displayError: null },
        { title: ['S', 'after a hook failure two'], state: 'skipped', displayError: null }
      ],
      error: null
    }
  );
  const [line] = readLines(fake.file);
  assert.deepEqual(line.stats, { tests: 6, passes: 1, failures: 1, pending: 2, skipped: 2 });
  assert.deepEqual(line.states, { total: 6, passed: 1, failed: 1, pending: 2, skipped: 2 });
  assert.deepEqual(line.failedTests, [{ title: 'S > bad', message: 'Error: boom' }]);
});

test('run evidence: a browser the run does not describe is recorded as unknown, not left out', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  fake.handlers['before:run']({ cypressVersion: '14.5.4', specs: [{ relative: SPEC_A }] });
  fake.handlers['before:run']({ browser: {}, cypressVersion: '14.5.4', specs: [] });
  const lines = readLines(fake.file).map(withoutTimestamp);
  assert.deepEqual(
    lines.map(line => line.browser),
    [
      { name: 'unknown', version: 'unknown' },
      { name: 'unknown', version: 'unknown' }
    ]
  );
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

const beforeRun = (specs, browser = { name: 'chrome', version: '157.0.7' }) => ({ at, event: 'before:run', browser, cypressVersion: '14.5.4', specs });
const beforeSpec = spec => ({ at, event: 'before:spec', spec });
function afterSpec(spec, { passed = 0, failed = [], pending = 0, skipped = 0, error = null } = {}) {
  const total = passed + failed.length + pending + skipped;
  return {
    at,
    event: 'after:spec',
    spec,
    stats: { tests: total, passes: passed, failures: failed.length, pending, skipped },
    states: { total, passed, failed: failed.length, pending, skipped },
    failedTests: failed.map(([title, message]) => ({ title, message })),
    error
  };
}
function afterRun(specEvents, overrides = {}) {
  const sum = key => specEvents.reduce((acc, event) => acc + event.stats[key], 0);
  return {
    at,
    event: 'after:run',
    totalTests: sum('tests'),
    totalPassed: sum('passes'),
    totalFailed: sum('failures'),
    totalPending: sum('pending'),
    totalSkipped: sum('skipped'),
    runCount: specEvents.length,
    browserName: 'chrome',
    browserVersion: '157.0.7',
    cypressVersion: '14.5.4',
    ...overrides
  };
}
function completeRun(specResults, { afterRunOverrides = {}, planned = specResults.map(result => result.spec) } = {}) {
  return [beforeRun(planned), ...specResults.flatMap(result => [beforeSpec(result.spec), result]), afterRun(specResults, afterRunOverrides)];
}
const classify = (events, extra = {}) => classifyCypress({ events, problems: [], expectedSpecs: [SPEC_A, SPEC_B], outcome: 'success', ...extra });
function classifyViaParser(events, extra = {}) {
  const { events: parsed, problems } = parseEvidence(events.map(event => JSON.stringify(event)).join('\n'));
  assert.deepEqual(problems, [], 'the parser must accept every well-formed line and leave the order to the lifecycle state machine');
  return classifyCypress({ events: parsed, problems, expectedSpecs: [SPEC_A, SPEC_B], outcome: 'success', ...extra });
}
const passing = spec => afterSpec(spec, { passed: 2 });

test('a complete run with every expected spec passing is passed', () => {
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)]));
  assert.equal(result.status, STATUS.passed, result.reason);
  assert.deepEqual(result.tests, { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0 });
  assert.deepEqual(result.browser, { name: 'chrome', version: '157.0.7' });
});

test('Chrome 159 abort: one spec completed, the second never started and there is no after:run', () => {
  const events = [beforeRun([SPEC_A, SPEC_B], { name: 'chrome', version: '159.0.8154.112' }), beforeSpec(SPEC_A), passing(SPEC_A)];
  const result = classify(events, { outcome: 'failure' });
  assert.equal(result.status, STATUS.incomplete);
  assert.equal(result.firstSpecNotCompleted, SPEC_B);
  assert.deepEqual(result.completedSpecs, [SPEC_A]);
  assert.match(result.reason, /1 of 2 expected specs completed; first not completed: cypress\/e2e\/b\.cy\.ts; no after:run event/);
});

test('a complete run with a failing test is failed and names the first failure', () => {
  const failing = afterSpec(SPEC_B, { passed: 1, failed: [['Suite > test two', 'AssertionError: expected 1 to equal 2']] });
  const result = classify(completeRun([passing(SPEC_A), failing]), { outcome: 'failure' });
  assert.equal(result.status, STATUS.failed, result.reason);
  assert.deepEqual(result.firstFailure, { spec: SPEC_B, title: 'Suite > test two', message: 'AssertionError: expected 1 to equal 2' });
  assert.equal(result.tests.failed, 1);
});

test('a suite that completes and fails reports its skipped tests and stays failed', () => {
  const failing = afterSpec(SPEC_A, { passed: 1, failed: [['t', 'AssertionError: no']], skipped: 2 });
  const result = classify(completeRun([failing, passing(SPEC_B)]), { outcome: 'failure' });
  assert.equal(result.status, STATUS.failed);
  assert.equal(result.tests.skipped, 2);
});

test('a missing evidence file after an attempted run is incomplete, not passed', () => {
  const result = classify([], { problems: ['the evidence file is missing'], outcome: 'failure' });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /missing or malformed evidence/);
});

test('a skipped run step with no evidence is not started', () => {
  assert.equal(classify([], { problems: ['the evidence file is missing'], outcome: 'skipped' }).status, STATUS.notStarted);
});

test('a failed prerequisite with no evidence is not started', () => {
  const result = classify([], { problems: ['the evidence file is missing'], outcome: 'skipped', prerequisiteOutcome: 'failure' });
  assert.equal(result.status, STATUS.notStarted);
  assert.match(result.reason, /prerequisite/);
});

test('a run that started and stopped before the first spec is incomplete, never not started', () => {
  const result = classify([beforeRun([SPEC_A, SPEC_B])], { outcome: 'failure' });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /stopped before the first spec/);
});

test('a tested revision that differs from the expected revision is incomplete', () => {
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)]), { expectedRevision: REVISION, testedRevision: 'f'.repeat(40) });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /not the expected revision/);
});

test('pending or skipped tests without a failure make the run incomplete', () => {
  const result = classify(completeRun([afterSpec(SPEC_A, { passed: 1, skipped: 1 }), passing(SPEC_B)]));
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /1 skipped/);
});

test('an outcome that disagrees with the evidence is incomplete in both directions', () => {
  const clean = completeRun([passing(SPEC_A), passing(SPEC_B)]);
  const failing = completeRun([afterSpec(SPEC_A, { failed: [['t', 'AssertionError: no']] }), passing(SPEC_B)]);
  assert.match(classify(clean, { outcome: 'failure' }).reason, /ended failure but no test failed/);
  assert.equal(classify(clean, { outcome: 'failure' }).status, STATUS.incomplete);
  assert.match(classify(failing, { outcome: 'success' }).reason, /succeeded but 1 test\(s\) failed/);
  assert.equal(classify(failing, { outcome: 'success' }).status, STATUS.incomplete);
});

test('malformed NDJSON makes the label incomplete and keeps the events it could read', () => {
  const text = [JSON.stringify(beforeRun([SPEC_A])), 'not json', JSON.stringify({ at, event: 'surprise' })].join('\n');
  const { events, problems } = parseEvidence(text);
  assert.equal(events.length, 1);
  assert.equal(problems.length, 2);
  assert.equal(classify(events, { problems, outcome: 'failure' }).status, STATUS.incomplete);
});

test('one malformed line in an otherwise complete passing run still makes it incomplete', () => {
  const lines = [...completeRun([passing(SPEC_A), passing(SPEC_B)]).map(event => JSON.stringify(event)), '{"truncated'];
  const { events, problems } = parseEvidence(lines.join('\n'));
  const result = classify(events, { problems });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /missing or malformed evidence: line 7 is not JSON/);
});

test('one populated spec and one empty spec with consistent positive totals and exit 0 is incomplete and names the empty spec', () => {
  const events = completeRun([afterSpec(SPEC_A, { passed: 2 }), afterSpec(SPEC_B)]);
  assert.equal(events.at(-1).totalTests, 2, 'fixture: totals are positive and consistent');
  const result = classify(events);
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /cypress\/e2e\/b\.cy\.ts completed with 0 tests/);
});

test('a spec-level error with no failed test is incomplete', () => {
  const result = classify(completeRun([afterSpec(SPEC_A, { passed: 1, error: 'Error: bundle failed' }), passing(SPEC_B)]));
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /spec-level error/);
});

test('per-spec stats that disagree with the counted results are incomplete', () => {
  const broken = afterSpec(SPEC_A, { passed: 2 });
  broken.stats.tests = 3;
  const result = classify(completeRun([broken, passing(SPEC_B)]));
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /stats\.tests is 3 but 2 results were seen/);
});

test('a failed count with no failed-test details is incomplete, keeps its counts and does not throw', () => {
  const inconsistent = afterSpec(SPEC_A, { passed: 1, failed: [['t', 'AssertionError: no']] });
  inconsistent.failedTests = [];
  const result = classify(completeRun([inconsistent, passing(SPEC_B)]), { outcome: 'failure' });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /cypress\/e2e\/a\.cy\.ts: 1 failed test\(s\) counted but 0 recorded/);
  assert.equal(result.tests.failed, 1);
  assert.equal(result.firstFailure, null);
});

const completePair = () => completeRun([passing(SPEC_A), passing(SPEC_B)]);
const swapped = (list, first, second) => list.map((event, index) => (index === first ? list[second] : index === second ? list[first] : event));

test('lifecycle: events out of order are incomplete and name the event and spec', () => {
  const cases = [
    [swapped(completePair(), 1, 2), /event 2: after:spec cypress\/e2e\/a\.cy\.ts but no spec was running/],
    [swapped(completePair(), 0, 1), /event 1: the first event is before:spec cypress\/e2e\/a\.cy\.ts, not before:run/],
    [swapped(completePair(), 4, 5), /event 5: after:run while cypress\/e2e\/b\.cy\.ts was running/]
  ];
  for (const [events, pattern] of cases) {
    const result = classifyViaParser(events);
    assert.equal(result.status, STATUS.incomplete, String(pattern));
    assert.match(result.reason, pattern);
  }
});

test('lifecycle: an after:spec needs the before:spec of the same spec, and a spec that ran without being expected is incomplete', () => {
  const wrongPath = completePair();
  wrongPath[3] = beforeSpec('cypress/e2e/other.cy.ts');
  const neverStarted = completePair().filter(event => !(event.event === 'before:spec' && event.spec === SPEC_B));
  const cases = [
    [wrongPath, /event 5: after:spec cypress\/e2e\/b\.cy\.ts while cypress\/e2e\/other\.cy\.ts was running/],
    [neverStarted, /event 4: after:spec cypress\/e2e\/b\.cy\.ts but no spec was running/]
  ];
  for (const [events, pattern] of cases) {
    const result = classifyViaParser(events);
    assert.equal(result.status, STATUS.incomplete);
    assert.match(result.reason, pattern);
  }
  const unplanned = classifyViaParser(completeRun([passing(SPEC_A), passing(SPEC_B)], { planned: [SPEC_A] }), { expectedSpecs: [SPEC_A] });
  assert.equal(unplanned.status, STATUS.incomplete);
  assert.match(unplanned.reason, /cypress\/e2e\/b\.cy\.ts completed but was not expected/);
});

test('lifecycle: any event sequence other than before:run, sequential spec pairs and one final after:run is incomplete', () => {
  const [run, startA, endA, startB, endB, finish] = completePair();
  const startC = beforeSpec('cypress/e2e/c.cy.ts');
  const cases = [
    [
      'an unmatched extra start before after:run',
      [run, startA, endA, startB, endB, startC, finish],
      /event 7: after:run while cypress\/e2e\/c\.cy\.ts was running/
    ],
    [
      'a duplicate start',
      [run, startA, startA, endA, startB, endB, finish],
      /event 3: before:spec cypress\/e2e\/a\.cy\.ts while cypress\/e2e\/a\.cy\.ts was running/
    ],
    [
      'a start after completion',
      [run, startA, endA, startA, startB, endB, finish],
      /event 4: before:spec cypress\/e2e\/a\.cy\.ts repeats a spec that already started/
    ],
    ['overlapping starts', [run, startA, startB, endA, endB, finish], /event 3: before:spec cypress\/e2e\/b\.cy\.ts while cypress\/e2e\/a\.cy\.ts was running/],
    [
      'an after:spec for a different spec',
      [run, startA, endB, startB, endA, finish],
      /event 3: after:spec cypress\/e2e\/b\.cy\.ts while cypress\/e2e\/a\.cy\.ts was running/
    ],
    ['a second before:run', [run, run, startA, endA, startB, endB, finish], /event 2: before:run repeats before:run/],
    [
      'a second before:run after a spec started',
      [run, startA, run, endA, startB, endB, finish],
      /event 3: before:run while cypress\/e2e\/a\.cy\.ts was running/
    ],
    ['a start after after:run', [...completePair(), startC], /event 7: before:spec cypress\/e2e\/c\.cy\.ts follows after:run/],
    ['a second after:run', [...completePair(), finish], /event 7: after:run follows after:run/],
    ['an after:spec after after:run', [...completePair(), endA], /event 7: after:spec cypress\/e2e\/a\.cy\.ts follows after:run/],
    [
      'an after:spec recorded twice for one spec',
      [run, startA, endA, endA, startB, endB, finish],
      /event 4: after:spec cypress\/e2e\/a\.cy\.ts but no spec was running/
    ]
  ];
  for (const [name, events, pattern] of cases) {
    const result = classifyViaParser(events);
    assert.equal(result.status, STATUS.incomplete, name);
    assert.match(result.reason, pattern, name);
    assert.doesNotMatch(result.reason, /missing or malformed evidence/, `${name}: the lifecycle state machine, not the parser, reports the sequence`);
  }
});

test('lifecycle: a run that ends inside a spec is incomplete for the missing spec and the missing after:run', () => {
  const [run, startA, endA, startB] = completePair();
  const result = classifyViaParser([run, startA, endA, startB], { outcome: 'failure' });
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /^1 of 2 expected specs completed; first not completed: cypress\/e2e\/b\.cy\.ts; no after:run event$/);
});

test('spec paths that are absolute or climb out of the project make the evidence malformed', () => {
  const badPaths = ['/abs/frontend/cypress/e2e/a.cy.ts', 'C:\\repo\\cypress\\e2e\\a.cy.ts', 'cypress/../../secret.cy.ts', '../a.cy.ts'];
  for (const path of badPaths) {
    for (const event of [beforeRun([path]), beforeSpec(path), afterSpec(path, { passed: 1 })]) {
      const parsed = parseEvidence(JSON.stringify(event));
      assert.equal(parsed.events.length, 0, `${event.event} with ${path} must be rejected`);
      assert.match(parsed.problems[0], /project-relative/);
    }
  }
  const run = completePair();
  run[1] = beforeSpec(badPaths[0]);
  const { events, problems } = parseEvidence(run.map(event => JSON.stringify(event)).join('\n'));
  assert.equal(classify(events, { problems }).status, STATUS.incomplete);
  assert.deepEqual(
    parseEvidence(JSON.stringify(beforeSpec('.\\cypress\\e2e\\a.cy.ts'))).problems,
    [],
    'a windows-style relative path is normalized, not rejected'
  );
});

test('terminal evidence: totals that do not match the specs are incomplete', () => {
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)], { afterRunOverrides: { totalPassed: 9 } }));
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /terminal evidence malformed: totalPassed is 9 but the specs add up to 4/);
});

test('terminal evidence: totals that are missing or not numeric are incomplete', () => {
  for (const overrides of [{ totalTests: undefined }, { totalFailed: '0' }, { totalSkipped: -1 }, { runCount: 1.5 }]) {
    const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)], { afterRunOverrides: overrides }));
    assert.equal(result.status, STATUS.incomplete, JSON.stringify(overrides));
    assert.match(result.reason, /terminal evidence malformed/);
  }
});

test('terminal evidence: runCount that differs from the completed specs is incomplete', () => {
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)], { afterRunOverrides: { runCount: 3 } }));
  assert.match(result.reason, /runCount is 3 but 2 specs completed/);
});

test('terminal evidence: any status key is an unexpected shape, even with passing counts', () => {
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)], { afterRunOverrides: { status: 'aborted' } }));
  assert.equal(result.status, STATUS.incomplete);
  assert.match(result.reason, /unexpected key status/);
});

test('terminal evidence: a real-shaped after:run is passed', () => {
  const events = completeRun([passing(SPEC_A), passing(SPEC_B)]);
  assert.deepEqual(Object.keys(events.at(-1)).sort(), [
    'at',
    'browserName',
    'browserVersion',
    'cypressVersion',
    'event',
    'runCount',
    'totalFailed',
    'totalPassed',
    'totalPending',
    'totalSkipped',
    'totalTests'
  ]);
  assert.equal(classify(events).status, STATUS.passed);
});

test('paths from before:run and backslashes are normalized to project-relative POSIX paths', () => {
  assert.equal(normalizeSpecPath('.\\cypress\\e2e\\a.cy.ts'), SPEC_A);
  const result = classify(completeRun([passing(SPEC_A), passing(SPEC_B)], { planned: [SPEC_A, SPEC_B, 'cypress/e2e/planned-only.cy.ts'] }));
  assert.equal(result.firstSpecNotCompleted, 'cypress/e2e/planned-only.cy.ts', 'a spec Cypress planned counts as expected');
});

test('expected specs come from the filesystem, project-relative, and a component spec on disk that never ran is incomplete', () => {
  const root = makeDirectory();
  for (const path of [
    'cypress/components/one.cy.tsx',
    'cypress/components/two.cy.tsx',
    'cypress/components/responsive/wide.cy.tsx',
    'cypress/components/responsive/support.tsx'
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '');
  }
  const evidence = join(root, 'component.ndjson');
  const events = completeRun([passing('cypress/components/one.cy.tsx')]);
  writeFileSync(evidence, `${events.map(event => JSON.stringify(event)).join('\n')}\n`);
  const record = buildRecord({ label: 'component', outcome: 'success', evidence, expected: [] }, { root });
  assert.deepEqual(record.expectedSpecs.sort(), ['cypress/components/one.cy.tsx', 'cypress/components/two.cy.tsx']);
  assert.equal(record.status, STATUS.incomplete);
  assert.equal(record.firstSpecNotCompleted, 'cypress/components/two.cy.tsx');
  const responsive = buildRecord({ label: 'component-responsive', outcome: 'skipped', evidence: join(root, 'none.ndjson'), expected: [] }, { root });
  assert.deepEqual(responsive.expectedSpecs, ['cypress/components/responsive/wide.cy.tsx']);
  assert.equal(responsive.status, STATUS.notStarted);
});

test('label presets: the default suite, real-DB anchors and the component split on the real tree', () => {
  assert.deepEqual(
    LABELS['full-cypress'].expectedSpecs(),
    EXPECTED_DEFAULT_SPECS.map(spec => `cypress/e2e/${spec}`)
  );
  const realdb = LABELS['realdb-full'].expectedSpecs(FRONTEND_ROOT);
  for (const anchor of ['csv-mapping-to-coremeasurements.cy.ts', 'resolve-and-remove.cy.ts']) {
    assert.ok(realdb.includes(`cypress/e2e/column-mapping-realdb/${anchor}`), `real-DB expects ${anchor}`);
  }
  const standard = LABELS.component.expectedSpecs(FRONTEND_ROOT);
  const responsive = LABELS['component-responsive'].expectedSpecs(FRONTEND_ROOT);
  assert.ok(standard.length > 0 && responsive.length > 0);
  assert.ok(responsive.every(spec => spec.startsWith('cypress/components/responsive/')));
  assert.ok(standard.every(spec => spec.startsWith('cypress/components/') && !spec.startsWith('cypress/components/responsive/')));
});

const CHROME_159_LOG = [
  '  2 passing',
  'Running:  accessibility-audit.cy.ts                                                           (2 of 2)',
  '* is not a valid URL',
  'Error: * is not a valid URL',
  '    at resetBrowserState'
].join('\n');

test('infraError is the first diagnostic line outside failure text', () => {
  assert.equal(findInfraError({ logs: [CHROME_159_LOG], failureMessages: [] }), '* is not a valid URL');
  const assertion = '  AssertionError: expected 1 to equal 2';
  assert.equal(findInfraError({ logs: [assertion], failureMessages: ['AssertionError: expected 1 to equal 2'] }), null);
});

function recordFor(label, { events, outcome, log, readinessLog, serverLog, prerequisiteOutcome, expected = [SPEC_A, SPEC_B], identity = {} }) {
  const root = makeDirectory();
  const paths = { evidence: join(root, 'e.ndjson'), log: join(root, 'run.log'), readinessLog: join(root, 'ready.log'), serverLog: join(root, 'server.log') };
  if (events) writeFileSync(paths.evidence, events.map(event => JSON.stringify(event)).join('\n'));
  if (log !== undefined) writeFileSync(paths.log, log);
  if (readinessLog !== undefined) writeFileSync(paths.readinessLog, readinessLog);
  if (serverLog !== undefined) writeFileSync(paths.serverLog, serverLog);
  return buildRecord({ label, outcome, prerequisiteOutcome, expected, ...paths, ...identity }, { root });
}

test('the Chrome 159 abort record carries the invalid-URL line as infraError', () => {
  const events = [beforeRun([SPEC_A, SPEC_B], { name: 'chrome', version: '159.0.8154.112' }), beforeSpec(SPEC_A), passing(SPEC_A)];
  const record = recordFor('full-cypress', { events, outcome: 'failure', log: CHROME_159_LOG, expected: [SPEC_A, SPEC_B] });
  assert.equal(record.status, STATUS.incomplete);
  assert.match(record.infraError, /\* is not a valid URL/);
  assert.equal(record.firstSpecNotCompleted, SPEC_B);
});

test('readiness diagnostics are read only when the prerequisite did not succeed', () => {
  const recovered = 'curl: (7) Failed to connect to localhost port 3000\ncurl: (7) Failed to connect to localhost port 3000\n';
  const failing = completeRun([afterSpec(SPEC_A, { passed: 1, failed: [['t', 'AssertionError: expected 1 to equal 2']] }), passing(SPEC_B)]);
  const log = '  AssertionError: expected 1 to equal 2\n';
  const recoveredRecord = recordFor('realdb-full', {
    events: failing,
    outcome: 'failure',
    log,
    readinessLog: recovered,
    prerequisiteOutcome: 'success',
    expected: [SPEC_A, SPEC_B]
  });
  assert.equal(recoveredRecord.status, STATUS.failed);
  assert.equal(recoveredRecord.firstFailure.message, 'AssertionError: expected 1 to equal 2');
  assert.equal(recoveredRecord.infraError, null, 'recovered curl lines must not become the infra error');

  const failedReadiness = recordFor('realdb-full', { outcome: 'skipped', readinessLog: recovered, serverLog: 'ready\n', prerequisiteOutcome: 'failure' });
  assert.equal(failedReadiness.status, STATUS.notStarted);
  assert.match(failedReadiness.infraError, /curl: \(7\)/);
});

test('a record downgraded from passed gets the diagnostics of its final status', () => {
  const identity = { workflowSha: REVISION, workflowRef: 'refs/heads/main', expectedRevision: REVISION, testedRevision: REVISION };
  const events = completeRun([passing(SPEC_A), passing(SPEC_B)]);
  const matching = recordFor('full-cypress', { events, outcome: 'success', prerequisiteOutcome: 'failure', log: CHROME_159_LOG, identity });
  assert.equal(matching.status, STATUS.incomplete);
  assert.match(matching.reason, /a prerequisite step ended failure/);
  assert.match(matching.infraError, /\* is not a valid URL/, 'the matching run-log line is the infraError of the incomplete record');
  assert.doesNotMatch(matching.reason, /no diagnostic line matched/);

  const silent = recordFor('full-cypress', { events, outcome: 'success', prerequisiteOutcome: 'failure', log: 'all quiet\n', identity });
  assert.equal(silent.status, STATUS.incomplete);
  assert.equal(silent.infraError, null);
  assert.match(silent.reason, /a prerequisite step ended failure; no diagnostic line matched; last log line: all quiet$/);

  const passed = recordFor('full-cypress', { events, outcome: 'success', prerequisiteOutcome: 'success', log: CHROME_159_LOG, identity });
  assert.equal(passed.status, STATUS.passed, passed.reason);
  assert.equal(passed.infraError, null, 'a record that stays passed carries no infraError');
});

test('the dev-server log is read as its last 40 lines when readiness failed', () => {
  const serverLog = ['Error: outside the tail', ...Array.from({ length: 39 }, (_, index) => `line ${index}`), 'ECONNRESET inside the tail'].join('\n');
  const record = recordFor('realdb-full', { outcome: 'skipped', serverLog, prerequisiteOutcome: 'failure' });
  assert.equal(record.infraError, 'ECONNRESET inside the tail');
});

test('with no diagnostic line the reason says so and gives the last log line, cut to 300 characters', () => {
  const record = recordFor('full-cypress', { events: [beforeRun([SPEC_A])], outcome: 'failure', log: `first\n${'x'.repeat(400)}\n`, expected: [SPEC_A] });
  assert.equal(record.infraError, null);
  assert.match(record.reason, /no diagnostic line matched; last log line: x{300}$/);
});

test('the no-diagnostic reason covers failed and not started records, and readiness logs stay out of a run that got past readiness', () => {
  const failing = completeRun([afterSpec(SPEC_A, { passed: 1, failed: [['t', 'AssertionError: no']] }), passing(SPEC_B)]);
  const failed = recordFor('full-cypress', {
    events: failing,
    outcome: 'failure',
    log: 'AssertionError: no\n  3 passing, 1 failing\n',
    readinessLog: 'readiness line\n',
    prerequisiteOutcome: 'success'
  });
  assert.equal(failed.status, STATUS.failed);
  assert.match(failed.reason, /1 test\(s\) failed; first: t; no diagnostic line matched; last log line: 3 passing, 1 failing$/);
  const notStarted = recordFor('full-cypress', { outcome: 'skipped', readinessLog: 'waiting\n', prerequisiteOutcome: 'failure' });
  assert.equal(notStarted.status, STATUS.notStarted);
  assert.match(notStarted.reason, /a prerequisite step ended failure; no diagnostic line matched; last log line: waiting$/);
});

test('every failed test stays in the record while the rendered section lists the first ten and counts the rest', () => {
  const failures = Array.from({ length: 25 }, (_, index) => [`t${index}`, `AssertionError: no ${index}`]);
  const record = recordFor('full-cypress', { events: completeRun([afterSpec(SPEC_A, { failed: failures }), passing(SPEC_B)]), outcome: 'failure' });
  assert.equal(record.status, STATUS.failed);
  assert.equal(record.failedTests.length, 25);
  const section = renderRecordSection(record);
  assert.match(section, /- Failed tests: 25\n/);
  assert.equal(section.split('\n').filter(line => line.startsWith('  - ')).length, 11, 'ten failures and the +K more line');
  assert.match(section, /  - cypress\/e2e\/a\.cy\.ts: t9\n    - AssertionError: no 9\n/);
  assert.doesNotMatch(section, /AssertionError: no 10\b/);
  assert.match(section, /  - \+15 more in the record JSON/);
});

const STRESS_REPORT = { targets: [{ schema: 's' }], summary: { overall: { count: 10 } }, thresholdFailures: [] };

test('stress: passing, threshold failure, missing report, skipped, and outcome contradictions', () => {
  assert.equal(classifyStress({ report: STRESS_REPORT, outcome: 'success' }).status, STATUS.passed);
  const failed = classifyStress({ report: { ...STRESS_REPORT, thresholdFailures: ['Error rate 9% exceeded 2%.'] }, outcome: 'failure' });
  assert.equal(failed.status, STATUS.failed);
  assert.equal(failed.firstFailure.message, 'Error rate 9% exceeded 2%.');
  assert.equal(classifyStress({ report: null, outcome: 'failure' }).status, STATUS.incomplete);
  assert.equal(classifyStress({ report: null, outcome: 'skipped' }).status, STATUS.notStarted);
  assert.equal(classifyStress({ report: STRESS_REPORT, outcome: 'failure' }).status, STATUS.incomplete);
  assert.equal(classifyStress({ report: { targets: [] }, outcome: 'success' }).status, STATUS.incomplete);
});

test('stress: a successful report with no targets or no requests did no work and is incomplete', () => {
  const noRequests = { ...STRESS_REPORT, summary: { overall: { count: 0 } } };
  for (const report of [{ ...STRESS_REPORT, targets: [] }, noRequests, { ...noRequests, targets: [] }]) {
    const result = classifyStress({ report, outcome: 'success' });
    assert.equal(result.status, STATUS.incomplete);
    assert.match(result.reason, /stress report shows no work/);
  }
});

const vitestAssertions = statuses =>
  statuses.map((status, index) => ({ status, title: `t${index}`, fullName: `t${index}`, failureMessages: status === 'failed' ? ['AssertionError: no'] : [] }));
const vitestFile = statuses => ({ name: '/repo/lib/a.test.ts', assertionResults: vitestAssertions(statuses) });
const VITEST_REPORT = {
  success: true,
  numTotalTests: 3,
  numPassedTests: 3,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  testResults: [vitestFile(['passed', 'passed', 'passed'])]
};

test('coverage: a passing report with a failed step is failed (thresholds or collection)', () => {
  assert.equal(classifyVitest({ report: VITEST_REPORT, outcome: 'success' }).status, STATUS.passed);
  const result = classifyVitest({ report: VITEST_REPORT, outcome: 'failure' });
  assert.equal(result.status, STATUS.failed);
  assert.match(result.reason, /coverage command failed \(thresholds or collection\)/);
});

test('coverage: a failed assertion is the first failure and a missing report is incomplete', () => {
  const report = {
    ...VITEST_REPORT,
    success: false,
    numFailedTests: 1,
    numPassedTests: 2,
    testResults: [
      {
        name: '/repo/lib/a.test.ts',
        assertionResults: [
          { status: 'passed', fullName: 'b works', failureMessages: [] },
          { status: 'passed', fullName: 'c works', failureMessages: [] },
          { status: 'failed', fullName: 'a works', failureMessages: ['AssertionError: no\n  at x'] }
        ]
      }
    ]
  };
  const result = classifyVitest({ report, outcome: 'failure' });
  assert.deepEqual(result.firstFailure, { spec: 'a.test.ts', title: 'a works', message: 'AssertionError: no' });
  assert.equal(classifyVitest({ report: null, outcome: 'failure' }).status, STATUS.incomplete);
});

test('coverage: a vitest report that says it did not succeed is failed even with no failed test and a successful step', () => {
  const result = classifyVitest({ report: { ...VITEST_REPORT, success: false }, outcome: 'success' });
  assert.equal(result.status, STATUS.failed, `success:false with zero failed tests must not pass, got ${result.status}: ${result.reason}`);
  assert.deepEqual(result.failedTests, [], 'no individual failing test is named when the report only says success:false');
});

test('coverage: a vitest report with a malformed testResults entry is incomplete and names the malformed report, never a throw', () => {
  const malformed = {
    'a null file entry': [null],
    'a non-object file entry': [3],
    'assertionResults that is not a list': [{ name: '/repo/a.test.ts', assertionResults: 5 }],
    'a null assertion entry': [{ name: '/repo/a.test.ts', assertionResults: [null] }],
    'a non-object assertion entry': [{ name: '/repo/a.test.ts', assertionResults: ['failed'] }],
    'an array file entry': [[]],
    'an array assertion entry': [{ name: '/repo/a.test.ts', assertionResults: [[]] }]
  };
  for (const [description, testResults] of Object.entries(malformed)) {
    const report = { ...VITEST_REPORT, testResults };
    const result = classifyVitest({ report, outcome: 'success' });
    assert.equal(result.status, STATUS.incomplete, `${description} must make the coverage report incomplete, got ${result.status}: ${result.reason}`);
    assert.match(result.reason, /malformed vitest report/, `${description}: the reason must name the malformed report, got ${result.reason}`);
  }
});

test('coverage record: a malformed testResults entry still writes an incomplete record and exits 0 because coverage is advisory', () => {
  const root = makeDirectory();
  const report = join(root, 'coverage-vitest.json');
  const out = join(root, 'coverage.json');
  writeFileSync(report, JSON.stringify({ ...VITEST_REPORT, testResults: [null] }));
  const exitCode = main(['record', '--label', 'coverage', '--outcome', 'success', '--vitest-json', report, '--out', out], {
    cwd: root,
    env: {},
    stdout: () => {}
  });
  assert.equal(exitCode, 0, 'an advisory label exits 0 even when its report is malformed');
  const record = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(record.status, STATUS.incomplete, `the record must say incomplete, got ${record.status}: ${record.reason}`);
  assert.match(record.reason, /malformed vitest report/, 'the record must keep the specific malformed-report diagnostic');
});

test('markdown values drop backticks, flatten newlines, escape pipes and are cut to 200 characters', () => {
  assert.equal(escapeMarkdown('a | b `c`\nd'), 'a \\| b c d');
  assert.equal(escapeMarkdown('y'.repeat(250)).length, 200);
  assert.equal(escapeMarkdown(undefined), '');
});

function fullRecord(label, overrides = {}) {
  const { kind } = LABELS[label];
  const cypress = kind === 'cypress';
  const presetSpecs = cypress ? LABELS[label].expectedSpecs(FRONTEND_ROOT) : [];
  return {
    label,
    kind,
    status: STATUS.passed,
    reason: 'ok',
    runOutcome: 'success',
    prerequisiteOutcome: 'success',
    workflowSha: REVISION,
    workflowRef: 'refs/heads/main',
    expectedRevision: REVISION,
    testedRevision: REVISION,
    browser: cypress ? { name: 'chrome', version: '157.0.7' } : null,
    cypressVersion: cypress ? '14.5.4' : null,
    expectedSpecs: presetSpecs,
    completedSpecs: [...presetSpecs].reverse(),
    firstSpecNotCompleted: null,
    tests: { total: kind === 'stress' ? 0 : 4, passed: kind === 'stress' ? 0 : 4, failed: 0, pending: 0, skipped: 0 },
    failedTests: [],
    firstFailure: null,
    infraError: null,
    ...overrides
  };
}
function writeRecord(directory, label, overrides = {}, artifact = `nightly-evidence-${label}`) {
  const record = fullRecord(label, overrides);
  mkdirSync(join(directory, artifact), { recursive: true });
  writeFileSync(join(directory, artifact, `${label}.json`), JSON.stringify(record));
  return record;
}
const allPassedNeeds = Object.fromEntries(['full-cypress', 'realdb-full', 'component', 'stress', 'coverage'].map(job => [job, { result: 'success' }]));
const summaryOf = (directory, needs = allPassedNeeds, extra = {}) =>
  summarize({ recordsDir: directory, needs, expectedRevision: REVISION, root: FRONTEND_ROOT, ...extra });
function directoryWithAllRecords() {
  const directory = makeDirectory();
  for (const label of Object.keys(LABELS)) writeRecord(directory, label);
  return directory;
}

test('summarize: all required labels passed and their jobs succeeded exits 0', () => {
  const result = summaryOf(directoryWithAllRecords());
  assert.equal(result.exitCode, 0, result.markdown);
  assert.match(result.markdown, /every required job passed/);
});

test('summarize: a missing record is incomplete (not started when the job was skipped) and exits 1', () => {
  const directory = directoryWithAllRecords();
  rmSync(join(directory, 'nightly-evidence-stress'), { recursive: true });
  rmSync(join(directory, 'nightly-evidence-realdb-full'), { recursive: true });
  const result = summaryOf(directory, { ...allPassedNeeds, stress: { result: 'failure' }, 'realdb-full': { result: 'skipped' } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.rows.find(row => row.label === 'stress').status, STATUS.incomplete);
  assert.equal(result.rows.find(row => row.label === 'realdb-full').status, STATUS.notStarted);
});

test('summarize: a green record cannot hide a failed job', () => {
  const result = summaryOf(directoryWithAllRecords(), { ...allPassedNeeds, component: { result: 'failure' } });
  assert.equal(result.exitCode, 1);
  assert.match(result.markdown, /record passed but job failure/);
});

test('summarize: an empty resolver sha fails and says nothing was tested', () => {
  const result = summarize({ recordsDir: directoryWithAllRecords(), needs: allPassedNeeds, expectedRevision: '' });
  assert.equal(result.exitCode, 1);
  assert.match(result.markdown, /Revision not resolved; nothing tested\./);
});

test('summarize: a failed coverage record is advisory and does not fail the run', () => {
  const directory = directoryWithAllRecords();
  writeRecord(directory, 'coverage', { status: STATUS.failed, reason: 'coverage command failed (thresholds or collection)' });
  const result = summaryOf(directory, { ...allPassedNeeds, coverage: { result: 'failure' } });
  assert.equal(result.exitCode, 0, result.markdown);
  assert.match(result.markdown, /advisory/);
});

test('summarize: identity mismatch, malformed JSON and unknown files are not trusted', () => {
  const directory = directoryWithAllRecords();
  writeRecord(directory, 'component', { label: 'component-responsive' });
  writeFileSync(join(directory, 'nightly-evidence-stress', 'stress.json'), '{not json');
  writeFileSync(join(directory, 'nightly-evidence-stress', 'mystery.json'), '{}');
  const result = summaryOf(directory);
  assert.equal(result.exitCode, 1);
  assert.match(result.rows.find(row => row.label === 'component').detail, /record identity mismatch/);
  assert.equal(result.rows.find(row => row.label === 'stress').status, STATUS.incomplete);
  assert.match(result.markdown, /Unexpected record file: nightly-evidence-stress\/mystery\.json/);
});

test('summarize: two records for one label are incomplete, not merged', () => {
  const directory = directoryWithAllRecords();
  writeRecord(directory, 'full-cypress', {}, 'nightly-evidence-full-cypress-again');
  const result = summaryOf(directory);
  const row = result.rows.find(entry => entry.label === 'full-cypress');
  assert.equal(result.exitCode, 1);
  assert.equal(row.status, STATUS.incomplete);
  assert.match(
    row.detail,
    /duplicate evidence records: nightly-evidence-full-cypress\/full-cypress\.json, nightly-evidence-full-cypress-again\/full-cypress\.json/
  );
});

test('summarize: a file named like an inherited object property, or a file outside an artifact folder, is unexpected', () => {
  const directory = directoryWithAllRecords();
  writeFileSync(join(directory, 'nightly-evidence-stress', 'constructor.json'), '{}');
  writeFileSync(join(directory, 'loose.json'), '{}');
  const result = summaryOf(directory);
  assert.equal(result.exitCode, 1);
  assert.match(result.markdown, /Unexpected record file: nightly-evidence-stress\/constructor\.json/);
  assert.match(result.markdown, /Unexpected record file: loose\.json/);
});

test('summarize: a record with a missing or malformed field is not accepted', () => {
  const cases = [
    ['no workflowSha', 'full-cypress', { workflowSha: undefined }, /workflowSha is missing/],
    ['no runOutcome', 'full-cypress', { runOutcome: undefined }, /runOutcome/],
    ['no failedTests', 'full-cypress', { failedTests: undefined }, /failedTests is missing/],
    ['an unknown status', 'full-cypress', { status: 'green' }, /status "green" is not known/],
    ['Cypress fields on a vitest record', 'coverage', { cypressVersion: '14.5.4' }, /carries Cypress fields/]
  ];
  for (const [name, label, overrides, pattern] of cases) {
    const directory = directoryWithAllRecords();
    writeRecord(directory, label, overrides);
    const row = summaryOf(directory).rows.find(entry => entry.label === label);
    assert.equal(row.status, STATUS.incomplete, name);
    assert.equal(row.ok, false, name);
    assert.match(row.detail, pattern, name);
  }
});

test('summarize: a record is passed only when every positive invariant holds, otherwise it is incomplete with the first failed one', () => {
  const baseline = summaryOf(directoryWithAllRecords());
  assert.equal(baseline.exitCode, 0, baseline.markdown);
  assert.equal(baseline.rows.find(row => row.label === 'full-cypress').status, STATUS.passed, 'the baseline record stays passed');
  const counts = (passed, others = {}) => ({ total: 4, passed, failed: 0, pending: 0, skipped: 0, ...others });
  const failure = { spec: SPEC_A, title: 't', message: 'm' };
  const notResolved = /not both the resolved revision/;
  const notProjectRelative = /not a project-relative spec path/;
  const presetSpecs = LABELS['full-cypress'].expectedSpecs(FRONTEND_ROOT);
  const cases = [
    ['a failed run step', 'full-cypress', { runOutcome: 'failure' }, /the run step ended failure, not success/],
    ['a failed prerequisite', 'full-cypress', { prerequisiteOutcome: 'failure' }, /a prerequisite step ended failure/],
    ['a stale tested revision', 'full-cypress', { testedRevision: 'f'.repeat(40) }, notResolved],
    ['an expected revision different from the tested one', 'full-cypress', { expectedRevision: 'e'.repeat(40) }, notResolved],
    ['an empty tested revision', 'full-cypress', { testedRevision: '' }, notResolved],
    ['an empty workflow sha', 'full-cypress', { workflowSha: '' }, /workflowSha and workflowRef must be non-empty/],
    ['an empty workflow ref', 'full-cypress', { workflowRef: '' }, /workflowSha and workflowRef must be non-empty/],
    ['zero tests', 'full-cypress', { tests: counts(0, { total: 0 }) }, /zero tests/],
    ['counts that do not add up', 'full-cypress', { tests: counts(2) }, /inconsistent test counts/],
    ['a failed test in the counts', 'full-cypress', { tests: counts(3, { failed: 1 }) }, /inconsistent test counts/],
    ['every test skipped', 'full-cypress', { tests: counts(0, { skipped: 4 }) }, /pending or skipped/],
    ['a pending test', 'full-cypress', { tests: counts(3, { pending: 1 }) }, /pending or skipped/],
    ['an empty browser name', 'full-cypress', { browser: { name: '', version: '157.0.7' } }, /browser\.name and browser\.version/],
    ['no browser', 'full-cypress', { browser: null }, /browser\.name and browser\.version/],
    ['an empty cypressVersion', 'full-cypress', { cypressVersion: '' }, /needs cypressVersion/],
    ['no cypressVersion', 'full-cypress', { cypressVersion: null }, /needs cypressVersion/],
    ['a listed failed test', 'full-cypress', { failedTests: [failure] }, /lists failed tests/],
    ['a first failure', 'full-cypress', { firstFailure: failure }, /lists failed tests/],
    ['no expected specs', 'full-cypress', { expectedSpecs: [], completedSpecs: [] }, /non-empty expectedSpecs/],
    ['completed specs different from expected', 'full-cypress', { completedSpecs: [SPEC_A] }, /not the same set/],
    [
      'duplicate expected paths hiding an unequal completed list',
      'full-cypress',
      { expectedSpecs: [SPEC_A, SPEC_A, SPEC_B], completedSpecs: [SPEC_A, SPEC_B, SPEC_B] },
      /expectedSpecs lists cypress\/e2e\/a\.cy\.ts more than once/
    ],
    [
      'a completed list that differs from the expected list in one member',
      'full-cypress',
      { completedSpecs: [...presetSpecs.slice(0, -1), 'cypress/e2e/unrelated-spec.cy.ts'] },
      /not the same set/
    ],
    ['duplicates in both lists', 'full-cypress', { expectedSpecs: [SPEC_A, SPEC_A], completedSpecs: [SPEC_A, SPEC_A] }, /more than once/],
    [
      'a duplicate that only differs by separator',
      'full-cypress',
      { expectedSpecs: [SPEC_A, 'cypress\\e2e\\a.cy.ts'], completedSpecs: [SPEC_A, SPEC_B] },
      /more than once/
    ],
    [
      'an absolute path in both lists',
      'full-cypress',
      { expectedSpecs: ['/abs/a.cy.ts', SPEC_B], completedSpecs: ['/abs/a.cy.ts', SPEC_B] },
      notProjectRelative
    ],
    ['a parent-directory path in the completed list', 'full-cypress', { completedSpecs: ['../a.cy.ts', SPEC_B] }, notProjectRelative],
    ['an empty path', 'full-cypress', { expectedSpecs: ['', SPEC_B], completedSpecs: ['', SPEC_B] }, notProjectRelative],
    ['a stress run with the wrong revision', 'stress', { testedRevision: 'f'.repeat(40) }, notResolved],
    ['a stress run whose step failed', 'stress', { runOutcome: 'failure' }, /the run step ended failure, not success/],
    ['a stress record with failed counts', 'stress', { tests: counts(0, { total: 1, failed: 1 }) }, /inconsistent test counts/],
    ['a coverage run with zero tests', 'coverage', { tests: counts(0, { total: 0 }) }, /zero tests/],
    ['a coverage run with a failed step', 'coverage', { runOutcome: 'failure' }, /the run step ended failure, not success/]
  ];
  for (const [name, label, overrides, pattern] of cases) {
    const directory = directoryWithAllRecords();
    writeRecord(directory, label, overrides);
    const result = summaryOf(directory);
    const row = result.rows.find(entry => entry.label === label);
    assert.equal(row.status, STATUS.incomplete, name);
    assert.equal(row.ok, false, name);
    assert.match(row.detail, pattern, name);
    assert.equal(result.exitCode, LABELS[label].required ? 1 : 0, name);
  }
});

test('record never writes a passed record that summarize would reject', () => {
  const root = makeDirectory();
  const evidence = join(root, 'e.ndjson');
  const presetSpecs = LABELS['full-cypress'].expectedSpecs();
  writeFileSync(
    evidence,
    completeRun(presetSpecs.map(passing))
      .map(event => JSON.stringify(event))
      .join('\n')
  );
  const identity = { workflowSha: REVISION, workflowRef: 'refs/heads/main', expectedRevision: REVISION, testedRevision: REVISION };
  const options = { label: 'full-cypress', outcome: 'success', evidence, expected: [] };
  const good = buildRecord({ ...options, ...identity }, { root: FRONTEND_ROOT });
  assert.equal(good.status, STATUS.passed, good.reason);
  const directory = directoryWithAllRecords();
  mkdirSync(join(directory, 'nightly-evidence-full-cypress'), { recursive: true });
  writeFileSync(join(directory, 'nightly-evidence-full-cypress', 'full-cypress.json'), JSON.stringify(good));
  assert.equal(summaryOf(directory).rows.find(row => row.label === 'full-cypress').status, STATUS.passed, 'summarize accepts what record wrote');

  const cases = [
    ['no revision', { expectedRevision: undefined, testedRevision: undefined }, /not both the resolved revision/],
    ['no workflow sha', { workflowSha: undefined }, /workflowSha and workflowRef must be non-empty/],
    ['no workflow ref', { workflowRef: '' }, /workflowSha and workflowRef must be non-empty/],
    ['a prerequisite that failed while the evidence is complete', { prerequisiteOutcome: 'failure' }, /a prerequisite step ended failure/]
  ];
  for (const [name, overrides, pattern] of cases) {
    const record = buildRecord({ ...options, ...identity, ...overrides }, { root: FRONTEND_ROOT });
    assert.equal(record.status, STATUS.incomplete, name);
    assert.match(record.reason, pattern, name);
  }
});

test('summarize: a pipe in a test title cannot break the table', () => {
  const directory = directoryWithAllRecords();
  writeRecord(directory, 'full-cypress', {
    status: STATUS.failed,
    firstFailure: { spec: SPEC_A, title: 'a | b', message: 'AssertionError: x | y' }
  });
  const markdown = summaryOf(directory).markdown;
  const row = markdown.split('\n').find(line => line.startsWith('| full-cypress'));
  assert.equal(row.replaceAll('\\|', '').split('|').length, 10, 'eight columns, so nine separators plus the trailing empty cell');
});

const HOSTILE_TITLE = 'bad\r# Injected Heading\r\n| x | y |\r[x](http://e) <img src=x onerror=alert(1)> **b** _i_ ![p](u) ~~s~~ &amp; \\';
const HOSTILE_MESSAGE = 'AssertionError: expected\r# Heading\r\nmore [click me](http://evil.example/x) <b>bold</b> **b** | cell';
const ANY_LINE_BREAK = /\r\n|\r|\n/;
const ACTIVE_MARKDOWN = /[[\]<>*_!~&#]/;

function hostileFullCypressRecord(directory) {
  const record = recordFor('full-cypress', {
    events: completeRun([afterSpec(SPEC_A, { failed: [[HOSTILE_TITLE, HOSTILE_MESSAGE]] }), passing(SPEC_B)]),
    outcome: 'failure'
  });
  mkdirSync(join(directory, 'nightly-evidence-full-cypress'), { recursive: true });
  writeFileSync(join(directory, 'nightly-evidence-full-cypress', 'full-cypress.json'), JSON.stringify(record));
  return record;
}

test('rendered report: hostile failure text stays inside its table row and list items and renders as literal text, while the record keeps the raw text', () => {
  const directory = directoryWithAllRecords();
  const record = hostileFullCypressRecord(directory);
  assert.equal(record.status, STATUS.failed, `the hostile run must record as failed, got ${record.status}: ${record.reason}`);
  assert.equal(record.failedTests[0].title, HOSTILE_TITLE, 'the record JSON keeps the title exactly as the researcher wrote it');
  assert.equal(record.failedTests[0].message, HOSTILE_MESSAGE, 'the record JSON keeps the message exactly as the researcher wrote it');

  const { markdown } = summaryOf(directory, { ...allPassedNeeds, 'full-cypress': { result: 'failure' } });
  const lines = markdown.split(ANY_LINE_BREAK);
  for (const label of Object.keys(LABELS)) {
    const rows = lines.filter(line => line.startsWith(`| ${label} |`));
    assert.equal(rows.length, 1, `the ${label} row must be present once and on its own line, found ${rows.length}`);
    assert.equal(rows[0].replaceAll('\\|', '').split('|').length, 10, `the ${label} row must keep its eight cells`);
  }
  const headings = lines.filter(line => line.startsWith('#'));
  assert.deepEqual(
    headings,
    ['## Nightly regression report', '### full-cypress: failed'],
    "only the report's own headings may start a line; failure text must not add one"
  );
  const untrusted = lines.filter(line => /Injected|evil\.example|Heading/.test(line));
  assert.ok(untrusted.length >= 3, 'the hostile text must reach the row, the reason and the failure list');
  for (const line of untrusted) {
    assert.doesNotMatch(
      line.replace(/\\[\s\S]/g, ''),
      ACTIVE_MARKDOWN,
      `every Markdown or HTML character in failure text must be backslash-escaped so it renders literally: ${line}`
    );
  }
});

test('escapeMarkdown: every line ending becomes one space and the Markdown-active characters are escaped, cut before escaping', () => {
  assert.equal(escapeMarkdown('a\rb\r\nc\nd'), 'a b c d', 'a bare CR, CRLF and LF each become one space');
  assert.equal(
    escapeMarkdown('[x](u) <i> *b* _i_ # ! \\ |'),
    '\\[x\\](u) \\<i\\> \\*b\\* \\_i\\_ \\# \\! \\\\ \\|',
    'each active character is escaped by one backslash'
  );
  const cutAtBackslash = escapeMarkdown(`${'y'.repeat(199)}\\z`);
  assert.equal(
    cutAtBackslash,
    `${'y'.repeat(199)}\\\\`,
    'the 200-character cut happens before escaping, so a cut backslash is a whole escaped backslash, never a dangling one'
  );
});

function runCli(args, { cwd = FRONTEND_ROOT, env = {} } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
}

test('record CLI: writes <label>.json, appends to the step summary, exits 1 unless passed and 0 for an advisory label', () => {
  const root = makeDirectory();
  const summaryFile = join(root, 'summary.md');
  const out = join(root, 'out', 'stress.json');
  const report = join(root, 'stress-report.json');
  writeFileSync(report, JSON.stringify({ ...STRESS_REPORT, thresholdFailures: ['p95 too high'] }));
  const failed = runCli(['record', '--label', 'stress', '--outcome', 'failure', '--stress-report', report, '--out', out], {
    env: { GITHUB_STEP_SUMMARY: summaryFile }
  });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).status, STATUS.failed);
  assert.match(readFileSync(summaryFile, 'utf8'), /### stress: failed/);

  const coverage = runCli([
    'record',
    '--label',
    'coverage',
    '--outcome',
    'failure',
    '--vitest-json',
    join(root, 'missing.json'),
    '--out',
    join(root, 'coverage.json')
  ]);
  assert.equal(coverage.status, 0, 'advisory label exits 0 even when not passed');
  assert.equal(JSON.parse(readFileSync(join(root, 'coverage.json'), 'utf8')).status, STATUS.incomplete);
});

test('record CLI: usage errors exit 2 and write nothing', () => {
  const root = makeDirectory();
  const out = join(root, 'full-cypress.json');
  const cases = [
    ['record', '--label', 'nope', '--outcome', 'success', '--out', out],
    ['record', '--label', 'full-cypress', '--outcome', 'green', '--evidence', 'x', '--out', out],
    ['record', '--label', 'full-cypress', '--outcome', 'success', '--evidence', 'x', '--out', join(root, 'other.json')],
    ['record', '--label', 'full-cypress', '--outcome', 'success', '--out', out],
    ['record', '--label', 'stress', '--outcome', 'success', '--stress-report', 'x', '--expected', 'y', '--out', join(root, 'stress.json')],
    ['record', '--label', 'full-cypress', '--bogus', 'x'],
    ['record', '--label', 'constructor', '--outcome', 'success', '--evidence', 'x', '--out', join(root, 'constructor.json')],
    ['record', '--label', 'stress', '--outcome', '--out', join(root, 'stress.json')],
    ['frobnicate']
  ];
  for (const args of cases) {
    const result = runCli(args);
    assert.equal(result.status, 2, `${args.join(' ')} should be a usage error: ${result.stderr}`);
  }
  assert.equal(existsSync(out), false);
});

test('summarize CLI: exits 0 for a green night and 1 for an empty revision', () => {
  const root = makeDirectory();
  const needs = join(root, 'needs.json');
  writeFileSync(needs, JSON.stringify(allPassedNeeds));
  const records = join(root, 'records');
  mkdirSync(records);
  for (const label of Object.keys(LABELS)) writeRecord(records, label);
  assert.equal(runCli(['summarize', '--records', records, '--needs', needs, '--expected-revision', REVISION, '--workflow-blob', 'same']).status, 0);
  assert.equal(runCli(['summarize', '--records', records, '--needs', needs, '--expected-revision', '']).status, 1);
  assert.equal(runCli(['summarize', '--records', records, '--needs', needs, '--expected-revision', REVISION, '--workflow-blob', 'maybe']).status, 2);
});

test('summarize CLI: appends the summary table to GITHUB_STEP_SUMMARY and keeps what was already there', () => {
  const root = makeDirectory();
  const needs = join(root, 'needs.json');
  writeFileSync(needs, JSON.stringify(allPassedNeeds));
  const records = join(root, 'records');
  mkdirSync(records);
  for (const label of Object.keys(LABELS)) writeRecord(records, label);
  const summaryFile = join(root, 'summary.md');
  const earlier = '### an earlier job step\n';
  writeFileSync(summaryFile, earlier);
  const result = runCli(['summarize', '--records', records, '--needs', needs, '--expected-revision', REVISION, '--workflow-blob', 'same'], {
    env: { GITHUB_STEP_SUMMARY: summaryFile }
  });
  assert.equal(result.status, 0, result.stderr);
  const written = readFileSync(summaryFile, 'utf8');
  assert.ok(written.startsWith(earlier), 'content already in the step summary is kept, so summarize appends rather than overwrites');
  assert.match(written, /\| Label \| Kind \| Job \| Status \|/, 'the step summary gets the summary table');
  assert.match(written, /Result: every required job passed\./, 'the step summary gets the verdict line');
  assert.equal(written.slice(earlier.length), result.stdout, 'the step summary gets exactly the Markdown printed to stdout');
});

test('summarize CLI: a --needs file that cannot be read is a usage error (exit 2) that names --needs', () => {
  const root = makeDirectory();
  const records = join(root, 'records');
  mkdirSync(records);
  const result = runCli(['summarize', '--records', records, '--needs', join(root, 'no-such-needs.json'), '--expected-revision', REVISION]);
  assert.equal(result.status, 2, `an unreadable --needs file should exit 2 like any usage error, got ${result.status}: ${result.stderr}`);
  assert.match(result.stderr, /--needs must be a readable JSON file/, 'stderr says which flag was wrong');
  assert.equal(result.stdout, '', 'no summary is printed when the inputs cannot be read');
});

test('main returns the exit code instead of exiting', () => {
  let stderr = '';
  assert.equal(main(['record'], { stderr: text => (stderr += text) }), 2);
  assert.match(stderr, /--label is required/);
});

test('run evidence: events written by the plugin parse and classify as passed', () => {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const spec = { relative: SPEC_A };
  fake.handlers['before:run']({ browser: { name: 'chrome', version: '157.0.7' }, cypressVersion: '14.5.4', specs: [spec] });
  fake.handlers['before:spec'](spec);
  fake.handlers['after:spec'](spec, {
    stats: { tests: 1, passes: 1, failures: 0, pending: 0, skipped: 0 },
    tests: [{ title: ['Suite', 'one'], state: 'passed', displayError: null }],
    error: null
  });
  fake.handlers['after:run']({
    totalTests: 1,
    totalPassed: 1,
    totalFailed: 0,
    totalPending: 0,
    totalSkipped: 0,
    browserName: 'chrome',
    browserVersion: '157.0.7',
    cypressVersion: '14.5.4',
    runs: [{}]
  });
  const parsed = parseEvidence(readFileSync(fake.file, 'utf8'));
  assert.deepEqual(parsed.problems, []);
  assert.equal(classifyCypress({ ...parsed, expectedSpecs: [SPEC_A], outcome: 'success' }).status, STATUS.passed);
});

function recordFromPluginRun(beforeRunDetails, afterRunBrowser = { browserName: 'chrome', browserVersion: '157.0.7' }) {
  const fake = fakeCypress(makeDirectory());
  registerRunEvidence(fake.on, fake.file);
  const spec = { relative: SPEC_A };
  fake.handlers['before:run']({ ...beforeRunDetails, cypressVersion: '14.5.4', specs: [spec] });
  fake.handlers['before:spec'](spec);
  fake.handlers['after:spec'](spec, {
    stats: { tests: 1, passes: 1, failures: 0, pending: 0, skipped: 0 },
    tests: [{ title: ['Suite', 'one'], state: 'passed', displayError: null }],
    error: null
  });
  fake.handlers['after:run']({
    totalTests: 1,
    totalPassed: 1,
    totalFailed: 0,
    totalPending: 0,
    totalSkipped: 0,
    ...afterRunBrowser,
    cypressVersion: '14.5.4',
    runs: [{}]
  });
  return buildRecord(
    {
      label: 'full-cypress',
      outcome: 'success',
      evidence: fake.file,
      expected: [SPEC_A],
      workflowSha: REVISION,
      workflowRef: 'refs/heads/main',
      expectedRevision: REVISION,
      testedRevision: REVISION
    },
    { root: FRONTEND_ROOT }
  );
}

test('browser identity: a run no event names a browser for is incomplete, never a passed record with browser unknown', () => {
  const cases = {
    'no browser at all': {},
    'a browser with a name and no version': { browser: { name: 'chrome' } },
    'a browser with a version and no name': { browser: { version: '157.0.7' } }
  };
  const unresolvedAfterRun = { browserName: 'unknown', browserVersion: 'unknown' };
  for (const [description, details] of Object.entries(cases)) {
    const record = recordFromPluginRun(details, unresolvedAfterRun);
    assert.equal(
      record.status,
      STATUS.incomplete,
      `${description}: the plugin writes the placeholder unknown and after:run names no browser either, so the record must not pass; got ${record.status} with browser ${JSON.stringify(record.browser)}`
    );
    assert.match(
      record.reason,
      /browser\.name and browser\.version/,
      `${description}: the reason must name the missing browser identity, got ${record.reason}`
    );
    const resolved = recordFromPluginRun(details);
    assert.equal(
      resolved.status,
      STATUS.passed,
      `${description}: after:run names chrome 157.0.7, which resolves the identity before:run could not give; got ${resolved.status}: ${resolved.reason}`
    );
    assert.deepEqual(resolved.browser, { name: 'chrome', version: '157.0.7' }, `${description}: the record takes the after:run identity`);
  }
  const named = recordFromPluginRun({ browser: { name: 'chrome', version: '157.0.7' } });
  assert.equal(named.status, STATUS.passed, `a named browser with a version still passes, got ${named.status}: ${named.reason}`);
});

test('browser identity: summarize does not accept a passed Cypress record whose browser is the unknown placeholder', () => {
  const cases = {
    'unknown name and version': { name: 'unknown', version: 'unknown' },
    'unknown version': { name: 'chrome', version: 'unknown' },
    'unknown name': { name: 'unknown', version: '157.0.7' }
  };
  for (const [description, browser] of Object.entries(cases)) {
    const directory = directoryWithAllRecords();
    writeRecord(directory, 'full-cypress', { browser });
    const result = summaryOf(directory);
    const row = result.rows.find(entry => entry.label === 'full-cypress');
    assert.equal(row.status, STATUS.incomplete, `${description}: a passed record without a real browser must be incomplete, got ${row.status}`);
    assert.match(row.detail, /browser\.name and browser\.version/, `${description}: the detail must name the browser identity, got ${row.detail}`);
    assert.equal(result.exitCode, 1, `${description}: the night is not green`);
  }
});

// The events of the live check-4b run: Chrome for Testing 157.0.8103.78, two specs, 41 tests.
const LIVE_CHROME_157_NDJSON = [
  '{"at":"2026-12-21T22:33:23.252Z","event":"before:run","browser":{"name":"chrome-for-testing","version":"157.0.8103.78"},"cypressVersion":"14.5.4","specs":["cypress/e2e/a11y-responsive.cy.ts","cypress/e2e/accessibility-audit.cy.ts"]}',
  '{"at":"2026-12-21T22:33:24.313Z","event":"before:spec","spec":"cypress/e2e/a11y-responsive.cy.ts"}',
  '{"at":"2026-12-21T22:33:35.456Z","event":"after:spec","spec":"cypress/e2e/a11y-responsive.cy.ts","stats":{"tests":2,"passes":2,"failures":0,"pending":0,"skipped":0},"states":{"total":2,"passed":2,"failed":0,"pending":0,"skipped":0},"failedTests":[],"error":null}',
  '{"at":"2026-12-21T22:33:35.908Z","event":"before:spec","spec":"cypress/e2e/accessibility-audit.cy.ts"}',
  '{"at":"2026-12-21T22:34:02.101Z","event":"after:spec","spec":"cypress/e2e/accessibility-audit.cy.ts","stats":{"tests":39,"passes":39,"failures":0,"pending":0,"skipped":0},"states":{"total":39,"passed":39,"failed":0,"pending":0,"skipped":0},"failedTests":[],"error":null}',
  '{"at":"2026-12-21T22:34:02.105Z","event":"after:run","totalTests":41,"totalPassed":41,"totalFailed":0,"totalPending":0,"totalSkipped":0,"browserName":"chrome-for-testing","browserVersion":"157.0.8103.78","cypressVersion":"14.5.4","runCount":2}'
];

function classifyLiveChrome157({ before = {}, after = {} } = {}) {
  const lines = LIVE_CHROME_157_NDJSON.map(line => JSON.parse(line));
  lines[0] = { ...lines[0], ...(before.browser === undefined ? {} : { browser: before.browser }) };
  lines[5] = { ...lines[5], ...after };
  const { events, problems } = parseEvidence(lines.map(line => JSON.stringify(line)).join('\n'));
  return classifyCypress({ events, problems, expectedSpecs: lines[0].specs, outcome: 'success' });
}

test('browser identity: the live Chrome for Testing 157 run, with its two events agreeing, is passed with that browser', () => {
  const result = classifyLiveChrome157();
  assert.equal(result.status, STATUS.passed, `before:run and after:run agree, got ${result.status}: ${result.reason}`);
  assert.deepEqual(result.browser, { name: 'chrome-for-testing', version: '157.0.8103.78' }, 'the record carries the browser both events named');
});

test('browser identity: an after:run that names another browser or version than before:run is incomplete and the reason names both identities', () => {
  const cases = {
    'another browser and version': { browserName: 'electron', browserVersion: '130.0.6723.137' },
    'the same name and another version': { browserVersion: '130.0.6723.137' },
    'another name and the same version': { browserName: 'electron' }
  };
  for (const [description, after] of Object.entries(cases)) {
    const result = classifyLiveChrome157({ after });
    assert.equal(
      result.status,
      STATUS.incomplete,
      `${description}: the run cannot be both chrome-for-testing 157.0.8103.78 and what after:run says, so it must not pass; got ${result.status}: ${result.reason}`
    );
    assert.match(result.reason, /chrome-for-testing 157\.0\.8103\.78/, `${description}: the reason must name the before:run identity, got ${result.reason}`);
    assert.match(
      result.reason,
      new RegExp(`${after.browserName ?? 'chrome-for-testing'} ${(after.browserVersion ?? '157.0.8103.78').replaceAll('.', '\\.')}`),
      `${description}: the reason must name the after:run identity, got ${result.reason}`
    );
  }
});

test('browser identity: an unresolved before:run browser takes the real after:run identity, and no real identity at all stays unresolved', () => {
  const unresolved = { name: 'unknown', version: 'unknown' };
  const fromAfter = classifyLiveChrome157({ before: { browser: unresolved } });
  assert.equal(fromAfter.status, STATUS.passed, `after:run names the browser, got ${fromAfter.status}: ${fromAfter.reason}`);
  assert.deepEqual(fromAfter.browser, { name: 'chrome-for-testing', version: '157.0.8103.78' }, 'the record takes the browser from after:run');
  const partial = classifyLiveChrome157({ before: { browser: { name: 'chrome-for-testing', version: 'unknown' } } });
  assert.deepEqual(
    partial.browser,
    { name: 'chrome-for-testing', version: '157.0.8103.78' },
    'a before:run with only a name is unresolved, so after:run supplies both'
  );
  const neither = classifyLiveChrome157({ before: { browser: unresolved }, after: { browserName: 'unknown', browserVersion: 'unknown' } });
  assert.deepEqual(neither.browser, unresolved, 'with no real identity the placeholder is kept');
  const unresolvedAfter = classifyLiveChrome157({ after: { browserName: 'unknown', browserVersion: 'unknown' } });
  assert.equal(
    unresolvedAfter.status,
    STATUS.passed,
    `an after:run that names no browser cannot contradict before:run, got ${unresolvedAfter.status}: ${unresolvedAfter.reason}`
  );
});

test('browser identity: a passed record with no real identity in either event is not passed once recorded', () => {
  const root = makeDirectory();
  const evidence = join(root, 'full-cypress.ndjson');
  const lines = LIVE_CHROME_157_NDJSON.map(line => JSON.parse(line));
  lines[0].browser = { name: 'unknown', version: 'unknown' };
  lines[5].browserName = 'unknown';
  lines[5].browserVersion = 'unknown';
  writeFileSync(evidence, lines.map(line => JSON.stringify(line)).join('\n'));
  const record = buildRecord(
    {
      label: 'full-cypress',
      outcome: 'success',
      evidence,
      expected: lines[0].specs,
      workflowSha: REVISION,
      workflowRef: 'refs/heads/main',
      expectedRevision: REVISION,
      testedRevision: REVISION
    },
    { root: FRONTEND_ROOT }
  );
  assert.equal(record.status, STATUS.incomplete, `neither event names a browser, got ${record.status}: ${record.reason}`);
  assert.match(record.reason, /browser\.name and browser\.version/, `the reason must name the browser identity, got ${record.reason}`);
});

// A vitest 3.2.4 JSON report for two passing tests, one it.skip and one it.todo.
const REAL_SHAPED_VITEST_REPORT = {
  success: true,
  numTotalTests: 4,
  numPassedTests: 2,
  numFailedTests: 0,
  numPendingTests: 1,
  numTodoTests: 1,
  testResults: [
    {
      name: '/repo/lib/toy.test.ts',
      assertionResults: [
        { status: 'passed', title: 'passes', fullName: 'passes', failureMessages: [] },
        { status: 'passed', title: 'passes2', fullName: 'passes2', failureMessages: [] },
        { status: 'skipped', title: 'skipped', fullName: 'skipped', failureMessages: [] },
        { status: 'todo', title: 'todoed', fullName: 'todoed', failureMessages: [] }
      ]
    }
  ]
};

test('coverage: an it.skip is skipped and an it.todo is pending, and the reason gives the real counts', () => {
  const result = classifyVitest({ report: REAL_SHAPED_VITEST_REPORT, outcome: 'success' });
  assert.equal(result.status, STATUS.passed, `skipped and todo vitest tests do not fail the advisory coverage run, got ${result.status}: ${result.reason}`);
  assert.deepEqual(
    result.tests,
    { total: 4, passed: 2, failed: 0, pending: 1, skipped: 1 },
    'the report says passed, passed, skipped, todo: the explicit skip is skipped and only the todo is pending'
  );
  assert.doesNotMatch(result.reason, /^4 tests passed/, `2 of 4 tests passed; the reason must not say all 4 did, got ${result.reason}`);
  assert.match(result.reason, /2 of 4 tests passed; 1 skipped; 1 pending/, `the reason must give the real counts, got ${result.reason}`);
  assert.equal(
    classifyVitest({ report: VITEST_REPORT, outcome: 'success' }).reason,
    '3 tests passed',
    'a run with nothing skipped or pending keeps the plain reason'
  );
});

const NON_SYMMETRIC_STATUSES = ['passed', 'passed', 'passed', 'skipped', 'skipped', 'skipped', 'todo'];
const NON_SYMMETRIC_REPORT = {
  success: true,
  numTotalTests: 7,
  numPassedTests: 3,
  numFailedTests: 0,
  numPendingTests: 3,
  numTodoTests: 1,
  testResults: [vitestFile(NON_SYMMETRIC_STATUSES)]
};

test('coverage: three skipped and one todo are counted as 3 skipped and 1 pending, not swapped or merged', () => {
  const result = classifyVitest({ report: NON_SYMMETRIC_REPORT, outcome: 'success' });
  assert.equal(result.status, STATUS.passed, `skips and a todo do not fail the advisory run, got ${result.status}: ${result.reason}`);
  assert.deepEqual(
    result.tests,
    { total: 7, passed: 3, failed: 0, pending: 1, skipped: 3 },
    'three tests the report calls skipped are skipped (3), the one todo is pending (1); a symmetric case could hide a swap'
  );
  assert.match(result.reason, /3 of 7 tests passed/, `the reason must say 3 of 7 passed, got ${result.reason}`);
  assert.match(result.reason, /3 skipped/, `the reason must say 3 skipped, got ${result.reason}`);
  assert.match(result.reason, /1 pending/, `the reason must say 1 pending, got ${result.reason}`);
});

test('coverage: a pending-status assertion (only, run or queued) is pending and counted with numPendingTests', () => {
  const report = {
    ...VITEST_REPORT,
    numTotalTests: 4,
    numPassedTests: 2,
    numPendingTests: 2,
    testResults: [vitestFile(['passed', 'passed', 'pending', 'skipped'])]
  };
  const result = classifyVitest({ report, outcome: 'success' });
  assert.equal(result.status, STATUS.passed, `got ${result.status}: ${result.reason}`);
  assert.deepEqual(result.tests, { total: 4, passed: 2, failed: 0, pending: 1, skipped: 1 }, 'a pending status is pending and a skipped status is skipped');
});

test('coverage: a failed assertion beside skips and a todo is failed and keeps every count', () => {
  const report = {
    ...NON_SYMMETRIC_REPORT,
    success: false,
    numTotalTests: 8,
    numFailedTests: 1,
    testResults: [vitestFile([...NON_SYMMETRIC_STATUSES, 'failed'])]
  };
  const result = classifyVitest({ report, outcome: 'failure' });
  assert.equal(result.status, STATUS.failed, `a failed assertion makes the coverage run failed, got ${result.status}: ${result.reason}`);
  assert.deepEqual(result.tests, { total: 8, passed: 3, failed: 1, pending: 1, skipped: 3 }, 'the failed run keeps the skipped and pending counts as well');
});

test('coverage: report numbers that disagree with the assertion statuses, or an unknown status, are a malformed report that still writes a record', () => {
  const disagreements = {
    'numPendingTests 1 with three skipped statuses': { ...NON_SYMMETRIC_REPORT, numPendingTests: 1 },
    'numTodoTests 0 with one todo status': { ...NON_SYMMETRIC_REPORT, numTodoTests: 0 },
    'numPassedTests 4 with three passed statuses': { ...NON_SYMMETRIC_REPORT, numPassedTests: 4 },
    'numFailedTests 1 with no failed status': { ...NON_SYMMETRIC_REPORT, numFailedTests: 1 },
    'numTotalTests 8 with seven statuses': { ...NON_SYMMETRIC_REPORT, numTotalTests: 8 },
    'a status vitest does not write': {
      ...NON_SYMMETRIC_REPORT,
      testResults: [vitestFile(['passed', 'passed', 'passed', 'skipped', 'skipped', 'skipped', 'maybe'])]
    },
    'an assertion with no status': {
      ...NON_SYMMETRIC_REPORT,
      testResults: [{ name: '/repo/lib/a.test.ts', assertionResults: [{ title: 'no status', failureMessages: [] }] }]
    }
  };
  const root = makeDirectory();
  for (const [description, report] of Object.entries(disagreements)) {
    const result = classifyVitest({ report, outcome: 'success' });
    assert.equal(result.status, STATUS.incomplete, `${description} must make the report incomplete, got ${result.status}: ${result.reason}`);
    assert.match(result.reason, /malformed vitest report/, `${description}: the reason must name the malformed report, got ${result.reason}`);
    const file = join(root, 'coverage-vitest.json');
    const out = join(root, 'coverage.json');
    writeFileSync(file, JSON.stringify(report));
    const exitCode = main(['record', '--label', 'coverage', '--outcome', 'success', '--vitest-json', file, '--out', out], {
      cwd: root,
      env: {},
      stdout: () => {}
    });
    assert.equal(exitCode, 0, `${description}: coverage is advisory, so the exit code stays 0`);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).status, STATUS.incomplete, `${description}: the record is written and incomplete`);
  }
});

test('summarize: a passed full-cypress record that lists fewer specs than the nightly preset is incomplete, and a full list stays passed', () => {
  for (const label of ['full-cypress', 'realdb-full', 'component', 'component-responsive']) {
    const preset = LABELS[label].expectedSpecs(FRONTEND_ROOT);
    assert.ok(preset.length > 1, `${label} needs a preset of at least two specs for this check`);
    const narrowed = preset.slice(0, -1);
    const missing = preset.at(-1);
    const directory = directoryWithAllRecords();
    writeRecord(directory, label, { expectedSpecs: narrowed, completedSpecs: narrowed });
    const result = summaryOf(directory);
    const row = result.rows.find(entry => entry.label === label);
    assert.equal(
      row.status,
      STATUS.incomplete,
      `${label}: a record that expected ${narrowed.length} of ${preset.length} preset specs must not count as passed, got ${row.status}`
    );
    assert.ok(row.detail.includes(missing), `${label}: the detail must name the first missing preset spec ${missing}, got ${row.detail}`);
    assert.equal(result.exitCode, 1, `${label}: the night is not green`);
    assert.doesNotMatch(result.markdown, /every required job passed/);
  }
  const full = summaryOf(directoryWithAllRecords());
  assert.equal(full.exitCode, 0, full.markdown);
});

test('coverage: a numeric or non-text name, title or failure message in the vitest report is malformed evidence, never a throw', () => {
  const failedTest = overrides => ({ status: 'failed', title: 't', fullName: 'a t', failureMessages: ['AssertionError: no'], ...overrides });
  const base = { ...VITEST_REPORT, success: false, numFailedTests: 1, numPassedTests: 2 };
  const malformed = {
    'a numeric file name': [{ name: 12, assertionResults: [failedTest({})] }],
    'a null file name': [{ name: null, assertionResults: [failedTest({})] }],
    'a numeric fullName': [{ name: '/repo/a.test.ts', assertionResults: [failedTest({ fullName: 5 })] }],
    'an object title': [{ name: '/repo/a.test.ts', assertionResults: [failedTest({ fullName: undefined, title: {} })] }],
    'failureMessages that is not a list': [{ name: '/repo/a.test.ts', assertionResults: [failedTest({ failureMessages: 'boom' })] }],
    'a failure message that is not text': [{ name: '/repo/a.test.ts', assertionResults: [failedTest({ failureMessages: [7] })] }]
  };
  for (const [description, testResults] of Object.entries(malformed)) {
    let result;
    assert.doesNotThrow(() => {
      result = classifyVitest({ report: { ...base, testResults }, outcome: 'failure' });
    }, `${description} must not make the classifier throw`);
    assert.equal(result.status, STATUS.incomplete, `${description} must make the coverage report incomplete, got ${result.status}: ${result.reason}`);
    assert.match(result.reason, /malformed vitest report/, `${description}: the reason must name the malformed report, got ${result.reason}`);
  }
  const root = makeDirectory();
  const report = join(root, 'coverage-vitest.json');
  const out = join(root, 'coverage.json');
  writeFileSync(report, JSON.stringify({ ...base, testResults: malformed['a numeric file name'] }));
  const exitCode = main(['record', '--label', 'coverage', '--outcome', 'failure', '--vitest-json', report, '--out', out], {
    cwd: root,
    env: {},
    stdout: () => {}
  });
  assert.equal(exitCode, 0, 'the advisory label exits 0');
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).status, STATUS.incomplete, 'the record is written and incomplete');
});

const REVISION_UPLOAD_SPEC = 'cypress/e2e/revision-upload.cy.ts';
const REVISION_UPLOAD_TITLE = 'Revision Upload Browser Flow > normalizes a View Data export row and sends stemid-based revisions to the match API';
const REVISION_UPLOAD_MESSAGE =
  "AssertionError: Timed out retrying after 4000ms: Expected to find content: '/^Upload$/' within the selector: 'button' but never did.";
const CAUSE = 'Expected to find content';

test('rendered report: a long failing-test title does not push the start of the failure message out of the Detail cell or the section', () => {
  const record = recordFor('full-cypress', {
    events: completeRun([afterSpec(REVISION_UPLOAD_SPEC, { passed: 1, failed: [[REVISION_UPLOAD_TITLE, REVISION_UPLOAD_MESSAGE]] })], {
      planned: [REVISION_UPLOAD_SPEC]
    }),
    outcome: 'failure',
    expected: [REVISION_UPLOAD_SPEC]
  });
  assert.equal(record.status, STATUS.failed, `the run must record as failed, got ${record.status}: ${record.reason}`);
  const directory = directoryWithAllRecords();
  writeRecord(directory, 'full-cypress', record);
  const { markdown } = summaryOf(directory, { ...allPassedNeeds, 'full-cypress': { result: 'failure' } });
  const row = markdown.split('\n').find(line => line.startsWith('| full-cypress'));
  assert.ok(row.includes(CAUSE), `the table Detail cell must carry the start of the message (${CAUSE}), got ${row}`);
  assert.equal(row.replaceAll('\\|', '').split('|').length, 10, 'the row keeps its eight cells');

  const section = renderRecordSection(record);
  const messageLine = section.split('\n').find(line => line.includes(CAUSE));
  assert.ok(messageLine, `the section must show the start of the message, got ${section}`);
  assert.ok(!messageLine.includes(REVISION_UPLOAD_SPEC), `the message sits on its own line, apart from the spec and title, got ${messageLine}`);
  assert.ok(section.includes(REVISION_UPLOAD_SPEC), 'the section still names the failing spec');
});
