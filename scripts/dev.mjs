import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const services = [
  {
    name: 'backend',
    cwd: resolve(rootDir, 'flowai-studio-backend'),
    args: ['run', 'start:dev'],
  },
  {
    name: 'frontend',
    cwd: resolve(rootDir, 'flowai-studio-frontend'),
    args: ['run', 'dev'],
  },
];

let shuttingDown = false;
let requestedExitCode = 0;

const children = services.map((service) => {
  const child = spawn(npmCommand, service.args, {
    cwd: service.cwd,
    env: process.env,
    stdio: 'inherit',
  });

  child.on('error', (error) => {
    console.error(`[${service.name}] Failed to start: ${error.message}`);
    shutdown(1);
  });

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
      console.error(`[${service.name}] Exited unexpectedly with ${reason}.`);
      shutdown(code || 1);
      return;
    }

    if (children.every((process) => process.exitCode !== null || process.signalCode !== null)) {
      process.exit(requestedExitCode);
    }
  });

  return child;
});

function shutdown(exitCode = 0) {
  if (shuttingDown) return;

  shuttingDown = true;
  requestedExitCode = exitCode;

  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }

  setTimeout(() => process.exit(requestedExitCode), 3_000);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
