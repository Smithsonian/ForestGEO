// Classifies nightly test evidence and writes the report. Node built-ins only: it runs before or
// without `npm ci` in CI.
//
//   node scripts/nightly-evidence.mjs record --label <label> --outcome <outcome> --out <dir>/<label>.json [flags]
//   node scripts/nightly-evidence.mjs summarize --records <dir> --needs <file> --expected-revision <sha> [flags]
//
// Run from frontend/. Exit codes: 0 passed (or advisory label), 1 not passed, 2 usage error.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { EXPECTED_DEFAULT_SPECS, listSpecFiles } from './assert-default-e2e-suite.mjs';

export const STATUS = Object.freeze({ passed: 'passed', failed: 'failed', incomplete: 'incomplete', notStarted: 'not started' });
export const OUTCOMES = Object.freeze(['success', 'failure', 'cancelled', 'skipped']);
export const WORKFLOW_BLOB_RESULTS = Object.freeze(['same', 'differs', 'unknown']);

const EXIT_OK = 0;
const EXIT_NOT_PASSED = 1;
const EXIT_USAGE = 2;
const MAX_VALUE_LENGTH = 200;
const MAX_FAILURE_LOCATION_LENGTH = 80;
const MAX_INFRA_LENGTH = 300;
const MAX_RENDERED_FAILURES = 10;
const SERVER_LOG_TAIL_LINES = 40;

// What cypress/support/run-evidence.cjs writes when Cypress names no browser.
const UNKNOWN_BROWSER = 'unknown';
// The status values vitest 3's JSON reporter writes per assertion; todo and pending both count as pending.
const VITEST_STATUSES = ['passed', 'failed', 'skipped', 'pending', 'todo'];

const E2E_PREFIX = 'cypress/e2e/';
const REALDB_PREFIX = 'cypress/e2e/column-mapping-realdb/';
const REALDB_ANCHORS = Object.freeze(['csv-mapping-to-coremeasurements.cy.ts', 'resolve-and-remove.cy.ts']);
const COMPONENT_PREFIX = 'cypress/components/';
const RESPONSIVE_DIRECTORY = 'responsive/';

const STAT_KEYS = ['tests', 'passes', 'failures', 'pending', 'skipped'];
const STATE_KEYS = ['total', 'passed', 'failed', 'pending', 'skipped'];
const AFTER_RUN_COUNT_KEYS = ['totalTests', 'totalPassed', 'totalFailed', 'totalPending', 'totalSkipped', 'runCount'];
const AFTER_RUN_TEXT_KEYS = ['browserName', 'browserVersion', 'cypressVersion'];
const AFTER_RUN_ALLOWED_KEYS = new Set(['at', 'event', ...AFTER_RUN_COUNT_KEYS, ...AFTER_RUN_TEXT_KEYS]);
const AFTER_RUN_TOTAL_TO_STAT = [
  ['totalTests', 'tests'],
  ['totalPassed', 'passes'],
  ['totalFailed', 'failures'],
  ['totalPending', 'pending'],
  ['totalSkipped', 'skipped']
];
const LINE_ENDING = /\r\n|\r|\n/g;
const MARKDOWN_ACTIVE = /[\\*_[\]<>#|!~&]/g;
const INFRA_PATTERNS = [/^\s*\w*(Error|Exception)\b/, /curl: \(\d+\)/, /ECONN\w+|ETIMEDOUT|Socket closed|is not a valid URL|Timed out waiting|never connected/];

const prefixed = (prefix, paths) => paths.map(path => `${prefix}${path}`);
const componentSpecs = (root, wantResponsive) =>
  prefixed(
    COMPONENT_PREFIX,
    listSpecFiles(join(root, COMPONENT_PREFIX)).filter(path => path.startsWith(RESPONSIVE_DIRECTORY) === wantResponsive)
  );

export const LABELS = Object.freeze({
  'full-cypress': { kind: 'cypress', required: true, job: 'full-cypress', expectedSpecs: () => prefixed(E2E_PREFIX, EXPECTED_DEFAULT_SPECS) },
  'realdb-full': {
    kind: 'cypress',
    required: true,
    job: 'realdb-full',
    expectedSpecs: root => [...new Set([...prefixed(REALDB_PREFIX, listSpecFiles(join(root, REALDB_PREFIX))), ...prefixed(REALDB_PREFIX, REALDB_ANCHORS)])]
  },
  component: { kind: 'cypress', required: true, job: 'component', expectedSpecs: root => componentSpecs(root, false) },
  'component-responsive': { kind: 'cypress', required: true, job: 'component', expectedSpecs: root => componentSpecs(root, true) },
  stress: { kind: 'stress', required: true, job: 'stress', expectedSpecs: () => [] },
  coverage: { kind: 'vitest', required: false, job: 'coverage', expectedSpecs: () => [] }
});

class UsageError extends Error {}

const isCount = value => Number.isInteger(value) && value >= 0;
const isText = value => typeof value === 'string';
const isFilled = value => isText(value) && value !== '';
const isRealBrowser = browser => [browser?.name, browser?.version].every(value => isFilled(value) && value !== UNKNOWN_BROWSER);
const allCounts = (object, keys) => object !== null && typeof object === 'object' && keys.every(key => isCount(object[key]));
const unique = list => [...new Set(list)];
const cut = (text, length) => (text.length > length ? text.slice(0, length) : text);
const noTests = () => ({ total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 });

export function normalizeSpecPath(path) {
  return String(path).replaceAll('\\', '/').replace(/^\.\//, '');
}

function isSpecPath(value) {
  if (!isText(value)) return false;
  const path = normalizeSpecPath(value);
  return path !== '' && !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.split('/').includes('..');
}

export function escapeMarkdown(value, limit = MAX_VALUE_LENGTH) {
  const flat = String(value ?? '')
    .replaceAll('`', '')
    .replace(LINE_ENDING, ' ');
  return cut(flat, limit).replace(MARKDOWN_ACTIVE, '\\$&');
}

function eventProblem(event) {
  switch (event?.event) {
    case 'before:run':
      return isText(event.browser?.name) &&
        isText(event.browser?.version) &&
        isText(event.cypressVersion) &&
        Array.isArray(event.specs) &&
        event.specs.every(isSpecPath)
        ? null
        : 'before:run lacks browser, cypressVersion or project-relative specs';
    case 'before:spec':
      return isSpecPath(event.spec) ? null : 'before:spec lacks a project-relative spec';
    case 'after:spec':
      return isSpecPath(event.spec) &&
        allCounts(event.stats, STAT_KEYS) &&
        allCounts(event.states, STATE_KEYS) &&
        Array.isArray(event.failedTests) &&
        event.failedTests.every(test => isText(test?.title) && isText(test?.message)) &&
        (event.error === null || isText(event.error))
        ? null
        : 'after:spec lacks a project-relative spec, stats, states, failedTests or error';
    case 'after:run':
      return null;
    default:
      return `unknown event ${JSON.stringify(event?.event)}`;
  }
}

export function parseEvidence(text) {
  const events = [];
  const problems = [];
  text.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      problems.push(`line ${index + 1} is not JSON`);
      return;
    }
    const problem = eventProblem(event);
    if (problem) problems.push(`line ${index + 1}: ${problem}`);
    else events.push(event);
  });
  return { events, problems };
}

