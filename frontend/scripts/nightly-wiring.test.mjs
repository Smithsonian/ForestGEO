import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/nightly.yml', import.meta.url), 'utf8');
const PACKAGE_JSON = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const RESOLVED_SHA_REF = 'ref: ${{ needs.resolve-revision.outputs.sha }}';
const TEST_JOBS = ['full-cypress', 'realdb-full', 'component', 'stress', 'coverage'];
const CYPRESS_RUN = /cypress-io\/github-action|test:e2e:ci|test:component|cypress run/;
const DIAGNOSTIC_RUN = /cypress-io\/github-action|test:e2e:ci|test:component|cypress run|stress:workshop|test:coverage|curl --fail/;

const withoutComments = text =>
  text
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
    .join('\n');

function parseJobs(text) {
  const jobs = {};
  let current = null;
  for (const line of text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length).split('\n')) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header) {
      current = { name: header[1], lines: [] };
      jobs[current.name] = current;
    } else if (current) current.lines.push(line);
  }
  return Object.fromEntries(
    Object.values(jobs).map(job => {
      const body = withoutComments(job.lines.join('\n'));
      const stepsAt = body.indexOf('\n    steps:\n');
      const steps = [];
      for (const line of stepsAt === -1 ? [] : body.slice(stepsAt).split('\n')) {
        if (line.startsWith('      - ')) steps.push([line]);
        else if (steps.length > 0) steps.at(-1).push(line);
      }
      const header = stepsAt === -1 ? body : body.slice(0, stepsAt);
      return [job.name, { name: job.name, header, steps: steps.map(lines => lines.join('\n')) }];
    })
  );
}

const JOBS = parseJobs(WORKFLOW);
const needsOf = job => [...(/^ {4}needs:(.*(?:\n {6}- .*)*)/m.exec(job.header)?.[1].matchAll(/[a-z][a-z0-9-]+/g) ?? [])].map(match => match[0]);
const stepsMatching = (job, pattern) => (JOBS[job]?.steps ?? []).filter(step => pattern.test(step));
const stepNameOf = step => /name: (.*)/.exec(step)?.[1] ?? step.split('\n')[0].trim();

test('one revision is resolved before any test job runs', () => {
  const resolver = JOBS['resolve-revision'];
  assert.ok(resolver, 'nightly.yml must define a resolve-revision job');
  assert.match(resolver.header, /outputs:\n\s+sha: \$\{\{ steps\.resolve\.outputs\.sha \}\}/, 'resolve-revision must expose its sha as a job output');
  assert.match(
    resolver.steps[0],
    /^ {10}ref: forestgeo-app-development$/m,
    'resolve-revision must check out forestgeo-app-development, the branch the nightly tests'
  );
  assert.match(resolver.steps.join('\n'), /git rev-parse HEAD/, 'resolve-revision must read the checked-out head');
  assert.match(resolver.steps.join('\n'), /-z "\$sha"[\s\S]*exit 1/, 'resolve-revision must fail when the sha is empty');
});

test('every other job needs the resolver and checks out the resolved sha', () => {
  const problems = [];
  for (const name of Object.keys(JOBS).filter(job => job !== 'resolve-revision')) {
    if (!needsOf(JOBS[name]).includes('resolve-revision')) problems.push(`${name}: needs must include resolve-revision`);
    for (const checkout of stepsMatching(name, /uses: actions\/checkout@v4/)) {
      if (!checkout.includes(RESOLVED_SHA_REF)) problems.push(`${name}: checkout must use ${RESOLVED_SHA_REF}`);
    }
    if (stepsMatching(name, /uses: actions\/checkout@v4/).length === 0) problems.push(`${name}: has no checkout step`);
  }
  assert.deepEqual(problems, [], 'jobs that do not test the resolved revision');
});

