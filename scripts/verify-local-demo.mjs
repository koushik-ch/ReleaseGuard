import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const rootDirectory = new URL('..', import.meta.url).pathname;
const releaseId = 'e5eefb09-524d-43df-81d5-f2a7ec724e84';
const adminToken = 'local-step-2-admin-token';
const internalToken = 'local-step-2-routing-token';
const candidateVersion = 'v2.0.0-bad';

/** @type {Array<{ name: string, process: import('node:child_process').ChildProcess, output: string[] }>} */
const services = [];

function startService(name, relativeEntrypoint, environment) {
  const output = [];
  const child = spawn(process.execPath, [relativeEntrypoint], {
    cwd: rootDirectory,
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', chunk => output.push(chunk.toString()));
  }

  services.push({ name, process: child, output });
}

async function waitForHealth(name, url) {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);

      if (response.ok) {
        return;
      }
    } catch {
      // The server is still starting.
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  throw new Error(`${name} did not become healthy.\n${serviceOutput()}`);
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  return { body, headers: response.headers, status: response.status };
}

function serviceOutput() {
  return services.map(({ name, output }) => `--- ${name} ---\n${output.join('')}`).join('\n');
}

async function stopServices() {
  for (const service of services) {
    if (!service.process.killed) {
      service.process.kill('SIGTERM');
    }
  }

  await Promise.all(
    services.map(
      service =>
        new Promise(resolve => {
          service.process.once('exit', resolve);
          setTimeout(resolve, 1_000).unref();
        }),
    ),
  );
}

try {
  startService('inventory', 'apps/inventory/dist/main.js', {
    INVENTORY_DELAY_MS: '1',
    PORT: '18082',
    SERVICE_VERSION: 'v1.0.0',
    TELEMETRY_ENABLED: 'false',
  });
  await waitForHealth('inventory', 'http://127.0.0.1:18082/inventory/health');

  startService('checkout-stable', 'apps/checkout/dist/main.js', {
    CHECKOUT_SCENARIO: 'good',
    INVENTORY_URL: 'http://127.0.0.1:18082',
    PORT: '18081',
    ROUTING_INTERNAL_TOKEN: internalToken,
    SERVICE_VERSION: 'v1.0.0',
    TELEMETRY_ENABLED: 'false',
  });
  startService('checkout-canary', 'apps/checkout/dist/main.js', {
    CHECKOUT_SCENARIO: 'bad',
    INVENTORY_URL: 'http://127.0.0.1:18082',
    PORT: '18083',
    ROUTING_INTERNAL_TOKEN: internalToken,
    SERVICE_VERSION: candidateVersion,
    TELEMETRY_ENABLED: 'false',
  });
  await Promise.all([
    waitForHealth('checkout-stable', 'http://127.0.0.1:18081/health'),
    waitForHealth('checkout-canary', 'http://127.0.0.1:18083/health'),
  ]);

  startService('gateway', 'apps/gateway/dist/main.js', {
    CANDIDATE_VERSION: candidateVersion,
    CHECKOUT_CANARY_URL: 'http://127.0.0.1:18083',
    CHECKOUT_STABLE_URL: 'http://127.0.0.1:18081',
    GATEWAY_ADMIN_TOKEN: adminToken,
    GATEWAY_INITIAL_GENERATION: '0',
    GATEWAY_SERVICE_VERSION: 'v0.1.0',
    PORT: '18080',
    ROUTING_INTERNAL_TOKEN: internalToken,
    TELEMETRY_ENABLED: 'false',
  });
  await waitForHealth('gateway', 'http://127.0.0.1:18080/health');

  const firstUpdate = await requestJson('http://127.0.0.1:18080/admin/traffic', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      releaseId,
      expectedGeneration: 0,
      expectedCandidateVersion: candidateVersion,
      stablePercentage: 80,
      canaryPercentage: 20,
    }),
  });
  assert.equal(firstUpdate.status, 200);
  assert.deepEqual(firstUpdate.body, {
    releaseId,
    generation: 1,
    candidateVersion,
    stablePercentage: 80,
    canaryPercentage: 20,
  });

  const staleUpdate = await requestJson('http://127.0.0.1:18080/admin/traffic', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      releaseId,
      expectedGeneration: 0,
      expectedCandidateVersion: candidateVersion,
      stablePercentage: 70,
      canaryPercentage: 30,
    }),
  });
  assert.equal(staleUpdate.status, 409);
  assert.equal(staleUpdate.body.code, 'STALE_DEPLOYMENT');
  assert.equal(staleUpdate.body.message, 'Expected generation 0, current generation is 1.');

  const canaryOnlyUpdate = await requestJson('http://127.0.0.1:18080/admin/traffic', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      releaseId,
      expectedGeneration: 1,
      expectedCandidateVersion: candidateVersion,
      stablePercentage: 0,
      canaryPercentage: 100,
    }),
  });
  assert.equal(canaryOnlyUpdate.status, 200);
  assert.equal(canaryOnlyUpdate.body.generation, 2);

  const checkout = await requestJson('http://127.0.0.1:18080/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      items: [
        { productId: 'sku-coffee', quantity: 1 },
        { productId: 'sku-mug', quantity: 2 },
      ],
    }),
  });
  assert.equal(checkout.status, 201);
  assert.equal(checkout.headers.get('x-releaseguard-channel'), 'canary');
  assert.equal(checkout.headers.get('x-releaseguard-generation'), '2');
  assert.equal(checkout.body.version, candidateVersion);
  assert.equal(checkout.body.scenario, 'bad');
  assert.equal(checkout.body.release.channel, 'canary');
  assert.equal(checkout.body.release.generation, '2');
  assert.equal(checkout.body.inventory.length, 2);

  console.log('Step 2 local service verification passed.');
} catch (error) {
  console.error(error);
  console.error(serviceOutput());
  process.exitCode = 1;
} finally {
  await stopServices();
}