function terminalProblems(afterRuns, specResults) {
  if (afterRuns.length > 1) return ['more than one after:run event'];
  const [afterRun] = afterRuns;
  const problems = Object.keys(afterRun)
    .filter(key => !AFTER_RUN_ALLOWED_KEYS.has(key))
    .map(key => `unexpected key ${key}`);
  for (const key of AFTER_RUN_COUNT_KEYS) if (!isCount(afterRun[key])) problems.push(`${key} is missing or not a non-negative integer`);
  for (const key of AFTER_RUN_TEXT_KEYS) if (!isText(afterRun[key])) problems.push(`${key} is missing or not text`);
  if (problems.length > 0) return problems;
  for (const [total, stat] of AFTER_RUN_TOTAL_TO_STAT) {
    const sum = specResults.reduce((acc, spec) => acc + spec.stats[stat], 0);
    if (afterRun[total] !== sum) problems.push(`${total} is ${afterRun[total]} but the specs add up to ${sum}`);
  }
  if (afterRun.runCount !== specResults.length) problems.push(`runCount is ${afterRun.runCount} but ${specResults.length} specs completed`);
  return problems;
}

function specInconsistencies(specResults) {
  return specResults.flatMap(({ spec, stats, states, failedTests }) => [
    ...[
      [stats.tests, states.total, 'tests'],
      [stats.passes, states.passed, 'passes'],
      [stats.failures, states.failed, 'failures'],
      [stats.pending, states.pending, 'pending'],
      [stats.skipped, states.skipped, 'skipped']
    ]
      .filter(([reported, counted]) => reported !== counted)
      .map(([reported, counted, name]) => `${spec}: stats.${name} is ${reported} but ${counted} results were seen`),
    ...(states.failed === failedTests.length ? [] : [`${spec}: ${states.failed} failed test(s) counted but ${failedTests.length} recorded`])
  ]);
}

function advanceLifecycle(state, name, spec) {
  const described = spec ? `${name} ${spec}` : name;
  switch (state.phase) {
    case 'start':
      if (name !== 'before:run') return `the first event is ${described}, not before:run`;
      state.phase = 'idle';
      return null;
    case 'finished':
      return `${described} follows after:run`;
    case 'idle':
      if (name === 'after:run') {
        state.phase = 'finished';
        return null;
      }
      if (name === 'before:spec') {
        if (state.started.has(spec)) return `${described} repeats a spec that already started`;
        state.started.add(spec);
        state.running = spec;
        state.phase = 'in-spec';
        return null;
      }
      return name === 'after:spec' ? `${described} but no spec was running` : `${described} repeats before:run`;
    default:
      if (name === 'after:spec' && spec === state.running) {
        state.running = null;
        state.phase = 'idle';
        return null;
      }
      return `${described} while ${state.running} was running`;
  }
}

function lifecycleProblems(events) {
  const state = { phase: 'start', running: null, started: new Set() };
  for (const [index, event] of events.entries()) {
    const problem = advanceLifecycle(state, event.event, event.spec === undefined ? null : normalizeSpecPath(event.spec));
    if (problem) return [`event ${index + 1}: ${problem}`];
  }
  return [];
}