test('full-cypress runs on pinned Chrome 157 selected through E2E_BROWSER', () => {
  const chrome = stepsMatching('full-cypress', /uses: browser-actions\/setup-chrome@v1/);
  assert.equal(chrome.length, 1, 'full-cypress must set up Chrome with browser-actions/setup-chrome@v1');
  assert.match(chrome[0], /id: setup-chrome/);
  assert.match(chrome[0], /chrome-version: 157/);
  const [run] = stepsMatching('full-cypress', /npm run test:e2e:ci/);
  assert.ok(run, 'full-cypress must run npm run test:e2e:ci');
  assert.match(run, /E2E_BROWSER: \$\{\{ steps\.setup-chrome\.outputs\.chrome-path \}\}/, 'the run step must pass the pinned Chrome path as E2E_BROWSER');
});

test('every Cypress run step sets TEST_EVIDENCE_FILE and there are four of them', () => {
  const runs = TEST_JOBS.flatMap(job => stepsMatching(job, CYPRESS_RUN).map(step => ({ job, step })));
  const problems = runs
    .filter(({ step }) => !/TEST_EVIDENCE_FILE: \$\{\{ runner\.temp \}\}\/evidence\/[a-z-]+\.ndjson/.test(step))
    .map(({ job, step }) => `${job}: "${stepNameOf(step)}" lacks TEST_EVIDENCE_FILE`);
  if (runs.length !== 4) problems.push(`expected 4 Cypress run steps (full, real-DB, component, responsive component), found ${runs.length}`);
  assert.deepEqual(problems, []);
});

test('the real-DB suite runs through the Cypress CLI with the same config and browser', () => {
  assert.equal(stepsMatching('realdb-full', /cypress-io\/github-action/).length, 0, 'the Cypress action must not be used');
  const [run] = stepsMatching('realdb-full', /--config-file cypress\.realdb\.config\.cjs/);
  assert.ok(run, 'real-DB must run cypress with --config-file cypress.realdb.config.cjs');
  assert.match(run, /npx cypress run --e2e --config-file cypress\.realdb\.config\.cjs --browser electron --headless/);
});

