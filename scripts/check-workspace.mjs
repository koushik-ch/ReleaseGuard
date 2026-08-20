import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const requiredPaths = [
  '.env.example',
  '.gitignore',
  '.nvmrc',
  'docker-compose.yml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'infrastructure/otel/collector.yaml',
  'docs/ReleaseGuard-Implementation-Specification-v2.md',
];

const missingPaths = requiredPaths.filter(path => !existsSync(resolve(path)));

if (missingPaths.length > 0) {
  throw new Error(`Workspace foundation is incomplete:\n${missingPaths.join('\n')}`);
}

const packageJson = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

if (packageJson.packageManager !== 'pnpm@11.12.0') {
  throw new Error('package.json must pin pnpm@11.12.0.');
}

if (packageJson.type !== 'module') {
  throw new Error('package.json must declare ESM with "type": "module".');
}

console.log('Workspace foundation is complete.');