export function classifyCypress({ events, problems, expectedSpecs, outcome, prerequisiteOutcome = null, expectedRevision = null, testedRevision = null }) {
  const beforeRun = events.find(event => event.event === 'before:run');
  const startedSpecs = events.filter(event => event.event === 'before:spec');
  const specResults = events.filter(event => event.event === 'after:spec').map(event => ({ ...event, spec: normalizeSpecPath(event.spec) }));
  const afterRuns = events.filter(event => event.event === 'after:run');
  const expected = unique([...expectedSpecs, ...(beforeRun?.specs ?? [])].map(normalizeSpecPath));
  const completed = new Map(specResults.map(result => [result.spec, result]));
  const expectedCompleted = expected.filter(spec => completed.has(spec));
  const firstSpecNotCompleted = expected.find(spec => !completed.has(spec)) ?? null;
  const sumState = key => specResults.reduce((acc, result) => acc + result.states[key], 0);
  const failedCount = sumState('failed');
  const failedTests = specResults.flatMap(result => result.failedTests.map(test => ({ spec: result.spec, title: test.title, message: test.message })));
  const plannedBrowser = beforeRun ? { name: beforeRun.browser.name, version: beforeRun.browser.version } : null;
  const reportedBrowser = afterRuns.length === 1 ? { name: afterRuns[0].browserName, version: afterRuns[0].browserVersion } : null;
  const browser = plannedBrowser && !isRealBrowser(plannedBrowser) && isRealBrowser(reportedBrowser) ? reportedBrowser : plannedBrowser;
  const facts = {
    browser,
    cypressVersion: beforeRun?.cypressVersion ?? null,
    expectedSpecs: expected,
    completedSpecs: [...completed.keys()],
    firstSpecNotCompleted,
    tests: {
      total: specResults.reduce((acc, result) => acc + result.stats.tests, 0),
      passed: specResults.reduce((acc, result) => acc + result.stats.passes, 0),
      failed: specResults.reduce((acc, result) => acc + result.stats.failures, 0),
      pending: specResults.reduce((acc, result) => acc + result.stats.pending, 0),
      skipped: specResults.reduce((acc, result) => acc + result.stats.skipped, 0)
    },
    failedTests,
    firstFailure: failedTests[0] ?? null,
    failureMessages: [...failedTests.map(test => test.message), ...specResults.map(result => result.error).filter(Boolean)]
  };
  const verdict = (status, reason) => ({ status, reason, ...facts });

  const prerequisiteFailed = prerequisiteOutcome !== null && prerequisiteOutcome !== 'success';
  if (!beforeRun && (outcome === 'skipped' || prerequisiteFailed)) {
    return verdict(STATUS.notStarted, prerequisiteFailed ? `a prerequisite step ended ${prerequisiteOutcome}` : 'the run step was skipped');
  }
  if (!beforeRun || problems.length > 0) {
    return verdict(STATUS.incomplete, `missing or malformed evidence: ${problems[0] ?? 'no before:run event'}`);
  }
  if (expectedRevision !== null && testedRevision !== null && expectedRevision !== testedRevision) {
    return verdict(STATUS.incomplete, `tested revision ${testedRevision} is not the expected revision ${expectedRevision}`);
  }
  if (startedSpecs.length === 0) return verdict(STATUS.incomplete, 'the run started and stopped before the first spec');
  const gaps = [];
  if (firstSpecNotCompleted)
    gaps.push(`${expectedCompleted.length} of ${expected.length} expected specs completed; first not completed: ${firstSpecNotCompleted}`);
  if (afterRuns.length === 0) gaps.push('no after:run event');
  gaps.push(...lifecycleProblems(events), ...specInconsistencies(specResults));
  for (const spec of completed.keys()) if (!expected.includes(spec)) gaps.push(`${spec} completed but was not expected`);
  if (afterRuns.length > 0) {
    const terminal = terminalProblems(afterRuns, specResults);
    if (terminal.length > 0) gaps.push(`terminal evidence malformed: ${terminal.join('; ')}`);
    if (
      isRealBrowser(plannedBrowser) &&
      isRealBrowser(reportedBrowser) &&
      !(plannedBrowser.name === reportedBrowser.name && plannedBrowser.version === reportedBrowser.version)
    ) {
      gaps.push(`before:run named browser ${describeBrowser(plannedBrowser)} but after:run named ${describeBrowser(reportedBrowser)}`);
    }
  }
  for (const spec of expectedCompleted) {
    const { stats, error, states } = completed.get(spec);
    if (stats.tests === 0) gaps.push(`${spec} completed with 0 tests`);
    if (error !== null && states.failed === 0) gaps.push(`${spec} had a spec-level error and no failed test: ${error}`);
  }
  if (gaps.length === 0 && outcome === 'success' && failedCount > 0) gaps.push(`the run step succeeded but ${failedCount} test(s) failed`);
  if (gaps.length === 0 && outcome !== 'success' && failedCount === 0) gaps.push(`the run step ended ${outcome} but no test failed`);
  if (gaps.length > 0) return verdict(STATUS.incomplete, gaps.join('; '));

  if (failedCount > 0) return verdict(STATUS.failed, `${failedCount} test(s) failed; first: ${failedTests[0].title}`);
  const notRun = facts.tests.pending + facts.tests.skipped;
  if (notRun > 0) return verdict(STATUS.incomplete, `${facts.tests.pending} pending and ${facts.tests.skipped} skipped test(s) with no failure`);
  return verdict(STATUS.passed, `${facts.tests.total} tests passed in ${specResults.length} specs`);
}

function revisionMismatch(expectedRevision, testedRevision) {
  return expectedRevision !== null && testedRevision !== null && expectedRevision !== testedRevision;
}

function earlyVerdict({ missing, problem, outcome, prerequisiteOutcome, expectedRevision, testedRevision, noun }) {
  const prerequisiteFailed = prerequisiteOutcome !== null && prerequisiteOutcome !== 'success';
  if (missing && (outcome === 'skipped' || prerequisiteFailed)) {
    return [STATUS.notStarted, prerequisiteFailed ? `a prerequisite step ended ${prerequisiteOutcome}` : 'the run step was skipped'];
  }
  if (missing || problem) return [STATUS.incomplete, `missing or malformed ${noun}: ${problem ?? 'file not found'}`];
  if (revisionMismatch(expectedRevision, testedRevision)) {
    return [STATUS.incomplete, `tested revision ${testedRevision} is not the expected revision ${expectedRevision}`];
  }
  return null;
}

