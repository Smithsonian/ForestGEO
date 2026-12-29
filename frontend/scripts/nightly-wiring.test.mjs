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

const ACTIVE_WORKFLOW = withoutComments(WORKFLOW);
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// One YAML `key: value` line at any indentation, tolerating a quoted value and a trailing comment.
const yamlEntry = (key, value) => new RegExp(`^\\s*(?:- )?${escapeRegExp(key)}:\\s*["']?${escapeRegExp(value)}["']?\\s*(?:#.*)?$`, 'm');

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

const temporaryDirectories = [];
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
    yamlEntry('ref', 'forestgeo-app-development'),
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
  assert.match(
    chrome[0],
    /id: setup-chrome/,
    'the Chrome setup step needs id: setup-chrome, because the run step reads steps.setup-chrome.outputs.chrome-path'
  );
  assert.match(chrome[0], /chrome-version: 157/, 'Chrome must be pinned to version 157, the version the nightly is verified on');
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
  assert.match(
    run,
    /npx cypress run --e2e --config-file cypress\.realdb\.config\.cjs --browser electron --headless/,
    'the real-DB run must be the command the Cypress action ran: npx cypress run --e2e --config-file cypress.realdb.config.cjs --browser electron --headless'
  );
});

test('every diagnostic step tees its output, and every step that pipes into tee declares shell: bash', () => {
  const problems = [];
  for (const job of TEST_JOBS) {
    for (const step of stepsMatching(job, DIAGNOSTIC_RUN).filter(step => !/nightly-evidence\.mjs|uses: actions\//.test(step))) {
      if (!/\| tee "\$RUNNER_TEMP\/evidence\//.test(step)) problems.push(`${job}: "${stepNameOf(step)}" does not tee its output to the evidence directory`);
    }
    for (const step of stepsMatching(job, /\| tee /)) {
      if (!yamlEntry('shell', 'bash').test(step)) problems.push(`${job}: "${stepNameOf(step)}" pipes into tee without shell: bash`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the real-DB readiness step keeps its retries and curl exit status', () => {
  const [readiness] = stepsMatching('realdb-full', /id: readiness/);
  assert.ok(readiness, 'the real-DB readiness step must have id: readiness');
  assert.match(readiness, yamlEntry('shell', 'bash'), "the readiness step needs shell: bash, so pipefail keeps curl's exit status through tee");
  assert.match(readiness, /--retry-all-errors/, 'the readiness step must keep retrying every error until the dev server answers (#543)');
  assert.match(
    readiness,
    /\| tee "\$RUNNER_TEMP\/evidence\/realdb-readiness\.log"/,
    "the readiness output must be tee'd to realdb-readiness.log for the evidence record"
  );
});

test('the component job runs both commands, the responsive one after the standard run and with its own asset folders', () => {
  const steps = JOBS.component.steps;
  const standard = steps.findIndex(step => /npx cypress run --component 2>&1/.test(step));
  const responsive = steps.findIndex(step => /--config-file cypress\.responsive\.config\.cjs/.test(step));
  assert.ok(standard >= 0, 'component must run `npx cypress run --component`');
  assert.ok(responsive > standard, 'the responsive run must come after the standard run');
  assert.match(steps[responsive], /--component/, 'the responsive command must be a component run');
  assert.match(
    steps[responsive],
    /screenshotsFolder=cypress\/screenshots\/responsive-component,videosFolder=cypress\/videos\/responsive-component/,
    "the responsive run needs its own screenshot and video folders, or it overwrites the standard run's assets"
  );
  assert.match(
    steps[responsive],
    /if: \$\{\{ !cancelled\(\) && steps\.cypress-install\.outcome == 'success' \}\}/,
    'the responsive run must still run after a failed standard run, but not after a cancellation or a failed Cypress install'
  );
});

test('stress writes its report to a known path and coverage writes vitest JSON, staying advisory', () => {
  const [stress] = stepsMatching('stress', /stress:workshop:local/);
  assert.ok(stress, 'stress must have a step running stress:workshop:local');
  assert.match(stress, /STRESS_OUTPUT: test-results\/stress\/nightly-stress\.json/, 'stress must set STRESS_OUTPUT');
  const [coverage] = stepsMatching('coverage', /test:coverage/);
  assert.ok(coverage, 'coverage must have a step running test:coverage');
  assert.match(
    coverage,
    /--reporter=default --reporter=json --outputFile\.json="\$RUNNER_TEMP\/evidence\/coverage-vitest\.json"/,
    'coverage must write vitest JSON to the evidence directory, because the recorder reads the results from it'
  );
  assert.match(JOBS.coverage.header, /continue-on-error: true/, 'coverage must stay advisory');
});

const RECORDED_LABELS = {
  'full-cypress': ['full-cypress'],
  'realdb-full': ['realdb-full'],
  component: ['component', 'component-responsive'],
  stress: ['stress'],
  coverage: ['coverage']
};

test('each label is recorded after an `if: always()` guard with revisions and outcome, and its record is uploaded', () => {
  const problems = [];
  for (const [job, labels] of Object.entries(RECORDED_LABELS)) {
    const records = stepsMatching(job, /nightly-evidence\.mjs record/);
    for (const label of labels) {
      const record = records.find(step => new RegExp(`--label ${label} `).test(step));
      if (!record) {
        problems.push(`${job}: no record step for ${label}`);
        continue;
      }
      if (!yamlEntry('if', 'always()').test(record)) problems.push(`${job}: the ${label} record step must use if: always()`);
      for (const flag of ['--outcome', '--expected-revision', '--tested-revision', '--workflow-sha', '--out']) {
        if (!record.includes(flag)) problems.push(`${job}: the ${label} record step lacks ${flag}`);
      }
      const upload = stepsMatching(job, yamlEntry('name', `nightly-evidence-${label}`))[0];
      if (!upload || !yamlEntry('if', 'always()').test(upload))
        problems.push(`${job}: ${label} record must be uploaded as nightly-evidence-${label} with if: always()`);
    }
  }
  assert.deepEqual(problems, []);
});

const stepIdOf = step => /^\s+id: ([a-z0-9-]+)\s*$/m.exec(step)?.[1] ?? null;

test('every label is written, read for its outcome and uploaded under the same name, from the step that ran its tests', () => {
  const problems = [];
  for (const [job, labels] of Object.entries(RECORDED_LABELS)) {
    for (const label of labels) {
      const evidenceFile = `$RUNNER_TEMP/evidence/${label}.json`;
      const record = stepsMatching(job, /nightly-evidence\.mjs record/).find(step => new RegExp(`--label ${label} `).test(step));
      const runSteps = stepsMatching(job, new RegExp(`\\| tee "\\$RUNNER_TEMP/evidence/${escapeRegExp(label)}\\.log"`)).filter(
        step => !/nightly-evidence\.mjs/.test(step)
      );
      const upload = stepsMatching(job, yamlEntry('name', `nightly-evidence-${label}`))[0];
      if (!record) {
        problems.push(`${job}: no record step for ${label}`);
        continue;
      }
      if (!record.includes(`--out "${evidenceFile}"\n`))
        problems.push(`${job}: the ${label} record step must write --out "${evidenceFile}", the file the upload and the summary read`);
      if (runSteps.length !== 1) {
        problems.push(`${job}: exactly one step must run the ${label} tests and tee them to evidence/${label}.log, found ${runSteps.length}`);
      } else {
        const runId = stepIdOf(runSteps[0]);
        if (!runId || !record.includes(`RUN_OUTCOME: \${{ steps.${runId}.outcome }}`)) {
          problems.push(`${job}: the ${label} record step must take RUN_OUTCOME from steps.${runId}.outcome, the step that ran its tests`);
        }
      }
      if (!upload || !upload.includes(`path: \${{ runner.temp }}/evidence/${label}.json\n`)) {
        problems.push(
          `${job}: the nightly-evidence-${label} upload must have path: \${{ runner.temp }}/evidence/${label}.json, the file the record step wrote`
        );
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the workflow token is read-only: one workflow-level permissions block holding contents: read and no write scope', () => {
  const block = /^permissions:\n((?: {2}.*\n)+)/m.exec(ACTIVE_WORKFLOW)?.[1];
  assert.ok(block, 'nightly.yml needs a workflow-level permissions block, so no job inherits the repository default token');
  assert.deepEqual(
    block.trimEnd().split('\n'),
    ['  contents: read'],
    'the workflow token may read contents and nothing else: checkout, fetch and same-run artifacts need no more'
  );
  assert.doesNotMatch(ACTIVE_WORKFLOW, /^\s*permissions:\s*write-all/m, 'no job may widen the token to write-all');
  assert.doesNotMatch(ACTIVE_WORKFLOW, /^\s+[a-z-]+: write\s*$/m, 'no job may grant a write scope');
});

test('every nightly-evidence upload overwrites, so a re-run attempt replaces the earlier record instead of failing on it', () => {
  const problems = [];
  for (const job of Object.values(JOBS)) {
    for (const step of job.steps.filter(step => /uses: actions\/upload-artifact@v4/.test(step) && /^\s+name: nightly-evidence-/m.test(step))) {
      if (!yamlEntry('overwrite', 'true').test(step)) problems.push(`${job.name}: "${stepNameOf(step)}" must set overwrite: true`);
    }
  }
  assert.deepEqual(problems, []);
  const uploads = Object.values(JOBS).flatMap(job => job.steps.filter(step => /^\s+name: nightly-evidence-/m.test(step)));
  assert.equal(uploads.length, 6, 'expected six nightly-evidence-<label> uploads, one per label');
});

const runBodyOf = step => {
  const [, body] = step.split(/^\s+run: \|\n/m);
  const indent = /^ +/.exec(body)[0].length;
  return body
    .split('\n')
    .map(line => line.slice(indent))
    .join('\n');
};

const runFallback = workflow => {
  const [fallback] = stepsMatching('nightly-report', /name: Report that nothing could be read/);
  assert.ok(fallback, 'nightly-report must have a "Report that nothing could be read" step');
  const directory = mkdtempSync(join(tmpdir(), 'forestgeo-nightly-fallback-'));
  temporaryDirectories.push(directory);
  const summaryFile = join(directory, 'summary.md');
  const result = spawnSync('bash', ['-c', runBodyOf(fallback)], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_STEP_SUMMARY: summaryFile,
      EXPECTED_REVISION: '',
      WORKFLOW_SHA: workflow.sha,
      WORKFLOW_REF: workflow.ref,
      NEEDS_JSON: JSON.stringify({ 'resolve-revision': { result: 'failure' }, 'full-cypress': { result: 'skipped' }, coverage: { result: 'cancelled' } })
    }
  });
  return { result, summary: readFileSync(summaryFile, 'utf8') };
};

test('the report fallback names the workflow sha and ref, shows a skipped job as not started and still exits 1', () => {
  const { result, summary } = runFallback({ sha: 'workflowsha0123', ref: 'refs/heads/main' });
  assert.equal(result.status, 1, `the fallback must fail the job, got ${result.status}: ${result.stderr}`);
  assert.match(summary, /workflowsha0123/, 'the fallback report must name the workflow sha, so a reader knows which workflow file ran');
  assert.match(summary, /refs\/heads\/main/, 'the fallback report must name the workflow ref');
  assert.match(summary, /^\| full-cypress \| not started \(skipped\) \|$/m, 'a skipped test job is not started, with the raw result beside it');
  assert.match(summary, /^\| coverage \| cancelled \|$/m, 'a result other than skipped is shown as the job reported it');
  assert.match(summary, /^\| resolve-revision \| failure \|$/m, 'the resolver row is shown as the job reported it');
});

test('the report fallback prints a workflow ref and sha with Markdown and HTML characters escaped, on one line', () => {
  const { summary } = runFallback({ sha: 'abc_def*1', ref: 'refs/heads/fix/a&amp;b<b>*x*[a](b)\n# heading\r| cell' });
  const line = summary.split('\n').find(entry => entry.startsWith('- Workflow file:'));
  assert.equal(
    line,
    '- Workflow file: abc\\_def\\*1 on refs/heads/fix/a\\&amp;b\\<b\\>\\*x\\*\\[a\\](b) \\# heading \\| cell',
    'the workflow sha and ref must be backslash-escaped like escapeMarkdown and flattened to one line, so a branch name cannot render as Markdown or HTML'
  );
});

test('nightly-report needs every job, always runs, and reports even when nothing could be checked out', () => {
  const report = JOBS['nightly-report'];
  assert.ok(report, 'nightly.yml must define a nightly-report job');
  assert.deepEqual(needsOf(report).sort(), ['resolve-revision', ...TEST_JOBS].sort(), 'nightly-report must need the resolver and all five jobs');
  assert.match(report.header, yamlEntry('if', 'always()'), 'nightly-report must use if: always()');
  const steps = report.steps.join('\n');
  assert.match(report.steps[0], /id: checkout/, 'the report checkout needs id: checkout');
  assert.match(
    steps,
    /needs\.resolve-revision\.outputs\.sha == '' \|\| steps\.checkout\.outcome != 'success'/,
    'a fallback step must cover an empty sha or a failed checkout'
  );
  assert.match(steps, /jq -r/, 'the fallback lists job results with jq');
  assert.match(steps, /node --test scripts\/nightly-evidence\.test\.mjs scripts\/nightly-wiring\.test\.mjs/, 'the report self-tests the scripts');
  assert.match(steps, /nightly-evidence\.mjs summarize/, 'the report must render the summary with nightly-evidence.mjs summarize');
  assert.match(steps, /pattern: nightly-evidence-\*/, 'the report must download every nightly-evidence-* artifact');
  assert.match(
    ACTIVE_WORKFLOW,
    /^env:\n {2}WORKFLOW_SHA: ["']?\$\{\{ github\.workflow_sha \}\}["']?\s*(?:#.*)?$/m,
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
  assert.match(steps, /--records "\$RUNNER_TEMP\/records"/, 'summarize must read the folder the artifacts were downloaded to');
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
  assert.match(ACTIVE_WORKFLOW, /- cron: ["']0 7 \* \* \*["']\s*(?:#.*)?$/m, 'the schedule must stay 0 7 * * *');
  const timeouts = { 'full-cypress': 45, 'realdb-full': 30, component: 30, stress: 35, coverage: 25 };
  for (const [job, minutes] of Object.entries(timeouts)) assert.match(JOBS[job].header, new RegExp(`timeout-minutes: ${minutes}\\b`), `${job} timeout`);
  for (const job of ['full-cypress', 'realdb-full', 'stress']) assert.match(JOBS[job].header, /image: mysql:8\.0\.36/, `${job} keeps its MySQL service`);
  assert.equal(stepsMatching('full-cypress', /assert-default-e2e-suite\.mjs/).length, 1, 'the manifest step stays');
  const discoveryGuards = stepsMatching('realdb-full', /find .*-name '\*\.cy\.ts'/).filter(
    step => /csv-mapping-to-coremeasurements\.cy\.ts/.test(step) && /resolve-and-remove\.cy\.ts/.test(step) && /exit 1/.test(step)
  );
  assert.equal(discoveryGuards.length, 1, 'the real-DB discovery guard stays: it finds the specs, names both required ones and exits 1 when one is missing');
  const realdbSteps = JOBS['realdb-full'].steps;
  const startServer = realdbSteps.findIndex(step => /next dev/.test(step));
  const waitForServer = realdbSteps.findIndex(step => /\bcurl\b/.test(step));
  assert.ok(startServer >= 0, 'realdb-full must start the Next dev server itself (#543)');
  assert.ok(waitForServer > startServer, 'the curl readiness loop must run after the step that starts next dev (#543)');
  for (const artifact of ['nightly-cypress-videos', 'nightly-realdb-videos', 'nightly-component-videos', 'nightly-stress-results', 'nightly-coverage']) {
    assert.match(ACTIVE_WORKFLOW, yamlEntry('name', artifact), `${artifact} is still uploaded`);
  }
});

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
