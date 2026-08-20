import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const gatewayUrl = requiredUrl('GATEWAY_URL', 'http://127.0.0.1:8080');
const durationSeconds = positiveInteger('TRAFFIC_DURATION_SECONDS', 35, 30, 3_600);
const concurrency = positiveInteger('TRAFFIC_CONCURRENCY', 8, 1, 100);
const minimumCanarySuccesses = positiveInteger('MINIMUM_CANARY_SUCCESSES', 100, 1, 1_000_000);
const artifactPath = process.env.TRAFFIC_ARTIFACT_PATH?.trim();
const cart = {
  items: [
    { productId: 'sku-lamp', quantity: 1 },
    { productId: 'sku-chair', quantity: 2 },
  ],
};
const counts = {
  canary: 0,
  failures: 0,
  stable: 0,
  successful: 0,
  total: 0,
};
const startedAt = new Date();
const deadline = Date.now() + durationSeconds * 1_000;

async function sendTraffic() {
  while (Date.now() < deadline) {
    counts.total += 1;

    try {
      const response = await fetch(`${gatewayUrl}/checkout`, {
        body: JSON.stringify(cart),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        signal: globalThis.AbortSignal.timeout(5_000),
      });
      const channel = response.headers.get('x-releaseguard-channel');

      if (response.status !== 201 || (channel !== 'canary' && channel !== 'stable')) {
        counts.failures += 1;
        continue;
      }

      counts.successful += 1;
      counts[channel] += 1;
    } catch {
      counts.failures += 1;
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => sendTraffic()));

const summary = {
  ...counts,
  durationSeconds,
  endedAt: new Date().toISOString(),
  gatewayUrl,
  startedAt: startedAt.toISOString(),
};

if (counts.canary < minimumCanarySuccesses) {
  throw new Error(
    `Observed only ${counts.canary} successful canary requests; need at least ${minimumCanarySuccesses}.`,
  );
}

if (counts.failures > 0) {
  throw new Error(`Controlled traffic observed ${counts.failures} failed checkout requests.`);
}

if (artifactPath) {
  const absolutePath = resolve(artifactPath);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
}

console.log(JSON.stringify(summary));

function positiveInteger(name, fallback, minimum, maximum) {
  const value = Number(process.env[name] ?? fallback);

  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }

  return value;
}

function requiredUrl(name, fallback) {
  const value = process.env[name]?.trim() || fallback;

  try {
    return new URL(value).toString().replace(/\/$/, '');
  } catch {
    throw new Error(`${name} must be an absolute URL.`);
  }
}