const nonCypressFacts = { browser: null, cypressVersion: null, expectedSpecs: [], completedSpecs: [], firstSpecNotCompleted: null, failureMessages: [] };

export function classifyStress({ report, outcome, prerequisiteOutcome = null, expectedRevision = null, testedRevision = null }) {
  const problem =
    report &&
    !(
      Array.isArray(report.thresholdFailures) &&
      report.thresholdFailures.every(isText) &&
      Array.isArray(report.targets) &&
      isCount(report.summary?.overall?.count)
    )
      ? 'the stress report lacks thresholdFailures, targets or summary.overall.count'
      : null;
  const facts = { ...nonCypressFacts, tests: noTests(), failedTests: [], firstFailure: null };
  const early = earlyVerdict({ missing: !report, problem, outcome, prerequisiteOutcome, expectedRevision, testedRevision, noun: 'stress report' });
  if (early) return { status: early[0], reason: early[1], ...facts };
  const failures = report.thresholdFailures;
  if (outcome === 'success' && failures.length > 0) return { status: STATUS.incomplete, reason: 'the run step succeeded but thresholds failed', ...facts };
  if (outcome !== 'success' && failures.length === 0)
    return { status: STATUS.incomplete, reason: `the run step ended ${outcome} with no threshold failure`, ...facts };
  if (failures.length > 0) {
    const firstFailure = { spec: null, title: 'stress threshold', message: failures[0] };
    return {
      status: STATUS.failed,
      reason: `${failures.length} threshold failure(s); first: ${failures[0]}`,
      ...facts,
      failedTests: [firstFailure],
      firstFailure
    };
  }
  const requests = report.summary.overall.count;
  if (report.targets.length === 0 || requests === 0) {
    return { status: STATUS.incomplete, reason: `the stress report shows no work: ${report.targets.length} site target(s), ${requests} request(s)`, ...facts };
  }
  return { status: STATUS.passed, reason: `${report.targets.length} site target(s), ${requests} request(s), no threshold failure`, ...facts };
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTextWhenPresent = value => value === undefined || isText(value);
const isVitestAssertion = test =>
  isObject(test) &&
  isTextWhenPresent(test.title) &&
  isTextWhenPresent(test.fullName) &&
  (test.failureMessages === undefined || isTextList(test.failureMessages));
const isVitestFile = file =>
  isObject(file) && isTextWhenPresent(file.name) && Array.isArray(file.assertionResults) && file.assertionResults.every(isVitestAssertion);

function vitestStatusCounts(report) {
  const counts = Object.fromEntries(VITEST_STATUSES.map(status => [status, 0]));
  for (const { status } of report.testResults.flatMap(file => file.assertionResults)) {
    if (!VITEST_STATUSES.includes(status)) return null;
    counts[status] += 1;
  }
  return counts;
}

function vitestReportProblem(report) {
  if (!report) return null;
  const hasShape =
    ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'].every(key => isCount(report[key])) &&
    typeof report.success === 'boolean' &&
    Array.isArray(report.testResults);
  if (!hasShape) return 'the vitest report lacks test counts, success or testResults';
  if (!report.testResults.every(isVitestFile)) {
    return 'the vitest report has a testResults entry that is not a file with a text name and a list of assertion results with text titles and failure messages';
  }
  const counts = vitestStatusCounts(report);
  if (!counts) return `the vitest report has an assertion whose status is not one of ${VITEST_STATUSES.join(', ')}`;
  const disagreement = [
    ['numTotalTests', report.numTotalTests, VITEST_STATUSES.reduce((sum, status) => sum + counts[status], 0)],
    ['numPassedTests', report.numPassedTests, counts.passed],
    ['numFailedTests', report.numFailedTests, counts.failed],
    ['numPendingTests', report.numPendingTests, counts.skipped + counts.pending],
    ['numTodoTests', report.numTodoTests, counts.todo]
  ].find(([, reported, counted]) => reported !== counted);
  return disagreement ? `${disagreement[0]} is ${disagreement[1]} but the assertion statuses add up to ${disagreement[2]}` : null;
}

function vitestTests(counts) {
  return {
    total: VITEST_STATUSES.reduce((sum, status) => sum + counts[status], 0),
    passed: counts.passed,
    failed: counts.failed,
    pending: counts.pending + counts.todo,
    skipped: counts.skipped
  };
}

export function classifyVitest({ report, outcome, prerequisiteOutcome = null, expectedRevision = null, testedRevision = null }) {
  const problem = vitestReportProblem(report);
  const early = earlyVerdict({ missing: !report, problem, outcome, prerequisiteOutcome, expectedRevision, testedRevision, noun: 'vitest report' });
  const tests = report && !problem ? vitestTests(vitestStatusCounts(report)) : noTests();
  const facts = { ...nonCypressFacts, tests, failedTests: [], firstFailure: null };
  if (early) return { status: early[0], reason: early[1], ...facts };
  const failed = report.testResults.flatMap(file =>
    file.assertionResults
      .filter(test => test.status === 'failed')
      .map(test => ({
        spec: basename(file.name ?? ''),
        title: test.fullName ?? test.title ?? '',
        message: String(test.failureMessages?.[0] ?? '').split('\n')[0]
      }))
  );
  if (failed.length > 0 || tests.failed > 0 || !report.success) {
    return {
      status: STATUS.failed,
      reason: `${tests.failed} failed test(s) in the coverage run`,
      ...facts,
      failedTests: failed,
      firstFailure: failed[0] ?? null
    };
  }
  if (outcome === 'failure') return { status: STATUS.failed, reason: 'coverage command failed (thresholds or collection)', ...facts };
  if (outcome !== 'success') return { status: STATUS.incomplete, reason: `the run step ended ${outcome}`, ...facts };
  const notPassed = [
    [tests.skipped, 'skipped'],
    [tests.pending, 'pending']
  ].filter(([count]) => count > 0);
  const reason =
    notPassed.length > 0
      ? [`${tests.passed} of ${tests.total} tests passed`, ...notPassed.map(([count, name]) => `${count} ${name}`)].join('; ')
      : `${tests.total} tests passed`;
  return { status: STATUS.passed, reason, ...facts };
}

export function findInfraError({ logs, failureMessages }) {
  for (const text of logs) {
    for (const line of text.split('\n')) {
      if (!INFRA_PATTERNS.some(pattern => pattern.test(line))) continue;
      if (failureMessages.some(message => message !== '' && line.includes(message))) continue;
      return cut(line.trim(), MAX_INFRA_LENGTH);
    }
  }
  return null;
}

export function lastLogLine(text) {
  const line = text
    .split('\n')
    .map(entry => entry.trim())
    .filter(Boolean)
    .at(-1);
  return line ? cut(line, MAX_INFRA_LENGTH) : null;
}

function readTextIfPresent(path) {
  if (!path) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readJsonIfPresent(path) {
  const text = readTextIfPresent(path);
  if (text === null) return { value: null, problem: null };
  try {
    return { value: JSON.parse(text), problem: null };
  } catch {
    return { value: null, problem: 'not valid JSON' };
  }
}

function readCypressEvidence(path) {
  const text = readTextIfPresent(path);
  if (text === null) return { events: [], problems: ['the evidence file is missing'] };
  if (text.trim() === '') return { events: [], problems: ['the evidence file is empty'] };
  return parseEvidence(text);
}

function listExpectedSpecs(label, root, explicit) {
  if (explicit.length > 0) return explicit.map(normalizeSpecPath);
  try {
    return LABELS[label].expectedSpecs(root).map(normalizeSpecPath);
  } catch (error) {
    if (error.code === 'ENOENT') throw new UsageError(`cannot list the expected specs of ${label} under ${root}; run from frontend/`);
    throw error;
  }
}

function specListProblem(name, list) {
  const invalid = list.find(spec => !isSpecPath(spec));
  if (invalid !== undefined) return `${name} has ${JSON.stringify(invalid)}, which is not a project-relative spec path`;
  const normalized = list.map(normalizeSpecPath);
  const repeated = normalized.find((spec, index) => normalized.indexOf(spec) !== index);
  return repeated === undefined ? null : `${name} lists ${repeated} more than once`;
}

function passedRecordProblem(record, resolvedRevision) {
  const { tests } = record;
  const cypress = record.kind === 'cypress';
  const checks = [
    [record.runOutcome === 'success', `the run step ended ${record.runOutcome}, not success`],
    [record.prerequisiteOutcome === null || record.prerequisiteOutcome === 'success', `a prerequisite step ended ${record.prerequisiteOutcome}`],
    [
      isFilled(resolvedRevision) && record.testedRevision === resolvedRevision && record.expectedRevision === resolvedRevision,
      `testedRevision ${record.testedRevision} and expectedRevision ${record.expectedRevision} are not both the resolved revision ${resolvedRevision}`
    ],
    [isFilled(record.workflowSha) && isFilled(record.workflowRef), 'workflowSha and workflowRef must be non-empty'],
    [tests.total === tests.passed + tests.failed + tests.pending + tests.skipped && tests.failed === 0, 'a passed record has inconsistent test counts'],
    [record.kind === 'stress' || tests.total > 0, 'a passed record has zero tests']
  ];
  if (cypress) {
    checks.push(
      [isRealBrowser(record.browser), `a passed Cypress record needs a real browser.name and browser.version, not ${UNKNOWN_BROWSER}`],
      [isFilled(record.cypressVersion), 'a passed Cypress record needs cypressVersion'],
      [tests.passed === tests.total && tests.pending === 0 && tests.skipped === 0, 'a passed Cypress record has pending or skipped tests'],
      [record.failedTests.length === 0 && record.firstFailure === null, 'a passed record lists failed tests'],
      [record.expectedSpecs.length > 0, 'a passed Cypress record needs a non-empty expectedSpecs list']
    );
  }
  const failed = checks.find(([holds]) => !holds);
  if (failed) return failed[1];
  if (!cypress) return null;
  const listProblem = specListProblem('expectedSpecs', record.expectedSpecs) ?? specListProblem('completedSpecs', record.completedSpecs);
  if (listProblem) return listProblem;
  const expected = record.expectedSpecs.map(normalizeSpecPath);
  const completed = record.completedSpecs.map(normalizeSpecPath);
  return expected.length === completed.length && expected.every(spec => completed.includes(spec))
    ? null
    : 'expectedSpecs and completedSpecs are not the same set of specs';
}

export function buildRecord(options, { root = process.cwd() } = {}) {
  const definition = LABELS[options.label];
  const common = {
    outcome: options.outcome,
    prerequisiteOutcome: options.prerequisiteOutcome ?? null,
    expectedRevision: options.expectedRevision ?? null,
    testedRevision: options.testedRevision ?? null
  };
  let result;
  if (definition.kind === 'cypress') {
    const { events, problems } = readCypressEvidence(options.evidence);
    result = classifyCypress({ events, problems, expectedSpecs: listExpectedSpecs(options.label, root, options.expected ?? []), ...common });
  } else {
    const { value, problem } = readJsonIfPresent(definition.kind === 'stress' ? options.stressReport : options.vitestJson);
    const classify = definition.kind === 'stress' ? classifyStress : classifyVitest;
    result = classify({ report: value && !problem ? value : null, ...common });
    if (problem) result = { ...result, status: STATUS.incomplete, reason: `missing or malformed report: ${problem}` };
  }

  const { failureMessages, ...facts } = result;
  const prerequisiteFailed = common.prerequisiteOutcome !== null && common.prerequisiteOutcome !== 'success';
  const draft = {
    label: options.label,
    kind: definition.kind,
    ...facts,
    runOutcome: options.outcome,
    prerequisiteOutcome: common.prerequisiteOutcome,
    workflowSha: options.workflowSha ?? null,
    workflowRef: options.workflowRef ?? null,
    expectedRevision: common.expectedRevision,
    testedRevision: common.testedRevision,
    infraError: null
  };
  const problem = draft.status === STATUS.passed ? passedRecordProblem(draft, draft.expectedRevision) : null;
  const final = problem ? { ...draft, status: STATUS.incomplete, reason: problem } : draft;

  const runLog = readTextIfPresent(options.log) ?? '';
  const diagnosticLogs = [runLog];
  if (prerequisiteFailed) {
    diagnosticLogs.push(
      readTextIfPresent(options.readinessLog) ?? '',
      (readTextIfPresent(options.serverLog) ?? '').split('\n').slice(-SERVER_LOG_TAIL_LINES).join('\n')
    );
  }
  const infraError = final.status === STATUS.passed ? null : findInfraError({ logs: diagnosticLogs, failureMessages });
  const unexplained = final.status !== STATUS.passed && !infraError;
  const lastLine = unexplained ? lastLogLine(diagnosticLogs.join('\n')) : null;
  const reason = unexplained ? `${final.reason}; no diagnostic line matched${lastLine ? `; last log line: ${lastLine}` : ''}` : final.reason;
  return { ...final, reason, infraError };
}

const describeBrowser = browser => (browser ? `${browser.name} ${browser.version}` : 'n/a');
const describeTests = tests => `${tests.passed} passed, ${tests.failed} failed, ${tests.pending} pending, ${tests.skipped} skipped of ${tests.total}`;
const failureLocation = failure => escapeMarkdown(`${failure.spec ?? 'n/a'}: ${failure.title}`, MAX_FAILURE_LOCATION_LENGTH);
const describeFailure = failure => (failure ? `${failure.spec ?? 'n/a'}: ${failure.title}: ${failure.message}` : 'none');
const describeFailureMarkdown = failure => (failure ? `${failureLocation(failure)}: ${escapeMarkdown(failure.message)}` : 'none');

function renderFailedTests(failedTests) {
  if (failedTests.length === 0) return ['- Failed tests: none'];
  const shown = failedTests.slice(0, MAX_RENDERED_FAILURES);
  const hidden = failedTests.length - shown.length;
  return [
    `- Failed tests: ${failedTests.length}`,
    ...shown.flatMap(failure => [`  - ${failureLocation(failure)}`, `    - ${escapeMarkdown(failure.message)}`]),
    ...(hidden > 0 ? [`  - +${hidden} more in the record JSON`] : [])
  ];
}

export function renderRecordSection(record) {
  const lines = [
    `### ${escapeMarkdown(record.label)}: ${escapeMarkdown(record.status)}`,
    `- Reason: ${escapeMarkdown(record.reason)}`,
    `- Run step: ${escapeMarkdown(record.runOutcome)}; prerequisite: ${escapeMarkdown(record.prerequisiteOutcome ?? 'none')}`,
    `- Revision: tested ${escapeMarkdown(record.testedRevision ?? 'unknown')}, expected ${escapeMarkdown(record.expectedRevision ?? 'unknown')}`
  ];
  if (record.kind === 'cypress') {
    lines.push(
      `- Browser: ${escapeMarkdown(describeBrowser(record.browser))}; Cypress ${escapeMarkdown(record.cypressVersion ?? 'unknown')}`,
      `- Specs: ${record.completedSpecs.length} completed of ${record.expectedSpecs.length} expected; first not completed: ${escapeMarkdown(record.firstSpecNotCompleted ?? 'none')}`
    );
  }
  lines.push(`- Tests: ${escapeMarkdown(describeTests(record.tests))}`, ...renderFailedTests(record.failedTests));
  if (record.infraError) lines.push(`- Infrastructure error: ${escapeMarkdown(record.infraError)}`);
  return `${lines.join('\n')}\n`;
}

const camelCase = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const stringOptions = names => Object.fromEntries(names.map(name => [name, { type: 'string' }]));

const RECORD_OPTIONS = {
  ...stringOptions([
    'label',
    'outcome',
    'out',
    'evidence',
    'log',
    'prerequisite-outcome',
    'readiness-log',
    'server-log',
    'expected-revision',
    'tested-revision',
    'workflow-sha',
    'workflow-ref',
    'stress-report',
    'vitest-json'
  ]),
  expected: { type: 'string', multiple: true }
};
const SUMMARIZE_OPTIONS = stringOptions(['records', 'needs', 'expected-revision', 'workflow-sha', 'workflow-ref', 'workflow-blob']);
const KIND_INPUT_FLAG = { cypress: 'evidence', stress: 'stress-report', vitest: 'vitest-json' };

function parseFlags(args, options) {
  try {
    const { values } = parseArgs({ args, options, strict: true, allowPositionals: false });
    return Object.fromEntries(Object.entries(values).map(([name, value]) => [camelCase(name), value]));
  } catch (error) {
    if (error.code?.startsWith('ERR_PARSE_ARGS_')) throw new UsageError(error.message);
    throw error;
  }
}

const requireFlags = (values, flags) => {
  for (const flag of flags) if (values[camelCase(flag)] === undefined) throw new UsageError(`--${flag} is required`);
};

function runRecord(args, { cwd, env, stdout }) {
  const options = parseFlags(args, RECORD_OPTIONS);
  requireFlags(options, ['label', 'outcome', 'out']);
  if (!Object.hasOwn(LABELS, options.label)) throw new UsageError(`unknown label ${options.label}; use one of ${Object.keys(LABELS).join(', ')}`);
  const definition = LABELS[options.label];
  if (!OUTCOMES.includes(options.outcome)) throw new UsageError(`--outcome must be one of ${OUTCOMES.join(', ')}`);
  if (options.prerequisiteOutcome !== undefined && !OUTCOMES.includes(options.prerequisiteOutcome))
    throw new UsageError(`--prerequisite-outcome must be one of ${OUTCOMES.join(', ')}`);
  if (basename(options.out) !== `${options.label}.json`) throw new UsageError(`--out must be named ${options.label}.json`);
  requireFlags(options, [KIND_INPUT_FLAG[definition.kind]]);
  const expected = options.expected ?? [];
  if (expected.length > 0 && definition.kind !== 'cypress') throw new UsageError('--expected applies to Cypress labels only');

  const record = buildRecord({ ...options, expected }, { root: cwd });
  mkdirSync(dirname(resolve(cwd, options.out)), { recursive: true });
  writeFileSync(resolve(cwd, options.out), `${JSON.stringify(record, null, 2)}\n`);
  const section = renderRecordSection(record);
  stdout(section);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, section);
  return record.status === STATUS.passed || !definition.required ? EXIT_OK : EXIT_NOT_PASSED;
}

const isTextOrNull = value => value === null || isText(value);
const isFailure = value => value !== null && typeof value === 'object' && isTextOrNull(value.spec) && isText(value.title) && isText(value.message);
const isTextList = value => Array.isArray(value) && value.every(isText);
const OPTIONAL_TEXT_KEYS = ['workflowSha', 'workflowRef', 'expectedRevision', 'testedRevision', 'cypressVersion', 'firstSpecNotCompleted', 'infraError'];

function presetProblem(record, label, root) {
  if (record.kind !== 'cypress') return null;
  const listed = new Set(record.expectedSpecs.map(normalizeSpecPath));
  const missing = listExpectedSpecs(label, root, []).find(spec => !listed.has(spec));
  return missing === undefined ? null : `expectedSpecs lacks ${missing}, which ${label} requires; a passed record must expect every spec of its preset`;
}

function validateRecord(record, label, expectedRevision, root) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return 'the record is not an object';
  const { kind } = LABELS[label];
  if (record.label !== label) return `record identity mismatch: the file is ${label}.json but the record says ${JSON.stringify(record.label)}`;
  if (record.kind !== kind) return `kind is ${JSON.stringify(record.kind)}, expected ${kind}`;
  if (!Object.values(STATUS).includes(record.status)) return `status ${JSON.stringify(record.status)} is not known`;
  if (!isText(record.reason) || record.reason === '') return 'reason is missing';
  if (!OUTCOMES.includes(record.runOutcome) || (record.prerequisiteOutcome !== null && !OUTCOMES.includes(record.prerequisiteOutcome))) {
    return 'runOutcome or prerequisiteOutcome is missing or unknown';
  }
  const badText = OPTIONAL_TEXT_KEYS.find(key => !isTextOrNull(record[key]));
  if (badText) return `${badText} is missing or not text`;
  if (!(record.browser === null || (isText(record.browser?.name) && isText(record.browser?.version)))) return 'browser is missing or malformed';
  if (!allCounts(record.tests, STATE_KEYS)) return 'tests counts are missing or not non-negative integers';
  if (!isTextList(record.expectedSpecs) || !isTextList(record.completedSpecs)) return 'spec lists are missing';
  if (!Array.isArray(record.failedTests) || !record.failedTests.every(isFailure)) return 'failedTests is missing or malformed';
  if (record.firstFailure !== null && !isFailure(record.firstFailure)) return 'firstFailure is missing or malformed';
  const cypress = kind === 'cypress';
  if (!cypress && (record.browser !== null || record.cypressVersion !== null || record.expectedSpecs.length > 0 || record.completedSpecs.length > 0)) {
    return `a ${kind} record carries Cypress fields`;
  }
  return record.status === STATUS.passed ? (passedRecordProblem(record, expectedRevision) ?? presetProblem(record, label, root)) : null;
}

