import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const resultsDirectory = resolve(repositoryRoot, 'tests/load/.results');
const runId = `${Date.now()}-${process.pid}`;
const projectName = `quickview-contention-${runId}`;
const composeArgs = ['compose', '-f', composeFile, '-p', projectName];
const runCommand = (command, args, environment = {}) => new Promise((resolveRun, rejectRun) => {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    stdio: 'inherit',
    env: { ...process.env, ...environment },
  });
  child.once('error', rejectRun);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const run = async () => {
  let failure;
  const summaries = [];

  try {
    await mkdir(resultsDirectory, { recursive: true });

    const upCode = await runCommand('docker', [
      ...composeArgs,
      'up',
      '--build',
      '--wait',
      'mongo',
      'redis',
      'api',
    ], { K6_RUN_ID: `${runId}-setup` });
    if (upCode !== 0) throw new Error(`Contention stack exited with code ${upCode}.`);

    for (let trial = 0; trial < 5; trial += 1) {
      const currentRunId = `${runId}-trial-${trial + 1}`;
      const environment = {
        K6_RUN_ID: currentRunId,
        K6_SCENARIO: 'seat_contention',
        K6_RUN_INDEX: '0',
        LOAD_TEST_RUN_RECOVERY: trial === 0 ? 'true' : 'false',
      };
      const k6Code = await runCommand('docker', [
        ...composeArgs,
        'run',
        '--rm',
        'k6',
        'run',
        '/scripts/seat_contention.js',
      ], environment);
      if (k6Code !== 0) throw new Error(`Contention k6 run ${trial + 1} exited with code ${k6Code}.`);

      const verifyCode = await runCommand(
        'docker',
        [...composeArgs, 'run', '--build', '--rm', 'verifier'],
        environment,
      );
      if (verifyCode !== 0) throw new Error(`Invariant verifier failed on contention run ${trial + 1}.`);
      summaries.push(JSON.parse(await readFile(
        resolve(resultsDirectory, `${currentRunId}-k6-summary.json`),
        'utf8',
      )));

      if (trial < 4) {
        const resetCode = await runCommand('docker', [
          ...composeArgs,
          'run',
          '--rm',
          'verifier',
          'node',
          '/app/tests/load/reset_contention_state.mjs',
        ], environment);
        if (resetCode !== 0) throw new Error(`Could not reset show state after contention run ${trial + 1}.`);
      }
    }

    const signedWebhookCode = await runCommand('docker', [
      ...composeArgs,
      'run',
      '--rm',
      'verifier',
      'node',
      '/app/tests/load/signed_webhook_test.mjs',
    ], { K6_RUN_ID: `${runId}-signed` });
    if (signedWebhookCode !== 0) throw new Error(`Signed webhook test exited with code ${signedWebhookCode}.`);

    const requestRates = summaries.map((summary) => summary.metrics.http_reqs?.values?.rate || 0);
    const conflicts = summaries.map((summary) => summary.metrics.contention_409?.values?.count || 0);
    console.log(
      `Contention (5 runs): requests/sec median ${median(requestRates).toFixed(2)}, `
      + `range ${Math.min(...requestRates).toFixed(2)}-${Math.max(...requestRates).toFixed(2)}; `
      + `409 count median ${median(conflicts)}, range ${Math.min(...conflicts)}-${Math.max(...conflicts)}.`,
    );
  } catch (error) {
    failure = error;
  } finally {
    try {
      const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
      if (downCode !== 0 && !failure) {
        failure = new Error(`Test volume teardown exited with code ${downCode}.`);
      }
    } catch (error) {
      if (!failure) failure = error;
    }
  }

  if (failure) {
    console.error(`Contention test lifecycle failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();