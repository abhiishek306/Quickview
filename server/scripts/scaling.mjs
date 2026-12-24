import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const resultsDirectory = resolve(repositoryRoot, 'tests/load/.results');
const runId = `${Date.now()}-${process.pid}`;
const projectName = `quickview-scaling-${runId}`;
const composeArgs = ['compose', '--profile', 'scaling', '-f', composeFile, '-p', projectName];
const instances = [1, 2, 4];
const repetitions = Number.parseInt(process.env.K6_REPETITIONS || '5', 10);
const duration = process.env.K6_DURATION || '30s';
const maxAttemptsPerRun = 6;

const runCommand = (command, args, environment = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    stdio: 'inherit',
    env: { ...process.env, ...environment },
  });
  child.once('error', reject);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const captureCommand = (command, args, environment = {}) => new Promise((resolveOutput, reject) => {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...environment },
  });
  let output = '';
  let errorOutput = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { errorOutput += chunk; });
  child.once('error', reject);
  child.once('close', (code) => {
    if (code === 0) {
      resolveOutput(output);
    } else {
      reject(new Error(`${command} exited with code ${code}: ${errorOutput}`));
    }
  });
});

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const readSummary = async (id) => JSON.parse(
  await readFile(resolve(resultsDirectory, `${id}-k6-summary.json`), 'utf8'),
);

const reportResults = async (results) => {
  const grouped = new Map(instances.map((count) => [count, []]));
  for (const result of results) {
    grouped.get(result.instances).push(await readSummary(result.runId));
  }

  const baseline = median(grouped.get(1).map((summary) => summary.metrics.http_reqs.values.rate));
  console.log(`\nBooking endpoint scaling: ${repetitions} verified runs per instance count; ${duration} each`);
  for (const count of instances) {
    const summaries = grouped.get(count);
    const rates = summaries.map((summary) => summary.metrics.http_reqs.values.rate);
    const p95s = summaries.map((summary) => (
      summary.metrics.successful_checkout_latency?.values?.['p(95)'] || 0
    ));
    const backendCounts = new Map();
    for (const result of results.filter((entry) => entry.instances === count)) {
      for (const [backend, requests] of Object.entries(result.backendCounts)) {
        backendCounts.set(backend, (backendCounts.get(backend) || 0) + requests);
      }
    }
    console.log(`${count} instance(s) upstreams: ${JSON.stringify(Object.fromEntries(backendCounts))}`);
    if (backendCounts.size !== count) {
      throw new Error(`Expected ${count} distinct API backends, observed ${backendCounts.size}.`);
    }

    console.log(
      `${count} instance(s): req/s median ${median(rates).toFixed(2)}, `
      + `range ${Math.min(...rates).toFixed(2)}-${Math.max(...rates).toFixed(2)}, `
      + `successful-checkout p95 median ${median(p95s).toFixed(2)}ms, `
      + `throughput improvement ${(median(rates) / baseline * 100 - 100).toFixed(1)}%`,
    );
    console.log(`  backend request counts: ${JSON.stringify(Object.fromEntries(backendCounts))}`);
  }
};

const run = async () => {
  let failure;
  const results = [];
  let runIndex = 0;
  let discardedRuns = 0;
  try {
    if (!Number.isInteger(repetitions) || repetitions < 5) {
      throw new Error('K6_REPETITIONS must be an integer of at least 5.');
    }
    await mkdir(resultsDirectory, { recursive: true });

    for (const count of instances) {
      const upCode = await runCommand('docker', [
        ...composeArgs,
        'up',
        '--build',
        '--wait',
        '--scale',
        `api=${count}`,
        'mongo',
        'redis',
        'api',
        'load-balancer',
      ], {
        K6_BASE_URL: 'http://load-balancer:8080',
        K6_SCENARIO: 'normal_booking_traffic',
        K6_DURATION: duration,
        K6_RUN_ID: `${runId}-setup-${count}`,
        API_REPLICA_COUNT: String(count),
      });
      if (upCode !== 0) throw new Error(`Could not start ${count}-instance scaling stack.`);
      const upstreamConfig = await captureCommand(
        'docker',
        [...composeArgs, 'exec', '-T', 'load-balancer', 'cat', '/etc/nginx/conf.d/default.conf'],
        { API_REPLICA_COUNT: String(count) },
      );
      const configuredBackends = [...upstreamConfig.matchAll(/^\s*server\s+([0-9.]+:\d+);/gm)]
        .map((match) => match[1]);
      if (configuredBackends.length !== count) {
        throw new Error(
          `Nginx configured ${configuredBackends.length} API backends for ${count} instances: ${configuredBackends.join(', ')}`,
        );
      }

      for (let trial = 0; trial < repetitions; trial += 1) {
        let accepted = false;
        for (let attempt = 1; attempt <= maxAttemptsPerRun && !accepted; attempt += 1) {
          const currentRunId = `${runId}-i${count}-r${trial + 1}-a${attempt}`;
          const environment = {
            K6_BASE_URL: 'http://load-balancer:8080',
            K6_RUN_ID: currentRunId,
            K6_RUN_INDEX: String(runIndex),
            K6_SCENARIO: 'normal_booking_traffic',
            K6_DURATION: duration,
            LOAD_TEST_RUN_RECOVERY: runIndex === 0 ? 'true' : 'false',
          };
          const k6Code = await runCommand('docker', [
            ...composeArgs,
            'run',
            '--rm',
            'k6',
            'run',
            '/scripts/performance.js',
          ], environment);
          if (k6Code !== 0) throw new Error(`Scaling run ${currentRunId} failed.`);

          const logs = await captureCommand('docker', [...composeArgs, 'logs', '--no-color', 'load-balancer'], environment);
          const runPattern = new RegExp(`${currentRunId}\\s+([^\\s]+)\\s+(\\d{3})\\s+([^\\s]+)`, 'g');
          const backendCounts = new Map();
          const statusCounts = new Map();
          for (const match of logs.matchAll(runPattern)) {
            for (const backend of match[1].split(',').map((address) => address.trim())) {
              backendCounts.set(backend, (backendCounts.get(backend) || 0) + 1);
            }
            statusCounts.set(match[2], (statusCounts.get(match[2]) || 0) + 1);
          }
          if (backendCounts.size === 0) {
            throw new Error(`No load-balancer backend addresses were captured for ${currentRunId}.`);
          }

          const verifyCode = await runCommand('docker', [...composeArgs, 'run', '--rm', 'verifier'], environment);
          runIndex += 1;
          if (verifyCode !== 0) {
            discardedRuns += 1;
            console.error(
              `Discarding unverified run ${currentRunId}; response statuses: `
              + JSON.stringify(Object.fromEntries(statusCounts)),
            );
            if (attempt === maxAttemptsPerRun) {
              throw new Error(`Could not obtain a verified run ${trial + 1} at ${count} instance(s) after ${attempt} attempts.`);
            }
            continue;
          }

          results.push({
            instances: count,
            runId: currentRunId,
            backendCounts: Object.fromEntries(backendCounts),
            statusCounts: Object.fromEntries(statusCounts),
          });
          accepted = true;
        }
      }
    }
    await reportResults(results);
    console.log(`Discarded unverified attempts: ${discardedRuns}`);
  } catch (error) {
    failure = error;
  } finally {
    const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
    if (downCode !== 0 && !failure) failure = new Error(`Scaling stack teardown exited with code ${downCode}.`);
  }

  if (failure) {
    console.error(`Scaling benchmark failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();