function collectRecordFiles(recordsDir) {
  const found = new Map();
  const unexpected = [];
  let artifacts = [];
  try {
    artifacts = readdirSync(recordsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const artifact of artifacts) {
    if (!artifact.isDirectory()) {
      unexpected.push(artifact.name);
      continue;
    }
    for (const file of readdirSync(join(recordsDir, artifact.name), { withFileTypes: true })) {
      const path = `${artifact.name}/${file.name}`;
      const label = file.name.slice(0, -'.json'.length);
      if (file.isFile() && file.name.endsWith('.json') && Object.hasOwn(LABELS, label)) found.set(label, [...(found.get(label) ?? []), path]);
      else unexpected.push(path);
    }
  }
  return { found, unexpected };
}

export function summarize({ recordsDir, needs, expectedRevision, workflowSha = null, workflowRef = null, workflowBlob = 'unknown', root = process.cwd() }) {
  const header = [
    '## Nightly regression report',
    `- Tested revision: ${expectedRevision ? `\`${escapeMarkdown(expectedRevision)}\`` : 'not resolved'}`,
    `- Workflow file: ${escapeMarkdown(workflowSha ?? 'unknown')} on ${escapeMarkdown(workflowRef ?? 'unknown')}; its nightly.yml compared with the tested revision's: ${escapeMarkdown(workflowBlob)}`
  ];
  const jobResult = job => needs[job]?.result ?? 'unknown';
  if (!expectedRevision) {
    const rows = Object.keys(needs).map(job => `| ${escapeMarkdown(job)} | ${escapeMarkdown(jobResult(job))} |`);
    return {
      exitCode: EXIT_NOT_PASSED,
      rows: [],
      markdown: `${[...header, '', 'Revision not resolved; nothing tested.', '', '| Job | Result |', '|---|---|', ...rows].join('\n')}\n`
    };
  }

  const { found, unexpected: unexpectedFiles } = collectRecordFiles(recordsDir);

  const rows = Object.entries(LABELS).map(([label, definition]) => {
    const job = jobResult(definition.job);
    const paths = found.get(label) ?? [];
    let record = null;
    let status;
    let detail;
    if (paths.length === 0) {
      status = job === 'skipped' ? STATUS.notStarted : STATUS.incomplete;
      detail = `no evidence record (job ${job})`;
    } else if (paths.length > 1) {
      status = STATUS.incomplete;
      detail = `duplicate evidence records: ${paths.join(', ')}`;
    } else {
      let parsed = null;
      let problem = null;
      try {
        parsed = JSON.parse(readFileSync(join(recordsDir, paths[0]), 'utf8'));
        problem = validateRecord(parsed, label, expectedRevision, root);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        problem = 'the record is not valid JSON';
      }
      if (problem) {
        status = STATUS.incomplete;
        detail = problem;
      } else {
        record = parsed;
        status = record.status;
        detail = record.firstFailure ? describeFailure(record.firstFailure) : (record.infraError ?? record.reason);
      }
    }
    const jobFailed = job !== 'success';
    const ok = status === STATUS.passed && !jobFailed;
    return {
      label,
      required: definition.required,
      job,
      status,
      detail,
      cell: record?.firstFailure ? describeFailureMarkdown(record.firstFailure) : escapeMarkdown(detail),
      record,
      jobNote: status === STATUS.passed && jobFailed ? `record passed but job ${job}` : null,
      ok
    };
  });

  const table = rows.map(row => {
    const record = row.record;
    const specs = record?.kind === 'cypress' ? `${record.completedSpecs.length}/${record.expectedSpecs.length}` : 'n/a';
    const tests = record ? `${record.tests.passed}/${record.tests.failed}/${record.tests.pending}/${record.tests.skipped}` : 'n/a';
    const note = row.jobNote ? `${escapeMarkdown(row.jobNote)}; ${row.cell}` : row.cell;
    return `| ${escapeMarkdown(row.label)} | ${row.required ? 'required' : 'advisory'} | ${escapeMarkdown(row.job)} | ${escapeMarkdown(row.status)} | ${specs} | ${tests} | ${escapeMarkdown(describeBrowser(record?.browser))} | ${note} |`;
  });
  const extras = unexpectedFiles.map(name => `- Unexpected record file: ${escapeMarkdown(name)}`);
  const failing = rows.filter(row => row.required && !row.ok).map(row => row.label);
  const exitCode = failing.length > 0 || unexpectedFiles.length > 0 ? EXIT_NOT_PASSED : EXIT_OK;
  const verdictLine =
    exitCode === EXIT_OK
      ? 'Result: every required job passed.'
      : `Result: not green. Required labels not passed: ${failing.join(', ') || 'none'}${unexpectedFiles.length > 0 ? '; unexpected record files present' : ''}.`;
  const sections = rows.filter(row => row.record && row.status !== STATUS.passed).map(row => renderRecordSection(row.record));
  const markdown = [
    ...header,
    '',
    '| Label | Kind | Job | Status | Specs completed/expected | Tests passed/failed/pending/skipped | Browser | Detail |',
    '|---|---|---|---|---|---|---|---|',
    ...table,
    '',
    ...extras,
    verdictLine,
    '',
    ...sections
  ].join('\n');
  return { exitCode, rows, markdown: `${markdown}\n` };
}

