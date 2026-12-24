import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const runId = `${Date.now()}-${process.pid}`;
const projectName = `quickview-inngest-${runId}`;
const composeArgs = ['compose', '--profile', 'inngest-test', '-f', composeFile, '-p', projectName];
const environment = {
  ...process.env,
  ENABLE_LOAD_TEST_INNGEST: 'true',
  LOAD_TEST_HOLD_TTL_MS: '2000',
  INNGEST_DEV: 'http://inngest:8288',
};

const runCommand = (command, args) => new Promise((resolveRun, reject) => {
  const child = spawn(command, args, { cwd: repositoryRoot, stdio: 'inherit', env: environment });
  child.once('error', reject);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const run = async () => {
  let failure;
  try {
    const upCode = await runCommand('docker', [
      ...composeArgs,
      'up',
      '--build',
      '--wait',
      'mongo',
      'redis',
      'api',
      'inngest',
    ]);
    if (upCode !== 0) throw new Error(`Inngest test stack exited with code ${upCode}.`);

    const testCode = await runCommand('docker', [
      ...composeArgs,
      'run',
      '--rm',
      'verifier',
      'node',
      '/app/tests/load/inngest_expiry_test.mjs',
    ]);
    if (testCode !== 0) throw new Error(`Inngest expiry verification exited with code ${testCode}.`);
  } catch (error) {
    failure = error;
  } finally {
    const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
    if (downCode !== 0 && !failure) failure = new Error(`Inngest test teardown exited with code ${downCode}.`);
  }

  if (failure) {
    console.error(`Inngest expiry test failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();
