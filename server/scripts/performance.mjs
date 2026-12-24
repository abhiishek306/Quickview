import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const resultsDirectory = resolve(repositoryRoot, 'tests/load/.results');
const scenario = process.env.K6_SCENARIO || 'normal_booking_traffic';
const runId = `${Date.now()}-${process.pid}`;
const projectName = `quickview-performance-${runId}`;
const usesInngest = scenario === 'payment_expiry_race';
const composeArgs = [
  'compose',
  ...(usesInngest ? ['--profile', 'inngest-test'] : []),
  '-f',
  composeFile,
  '-p',
  projectName,
];
const repetitions = Number.parseInt(process.env.K6_REPETITIONS || '5', 10);
const duration = process.env.K6_DURATION || '60s';
const holdTtlMs = 2000;

const runCommand = (command, args, environment = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    stdio: 'inherit',
    env: { ...process.env, ...environment },
  });
  child.once('error', reject);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const reportRepeatedRuns = async (runIds) => {
  const summaries = await Promise.all(runIds.map(async (id) => (
    JSON.parse(await readFile(resolve(resultsDirectory, `${id}-k6-summary.json`), 'utf8'))
  )));
  const metrics = [
    ['Requests/sec', (summary) => summary.metrics.http_reqs?.values?.rate],
    ['Successful checkout p95 (ms)', (summary) => summary.metrics.successful_checkout_latency?.values?.['p(95)']],
    ['Successful checkout p99 (ms)', (summary) => summary.metrics.successful_checkout_latency?.values?.['p(99)']],
    ['Request p95 (ms)', (summary) => summary.metrics.http_req_duration?.values?.['p(95)']],
    ['Request p99 (ms)', (summary) => summary.metrics.http_req_duration?.values?.['p(99)']],
  ];

  console.log(`\n${scenario}: ${summaries.length} isolated runs`);
  for (const [label, readValue] of metrics) {
    const values = summaries.map(readValue).filter(Number.isFinite);
    if (values.length !== summaries.length) {
      console.log(`${label}: unavailable in one or more summaries`);
      continue;
    }
    console.log(`${label}: median ${median(values).toFixed(2)}, range ${Math.min(...values).toFixed(2)}-${Math.max(...values).toFixed(2)}`);
  }
};

const run = async () => {
  let failure;
  const completedRunIds = [];
  try {
    if (!Number.isInteger(repetitions) || repetitions < 5) {
      throw new Error('K6_REPETITIONS must be an integer of at least 5.');
    }
    await mkdir(resultsDirectory, { recursive: true });

    const baseEnvironment = {
      K6_RUN_ID: `${runId}-setup`,
      K6_SCENARIO: scenario,
      K6_DURATION: duration,
      ENABLE_LOAD_TEST_INNGEST: String(usesInngest),
      LOAD_TEST_HOLD_TTL_MS: String(holdTtlMs),
      INNGEST_DEV: 'http://inngest:8288',
      LOAD_TEST_RUN_RECOVERY: 'false',
    };
    const services = ['mongo', 'redis', 'api'];
    if (usesInngest) services.push('inngest');
    const upCode = await runCommand('docker', [
      ...composeArgs,
      'up',
      '--build',
      '--wait',
      ...services,
    ], baseEnvironment);
    if (upCode !== 0) throw new Error(`Performance stack exited with code ${upCode}.`);

    for (let index = 0; index < repetitions; index += 1) {
      const currentRunId = `${runId}-${index + 1}`;
      const environment = {
        K6_RUN_ID: currentRunId,
        K6_RUN_INDEX: String(index),
        K6_SCENARIO: scenario,
        K6_DURATION: duration,
        ENABLE_LOAD_TEST_INNGEST: String(usesInngest),
        LOAD_TEST_HOLD_TTL_MS: String(holdTtlMs),
        INNGEST_DEV: 'http://inngest:8288',
        LOAD_TEST_RUN_RECOVERY: index === 0 ? 'true' : 'false',
      };
      const k6Code = await runCommand('docker', [
        ...composeArgs,
        'run',
        '--rm',
        'k6',
        'run',
        '/scripts/performance.js',
      ], environment);
      if (k6Code !== 0) throw new Error(`k6 run ${index + 1} exited with code ${k6Code}.`);

      const verifyCode = await runCommand('docker', [...composeArgs, 'run', '--rm', 'verifier'], environment);
      if (verifyCode !== 0) throw new Error(`DB invariant verification failed for run ${index + 1}.`);
      completedRunIds.push(currentRunId);
    }
    await reportRepeatedRuns(completedRunIds);
  } catch (error) {
    failure = error;
  } finally {
    const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
    if (downCode !== 0 && !failure) failure = new Error(`Test volume teardown exited with code ${downCode}.`);
  }

  if (failure) {
    console.error(`Performance test lifecycle failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();