function runSummarize(args, { cwd, env, stdout }) {
  const options = parseFlags(args, SUMMARIZE_OPTIONS);
  requireFlags(options, ['records', 'needs', 'expected-revision']);
  if (options.workflowBlob !== undefined && !WORKFLOW_BLOB_RESULTS.includes(options.workflowBlob))
    throw new UsageError(`--workflow-blob must be one of ${WORKFLOW_BLOB_RESULTS.join(', ')}`);
  let needs;
  try {
    needs = JSON.parse(readFileSync(resolve(cwd, options.needs), 'utf8'));
  } catch (error) {
    throw new UsageError(`--needs must be a readable JSON file: ${error.message}`);
  }
  const { exitCode, markdown } = summarize({
    recordsDir: resolve(cwd, options.records),
    needs,
    expectedRevision: options.expectedRevision,
    workflowSha: options.workflowSha,
    workflowRef: options.workflowRef,
    workflowBlob: options.workflowBlob,
    root: cwd
  });
  stdout(markdown);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
  return exitCode;
}

export function main(
  argv,
  { cwd = process.cwd(), env = process.env, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text) } = {}
) {
  const [command, ...args] = argv;
  try {
    if (command === 'record') return runRecord(args, { cwd, env, stdout });
    if (command === 'summarize') return runSummarize(args, { cwd, env, stdout });
    throw new UsageError('usage: nightly-evidence.mjs record|summarize [flags]');
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr(`nightly-evidence: ${error.message}\n`);
    return EXIT_USAGE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
