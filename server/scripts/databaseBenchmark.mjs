import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const composeFile = resolve(repositoryRoot, 'docker-compose.test.yml');
const composeArgs = ['compose', '-f', composeFile, '-p', `quickview-database-${Date.now()}-${process.pid}`];

const runCommand = (command, args) => new Promise((resolveRun, rejectRun) => {
  const child = spawn(command, args, { cwd: repositoryRoot, stdio: 'inherit' });
  child.once('error', rejectRun);
  child.once('close', (code) => resolveRun(code ?? 1));
});

const run = async () => {
  let failure;
  try {
    const downCode = await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
    if (downCode !== 0) throw new Error(`Could not reset benchmark Compose project (exit ${downCode}).`);

    const upCode = await runCommand('docker', [
      ...composeArgs,
      'up',
      '--build',
      '--wait',
      'mongo',
    ]);
    if (upCode !== 0) throw new Error(`MongoDB benchmark stack exited with code ${upCode}.`);

    const benchmarkCode = await runCommand('docker', [
      ...composeArgs,
      'run',
      '--rm',
      'verifier',
      'node',
      '/app/tests/load/database_benchmark.js',
    ]);
    if (benchmarkCode !== 0) throw new Error(`Database benchmark exited with code ${benchmarkCode}.`);
  } catch (error) {
    failure = error;
  } finally {
    await runCommand('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
  }

  if (failure) {
    console.error(`Database benchmark failed: ${failure.message}`);
    process.exitCode = 1;
  }
};

await run();
