import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const composeOverride = resolve(repositoryRoot, 'docker-compose.redis-test.yml');
const runId = `${Date.now()}-${process.pid}`;
const userPrefix = `redis-outage-${runId}`;
const projectName = `quickview-redis-outage-${runId}`;
const port = 4000 + Math.floor(Math.random() * 1000);
const composeArgs = ['compose', '-f', composeFile, '-f', composeOverride, '-p', projectName];
const trials = 5;
const baseUrl = `http://127.0.0.1:${port}`;
const environment = {
  ...process.env,
  K6_RUN_ID: runId,
  API_TEST_PORT: String(port),
  REDIS_TEST_USER_PREFIX: userPrefix,
  REDIS_TEST_TRIALS: String(trials),
};

const runCommand = (command, args) => new Promise((resolveRun, reject) => {
  const child = spawn(command, args, { cwd: repositoryRoot, stdio: 'inherit', env: environment });
  child.once('error', reject);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const waitForApiRecovery = async (timeoutMs = 30000) => {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const response = await fetch(`${baseUrl}/health/ready`).catch(() => null);
    if (response?.status === 200) return Date.now() - startedAt;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error('API did not recover its Redis connection within the timeout.');
};

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const run = async () => {
  let failure;
  const recoveryTimes = [];
  try {
    const upCode = await runCommand('docker', [
      ...composeArgs,
      'up',
      '--build',
      '--wait',
      'mongo',
      'redis',
      'api',
    ]);
    if (upCode !== 0) throw new Error('Redis interruption stack failed to start.');

    for (let trial = 1; trial <= trials; trial += 1) {
      const stopCode = await runCommand('docker', [...composeArgs, 'stop', 'redis']);
      if (stopCode !== 0) throw new Error(`Could not stop Redis for trial ${trial}.`);

      const duringOutage = await fetch(`${baseUrl}/api/booking/create`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-load-test-run': 'true',
          'x-load-test-user': `${userPrefix}-down-${trial}`,
        },
        body: JSON.stringify({
          showId: '66f000000000000000000001',
          selectedSeats: [`ZX${trial}`],
        }),
      });
      if (duringOutage.status !== 503) {
        throw new Error(`Expected HTTP 503 during Redis outage in trial ${trial}; received ${duringOutage.status}.`);
      }

      const startedAt = Date.now();
      const startCode = await runCommand('docker', [...composeArgs, 'start', 'redis']);
      if (startCode !== 0) throw new Error(`Could not restart Redis for trial ${trial}.`);
      await waitForApiRecovery();
      const recoveryTime = Date.now() - startedAt;

      const recovered = await fetch(`${baseUrl}/api/booking/create`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-load-test-run': 'true',
          'x-load-test-user': `${userPrefix}-up-${trial}`,
        },
        body: JSON.stringify({
          showId: '66f000000000000000000001',
          selectedSeats: [`ZY${trial}`],
        }),
      });
      if (recovered.status !== 200) {
        throw new Error(`Expected successful booking after Redis recovery in trial ${trial}; received ${recovered.status}.`);
      }
      recoveryTimes.push(recoveryTime);
      console.log(`Redis interruption trial ${trial}: outage HTTP ${duringOutage.status}, recovered in ${recoveryTime}ms.`);
    }

    const verifyCode = await runCommand('docker', [
      ...composeArgs,
      'run',
      '--rm',
      'verifier',
      'node',
      '/app/tests/load/redis_outage_invariants.mjs',
    ]);
    if (verifyCode !== 0) throw new Error('Redis outage database invariants failed.');
    console.log(
      `Redis recovery median: ${median(recoveryTimes)}ms; `
      + `range ${Math.min(...recoveryTimes)}-${Math.max(...recoveryTimes)}ms across ${trials} trials.`,
    );
  } catch (error) {
    failure = error;
  } finally {
    const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
    if (downCode !== 0 && !failure) failure = new Error('Redis interruption stack teardown failed.');
  }

  if (failure) {
    console.error(`Redis interruption benchmark failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();