test('every diagnostic step tees its output, and every step that pipes into tee declares shell: bash', () => {
  const problems = [];
  for (const job of TEST_JOBS) {
    for (const step of stepsMatching(job, DIAGNOSTIC_RUN).filter(step => !/nightly-evidence\.mjs|uses: actions\//.test(step))) {
      if (!/\| tee "\$RUNNER_TEMP\/evidence\//.test(step)) problems.push(`${job}: "${stepNameOf(step)}" does not tee its output to the evidence directory`);
    }
    for (const step of stepsMatching(job, /\| tee /)) {
      if (!/^ {8}shell: bash$/m.test(step)) problems.push(`${job}: "${stepNameOf(step)}" pipes into tee without shell: bash`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the real-DB readiness step keeps its retries and curl exit status', () => {
  const [readiness] = stepsMatching('realdb-full', /id: readiness/);
  assert.ok(readiness, 'the real-DB readiness step must have id: readiness');
  assert.match(readiness, /shell: bash/);
  assert.match(readiness, /--retry-all-errors/);
  assert.match(readiness, /\| tee "\$RUNNER_TEMP\/evidence\/realdb-readiness\.log"/);
});

test('the component job runs both commands, the responsive one after the standard run and with its own asset folders', () => {
  const steps = JOBS.component.steps;
  const standard = steps.findIndex(step => /npx cypress run --component 2>&1/.test(step));
  const responsive = steps.findIndex(step => /--config-file cypress\.responsive\.config\.cjs/.test(step));
  assert.ok(standard >= 0, 'component must run `npx cypress run --component`');
  assert.ok(responsive > standard, 'the responsive run must come after the standard run');
  assert.match(steps[responsive], /--component/);
  assert.match(steps[responsive], /screenshotsFolder=cypress\/screenshots\/responsive-component,videosFolder=cypress\/videos\/responsive-component/);
  assert.match(steps[responsive], /if: \$\{\{ !cancelled\(\) && steps\.cypress-install\.outcome == 'success' \}\}/);
});

test('stress writes its report to a known path and coverage writes vitest JSON, staying advisory', () => {
  const [stress] = stepsMatching('stress', /stress:workshop:local/);
  assert.match(stress ?? '', /STRESS_OUTPUT: test-results\/stress\/nightly-stress\.json/, 'stress must set STRESS_OUTPUT');
  const [coverage] = stepsMatching('coverage', /test:coverage/);
  assert.match(coverage ?? '', /--reporter=default --reporter=json --outputFile\.json="\$RUNNER_TEMP\/evidence\/coverage-vitest\.json"/);
  assert.match(JOBS.coverage.header, /continue-on-error: true/, 'coverage must stay advisory');
});

test('each label is recorded after an `if: always()` guard with revisions and outcome, and its record is uploaded', () => {
  const expectedLabels = {
    'full-cypress': ['full-cypress'],
    'realdb-full': ['realdb-full'],
    component: ['component', 'component-responsive'],
    stress: ['stress'],
    coverage: ['coverage']
  };
  const problems = [];
  for (const [job, labels] of Object.entries(expectedLabels)) {
    const records = stepsMatching(job, /nightly-evidence\.mjs record/);
    for (const label of labels) {
      const record = records.find(step => new RegExp(`--label ${label} `).test(step));
      if (!record) {
        problems.push(`${job}: no record step for ${label}`);
        continue;
      }
      if (!/^ {8}if: always\(\)$/m.test(record)) problems.push(`${job}: the ${label} record step must use if: always()`);
      for (const flag of ['--outcome', '--expected-revision', '--tested-revision', '--workflow-sha', '--out']) {
        if (!record.includes(flag)) problems.push(`${job}: the ${label} record step lacks ${flag}`);
      }
      const upload = stepsMatching(job, new RegExp(`name: nightly-evidence-${label}\\n`))[0];
      if (!upload || !/if: always\(\)/.test(upload)) problems.push(`${job}: ${label} record must be uploaded as nightly-evidence-${label} with if: always()`);
    }
  }
  assert.deepEqual(problems, []);
});

test('nightly-report needs every job, always runs, and reports even when nothing could be checked out', () => {
  const report = JOBS['nightly-report'];
  assert.ok(report, 'nightly.yml must define a nightly-report job');
  assert.deepEqual(needsOf(report).sort(), ['resolve-revision', ...TEST_JOBS].sort(), 'nightly-report must need the resolver and all five jobs');
  assert.match(report.header, /^ {4}if: always\(\)$/m, 'nightly-report must use if: always()');
  const steps = report.steps.join('\n');
  assert.match(report.steps[0], /id: checkout/, 'the report checkout needs id: checkout');
  assert.match(
    steps,
    /needs\.resolve-revision\.outputs\.sha == '' \|\| steps\.checkout\.outcome != 'success'/,
    'a fallback step must cover an empty sha or a failed checkout'
  );
  assert.match(steps, /jq -r/, 'the fallback lists job results with jq');
  assert.match(steps, /node --test scripts\/nightly-evidence\.test\.mjs scripts\/nightly-wiring\.test\.mjs/, 'the report self-tests the scripts');
  assert.match(steps, /nightly-evidence\.mjs summarize/);
  assert.match(steps, /pattern: nightly-evidence-\*/);
  assert.match(
    WORKFLOW,
    /^env:\n {2}WORKFLOW_SHA: \$\{\{ github\.workflow_sha \}\}$/m,
    'WORKFLOW_SHA must be github.workflow_sha, the sha of the running workflow file'
  );
  const [compare] = stepsMatching('nightly-report', /id: workflow-blob/);
  assert.match(compare ?? '', /git fetch --depth=1 origin "\$WORKFLOW_SHA"/, 'the comparison must fetch the running workflow file by WORKFLOW_SHA');
  const [download] = stepsMatching('nightly-report', /actions\/download-artifact@v4/);
  assert.match(download ?? '', /path: \$\{\{ runner\.temp \}\}\/records/, 'the records are downloaded to the folder summarize reads');
  assert.doesNotMatch(
    download ?? '',
    /merge-multiple: true/,
    'each artifact must stay in its own folder, or two records for one label overwrite each other unseen'
  );
  assert.match(steps, /--records "\$RUNNER_TEMP\/records"/);
});

test('the three Cypress configs register run evidence for the test types the nightly runs', () => {
  const expectedCalls = { 'cypress.config.cjs': 2, 'cypress.realdb.config.cjs': 1, 'cypress.responsive.config.cjs': 1 };
  const problems = [];
  for (const [file, calls] of Object.entries(expectedCalls)) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    if (!source.includes("require('./cypress/support/run-evidence.cjs')")) problems.push(`${file} does not require run-evidence.cjs`);
    const found = source.match(/registerRunEvidence\(on\)/g)?.length ?? 0;
    if (found !== calls) problems.push(`${file} calls registerRunEvidence(on) ${found} time(s), expected ${calls}`);
  }
  assert.deepEqual(problems, []);
});

test('what the nightly already did is still there', () => {
  assert.match(WORKFLOW, /cron: "0 7 \* \* \*"/);
  const timeouts = { 'full-cypress': 45, 'realdb-full': 30, component: 30, stress: 35, coverage: 25 };
  for (const [job, minutes] of Object.entries(timeouts)) assert.match(JOBS[job].header, new RegExp(`timeout-minutes: ${minutes}\\b`), `${job} timeout`);
  for (const job of ['full-cypress', 'realdb-full', 'stress']) assert.match(JOBS[job].header, /image: mysql:8\.0\.36/, `${job} keeps its MySQL service`);
  assert.equal(stepsMatching('full-cypress', /assert-default-e2e-suite\.mjs/).length, 1, 'the manifest step stays');
  assert.equal(stepsMatching('realdb-full', /Required real-DB spec/).length, 1, 'the real-DB discovery guard stays');
  const names = JOBS['realdb-full'].steps.map(stepNameOf);
  assert.ok(
    names.indexOf('Start Next dev server') >= 0 && names.indexOf('Start Next dev server') < names.indexOf('Wait for Next dev server'),
    'start before wait (#543)'
  );
  for (const artifact of ['nightly-cypress-videos', 'nightly-realdb-videos', 'nightly-component-videos', 'nightly-stress-results', 'nightly-coverage']) {
    assert.ok(WORKFLOW.includes(`name: ${artifact}\n`), `${artifact} is still uploaded`);
  }
});

const temporaryDirectories = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function browserArgumentOf(browserValue) {
  const directory = mkdtempSync(join(tmpdir(), 'forestgeo-e2e-ci-'));
  temporaryDirectories.push(directory);
  const argsFile = join(directory, 'cypress-args.txt');
  const fakes = {
    'start-server-and-test': 'exec sh -c "$3"',
    node: 'exit 0',
    cypress: 'printf "%s\\n" "$@" > "$CYPRESS_ARGS_FILE"'
  };
  for (const [name, body] of Object.entries(fakes)) {
    writeFileSync(join(directory, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(directory, name), 0o755);
  }
  const env = { PATH: `${directory}:${process.env.PATH}`, CYPRESS_ARGS_FILE: argsFile };
  if (browserValue !== undefined) env.E2E_BROWSER = browserValue;
  const result = spawnSync('sh', ['-c', PACKAGE_JSON.scripts['test:e2e:ci']], { encoding: 'utf8', env });
  assert.equal(result.status, 0, `the script must run through sh -c: ${result.stderr}`);
  return { args: readFileSync(argsFile, 'utf8').trimEnd().split('\n'), stdout: result.stdout };
}

test('test:e2e:ci defaults to chrome and passes E2E_BROWSER as exactly one argument', () => {
  assert.deepEqual(browserArgumentOf(undefined).args, ['run', '--e2e', '--headless', '--browser', 'chrome'], 'unset E2E_BROWSER keeps the old command line');
  const spaced = '/opt/Chrome 157/chrome';
  assert.deepEqual(browserArgumentOf(spaced).args, ['run', '--e2e', '--headless', '--browser', spaced], 'a path with a space stays one argument');
  const hostile = 'x"; echo INJECT; "';
  const injected = browserArgumentOf(hostile);
  assert.deepEqual(injected.args, ['run', '--e2e', '--headless', '--browser', hostile], 'shell metacharacters stay inert data in one argument');
  assert.equal(injected.stdout.includes('INJECT'), false, 'the value must not be executed');
});
