import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

const rootDirectory = new URL('..', import.meta.url).pathname;
const releaseId = 'e5eefb09-524d-43df-81d5-f2a7ec724e84';
const adminToken = 'local-step-3-admin-token';
const internalToken = 'local-step-3-routing-token';
const candidateVersion = 'v2.0.0-bad';

/** @type {Array<{ name: string, process: import('node:child_process').ChildProcess, output: string[] }>} */
const services = [];
/** @type {Array<{ bytes: number, contentType: string | undefined, path: string | undefined }>} */
const receivedSignals = [];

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

async function waitFor(condition, description) {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    try {
      if (await condition()) {
        return;
      }
    } catch {
      // A service can refuse connections until its Nest bootstrap completes.
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  throw new Error(`${description}.\n${serviceOutput()}`);
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  return { body: await response.json(), status: response.status };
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

const receiver = createServer((request, response) => {
  let bytes = 0;

  request.on('data', chunk => {
    bytes += chunk.length;
  });
  request.on('end', () => {
    receivedSignals.push({
      bytes,
      contentType: request.headers['content-type'],
      path: request.url,
    });
    response.writeHead(200).end();
  });
});

try {
  await new Promise((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', resolve);
  });
  const address = receiver.address();
  assert(address && typeof address === 'object');
  const otlpEndpoint = `http://127.0.0.1:${address.port}`;
  const telemetryEnvironment = {
    DEPLOYMENT_ENVIRONMENT: 'test',
    OTEL_BSP_SCHEDULE_DELAY: '250',
    OTEL_EXPORTER_OTLP_ENDPOINT: otlpEndpoint,
    TELEMETRY_ENABLED: 'true',
  };

  startService('inventory', 'apps/inventory/dist/main.js', {
    ...telemetryEnvironment,
    INVENTORY_DELAY_MS: '1',
    PORT: '18182',
    SERVICE_VERSION: 'v1.0.0',
  });
  await waitFor(
    async () => (await fetch('http://127.0.0.1:18182/inventory/health')).ok,
    'inventory did not become healthy',
  );

  startService('checkout-stable', 'apps/checkout/dist/main.js', {
    ...telemetryEnvironment,
    CHECKOUT_SCENARIO: 'good',
    INVENTORY_URL: 'http://127.0.0.1:18182',
    PORT: '18181',
    ROUTING_INTERNAL_TOKEN: internalToken,
    SERVICE_VERSION: 'v1.0.0',
  });
  startService('checkout-canary', 'apps/checkout/dist/main.js', {
    ...telemetryEnvironment,
    CHECKOUT_SCENARIO: 'bad',
    INVENTORY_URL: 'http://127.0.0.1:18182',
    PORT: '18183',
    ROUTING_INTERNAL_TOKEN: internalToken,
    SERVICE_VERSION: candidateVersion,
  });
  await Promise.all([
    waitFor(
      async () => (await fetch('http://127.0.0.1:18181/health')).ok,
      'stable checkout did not become healthy',
    ),
    waitFor(
      async () => (await fetch('http://127.0.0.1:18183/health')).ok,
      'canary checkout did not become healthy',
    ),
  ]);

  startService('gateway', 'apps/gateway/dist/main.js', {
    ...telemetryEnvironment,
    CANDIDATE_VERSION: candidateVersion,
    CHECKOUT_CANARY_URL: 'http://127.0.0.1:18183',
    CHECKOUT_STABLE_URL: 'http://127.0.0.1:18181',
    GATEWAY_ADMIN_TOKEN: adminToken,
    GATEWAY_INITIAL_GENERATION: '0',
    GATEWAY_SERVICE_VERSION: 'v0.1.0',
    PORT: '18180',
    ROUTING_INTERNAL_TOKEN: internalToken,
  });
  await waitFor(
    async () => (await fetch('http://127.0.0.1:18180/health')).ok,
    'gateway did not become healthy',
  );

  const traffic = await requestJson('http://127.0.0.1:18180/admin/traffic', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      releaseId,
      expectedGeneration: 0,
      expectedCandidateVersion: candidateVersion,
      stablePercentage: 0,
      canaryPercentage: 100,
    }),
  });
  assert.equal(traffic.status, 200);

  const successfulCheckout = await requestJson('http://127.0.0.1:18180/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ productId: 'sku-coffee', quantity: 1 }] }),
  });
  assert.equal(successfulCheckout.status, 201);

  const failedCheckout = await requestJson('http://127.0.0.1:18180/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ productId: 'not-a-valid-sku', quantity: 1 }] }),
  });
  assert.equal(failedCheckout.status, 502);

  await waitFor(
    () =>
      receivedSignals.some(signal => signal.path === '/v1/traces' && signal.bytes > 0) &&
      receivedSignals.some(signal => signal.path === '/v1/logs' && signal.bytes > 0),
    'OTLP receiver did not receive both trace and log protobuf payloads',
  );

  for (const signal of receivedSignals) {
    assert.equal(signal.contentType, 'application/x-protobuf');
  }

  console.log('Step 3 local telemetry emission verification passed.');
} catch (error) {
  console.error(error);
  console.error(serviceOutput());
  process.exitCode = 1;
} finally {
  await stopServices();
  await new Promise(resolve => receiver.close(resolve));
}
