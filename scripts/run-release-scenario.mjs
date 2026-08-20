import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, relative, resolve } from 'node:path';

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argumentsByName = parseArguments(process.argv.slice(2));
const phase = argumentsByName.phase ?? 'prepare';
const scenario = argumentsByName.scenario ?? process.env.RELEASEGUARD_SCENARIO ?? 'bad';
const artifactPath = insideWorkspace(
  argumentsByName.artifact ??
    process.env.RELEASEGUARD_ARTIFACT_PATH ??
    'artifacts/releaseguard-release.json',
);
const fileEnvironment = await loadEnvironmentFile(resolve(rootDirectory, '.env'));
const environment = { ...fileEnvironment, ...process.env };

try {
  if (phase === 'prepare') {
    await prepareRelease();
  } else if (phase === 'finalize') {
    await finalizeRelease();
  } else {
    throw new Error('--phase must be prepare or finalize.');
  }
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
}

async function prepareRelease() {
  assertScenario(scenario);
  const apiUrl = requiredUrl('RELEASEGUARD_API_URL', 'http://127.0.0.1:3000');
  const gatewayUrl = requiredUrl('GATEWAY_URL', 'http://127.0.0.1:8080');
  const apiToken = requiredValue('RELEASEGUARD_JENKINS_TOKEN');
  const gatewayToken = requiredValue('GATEWAY_ADMIN_TOKEN');
  const checkoutImage = requiredValue('CHECKOUT_IMAGE');
  const baselineVersion = requiredValue('BASELINE_VERSION');
  const buildNumber = environment.BUILD_NUMBER?.trim() || 'local';
  const candidateVersion =
    environment.RELEASEGUARD_CANDIDATE_VERSION?.trim() || `v2.0.0-${scenario}-${buildNumber}`;
  const candidateImage = `${checkoutImage}:${candidateVersion}`;

  console.log(`[prepare] Building ${candidateImage} with the ${scenario} behavior baked in.`);
  await run('docker', [
    'build',
    '--build-arg',
    `CHECKOUT_SCENARIO=${scenario}`,
    '--build-arg',
    `SERVICE_VERSION=${candidateVersion}`,
    '--file',
    'apps/checkout/Dockerfile',
    '--tag',
    candidateImage,
    '.',
  ]);

  const composeEnvironment = { ...environment, CANDIDATE_VERSION: candidateVersion };
  console.log('[prepare] Recreating the canary and gateway from the selected candidate image.');
  await run(
    'docker',
    ['compose', 'up', '-d', '--no-build', '--force-recreate', 'checkout-canary', 'gateway'],
    composeEnvironment,
  );
  await waitFor(
    async () => (await getJson(`${gatewayUrl}/health`)).response.ok,
    'Gateway did not become healthy after candidate deployment.',
  );
  await waitForApi(apiUrl);

  const candidateImageId = (
    await run('docker', ['image', 'inspect', '--format', '{{.Id}}', candidateImage])
  ).trim();
  const canaryContainerId = (
    await run('docker', ['compose', 'ps', '-q', 'checkout-canary'], composeEnvironment)
  ).trim();
  const runningImageId = (
    await run('docker', ['inspect', '--format', '{{.Image}}', canaryContainerId])
  ).trim();

  if (candidateImageId !== runningImageId) {
    throw new Error(
      `Checkout canary is ${runningImageId}, expected the newly built image ${candidateImageId}.`,
    );
  }

  const identityOutput = await run(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'checkout-canary',
      'node',
      '-e',
      "fetch('http://127.0.0.1:8081/identity').then(response => response.json()).then(value => process.stdout.write(JSON.stringify(value)))",
    ],
    composeEnvironment,
  );
  const identity = parseJson(identityOutput, 'checkout identity');

  if (identity.version !== candidateVersion || identity.scenario !== scenario) {
    throw new Error('Checkout canary identity does not match the candidate image build arguments.');
  }

  const gatewayHealth = (await getJson(`${gatewayUrl}/health`)).body;

  if (gatewayHealth.routing?.candidateVersion !== candidateVersion) {
    throw new Error('Gateway candidate version does not match the deployed candidate image.');
  }

  const baselineImage = `${checkoutImage}:${baselineVersion}`;
  const baselineImageDigest = (
    await run('docker', ['image', 'inspect', '--format', '{{.Id}}', baselineImage])
  ).trim();
  const commitSha = await resolveSourceRevision(candidateImageId);
  console.log('[prepare] Creating the immutable release record and acquiring its lease.');
  const createResponse = await apiRequest(
    apiUrl,
    apiToken,
    '/v1/releases',
    'POST',
    {
      analysisWindowSeconds: 35,
      baselineImageDigest,
      baselineVersion,
      candidateImageDigest: candidateImageId,
      candidateVersion,
      canaryPercentage: 20,
      changeSummary: `Deterministic local ${scenario} scenario for build ${buildNumber}.`,
      commitSha,
      deploymentGeneration: gatewayHealth.routing.generation,
      jenkinsBuildNumber: buildNumber,
      jenkinsBuildUrl:
        environment.BUILD_URL?.trim() || 'http://localhost:8080/job/releaseguard/local/',
      policySnapshot: demoV1Policy(),
      policyVersion: 'demo-v1',
      scenario,
      service: 'checkout-service',
    },
    randomUUID(),
  );
  const release = createResponse.release;
  const releaseId = release.id;

  await transition(apiUrl, apiToken, releaseId, 'CREATED', 'CANARY_DEPLOYING');
  await transition(apiUrl, apiToken, releaseId, 'CANARY_DEPLOYING', 'WARMING_UP');
  const canaryRouting = await guardTraffic(gatewayUrl, gatewayToken, {
    canaryPercentage: 20,
    expectedCandidateVersion: candidateVersion,
    expectedGeneration: gatewayHealth.routing.generation,
    releaseId,
    stablePercentage: 80,
  });

  // Persist the rollback handle immediately after traffic changes. Jenkins'
  // post-failure handler can now restore 100/0 even if telemetry collection,
  // analysis, or the runner itself fails before a report exists.
  const activeArtifact = {
    apiUrl,
    baselineImageDigest,
    baselineVersion,
    candidateImageDigest: candidateImageId,
    candidateVersion,
    createdAt: new Date().toISOString(),
    gatewayGeneration: canaryRouting.generation,
    gatewayUrl,
    phase: 'canary-active',
    release,
    releaseId,
    scenario,
  };
  await writeArtifact(activeArtifact);

  await transition(apiUrl, apiToken, releaseId, 'WARMING_UP', 'COLLECTING');
  await apiRequest(apiUrl, apiToken, `/v1/releases/${releaseId}/deployment-confirmations`, 'POST', {
    action: 'CANARY_STARTED',
    candidateVersion,
    confirmedGeneration: canaryRouting.generation,
    expectedGeneration: gatewayHealth.routing.generation,
    stablePercentage: 80,
    canaryPercentage: 20,
  });

  const trafficArtifact = insideWorkspace(`artifacts/traffic-${releaseId}.json`);
  console.log('[prepare] Generating 35 seconds of controlled 80/20 checkout traffic.');
  const trafficOutput = await run(process.execPath, ['scripts/generate-demo-traffic.mjs'], {
    ...environment,
    GATEWAY_URL: gatewayUrl,
    MINIMUM_CANARY_SUCCESSES: '100',
    TRAFFIC_ARTIFACT_PATH: trafficArtifact,
    TRAFFIC_CONCURRENCY: '8',
    TRAFFIC_DURATION_SECONDS: '35',
  });
  const traffic = parseJson(trafficOutput, 'traffic summary');

  console.log('[prepare] Queueing the deterministic telemetry analysis.');
  await transition(apiUrl, apiToken, releaseId, 'COLLECTING', 'ANALYSIS_QUEUED');
  await apiRequest(apiUrl, apiToken, `/v1/releases/${releaseId}/analyses`, 'POST');
  const readyRelease = await waitForReport(apiUrl, apiToken, releaseId);
  const report = await apiRequest(apiUrl, apiToken, `/v1/releases/${releaseId}/report`, 'GET');

  if (!report.report?.decision?.verdict) {
    throw new Error('Release became report-ready without an immutable deterministic decision.');
  }

  console.log(`[prepare] Analysis completed with verdict ${report.report.decision.verdict}.`);

  const artifact = {
    ...activeArtifact,
    decision: report.report.decision,
    phase: 'prepared',
    release: readyRelease,
    report,
    traffic,
  };
  await writeArtifact(artifact);
  console.log(JSON.stringify(artifact, null, 2));
}

async function finalizeRelease() {
  const artifact = parseJson(await readFile(artifactPath, 'utf8'), 'release artifact');
  const apiUrl = requiredUrl('RELEASEGUARD_API_URL', artifact.apiUrl);
  const gatewayUrl = requiredUrl('GATEWAY_URL', artifact.gatewayUrl);
  const apiToken = requiredValue('RELEASEGUARD_JENKINS_TOKEN');
  const gatewayToken = requiredValue('GATEWAY_ADMIN_TOKEN');
  const requestedAction =
    argumentsByName.action ?? environment.RELEASEGUARD_FINAL_ACTION ?? 'ROLLBACK';
  const action = requestedAction.toUpperCase();

  if (action !== 'PROMOTE' && action !== 'ROLLBACK') {
    throw new Error('--action must be PROMOTE or ROLLBACK.');
  }

  const expectedStatus = action === 'PROMOTE' ? 'PROMOTED' : 'ROLLED_BACK';
  const recordedFinalStatus = artifact.final?.release?.status;

  const releaseId = requiredArtifactString(artifact, 'releaseId');
  const candidateVersion = requiredArtifactString(artifact, 'candidateVersion');
  const currentRelease = await apiRequest(apiUrl, apiToken, `/v1/releases/${releaseId}`, 'GET');
  let currentStatus = requiredArtifactString(currentRelease.release, 'status');
  const verdict = optionalArtifactString(artifact.decision, 'verdict');

  if (currentStatus === expectedStatus) {
    if (recordedFinalStatus && recordedFinalStatus !== expectedStatus) {
      throw new Error(
        `Artifact records ${recordedFinalStatus}, but the authoritative release state is ${expectedStatus}.`,
      );
    }

    if (recordedFinalStatus === expectedStatus) {
      console.log(
        `[finalize] Release is already ${expectedStatus}; preserving the recorded evidence.`,
      );
      return;
    }

    await writeRecoveredFinalArtifact(artifact, currentRelease.release);
    console.log(
      `[finalize] Release record is already ${expectedStatus}; recovered final evidence.`,
    );
    return;
  }

  if (
    currentStatus === 'PROMOTED' ||
    currentStatus === 'ROLLED_BACK' ||
    currentStatus === 'FAILED'
  ) {
    throw new Error(
      `Release is already terminal as ${currentStatus}, not requested ${expectedStatus}.`,
    );
  }

  if (currentStatus === 'REPORT_READY' && (verdict === 'HOLD' || verdict === 'INSUFFICIENT_DATA')) {
    await transition(apiUrl, apiToken, releaseId, 'REPORT_READY', 'AWAITING_APPROVAL');
    currentStatus = 'AWAITING_APPROVAL';
  }

  if (action === 'PROMOTE' && verdict !== 'PROMOTE' && currentStatus !== 'AWAITING_APPROVAL') {
    throw new Error(
      `${verdict ?? 'A release without a report'} cannot be promoted without approval.`,
    );
  }

  const mutationStatus = action === 'PROMOTE' ? 'PROMOTING' : 'ROLLING_BACK';
  console.log(`[finalize] Transitioning ${releaseId} to ${mutationStatus}.`);
  if (currentStatus !== mutationStatus) {
    await transition(apiUrl, apiToken, releaseId, currentStatus, mutationStatus);
  }
  const expectedGeneration = Number(artifact.gatewayGeneration);

  // Reconcile against the gateway before issuing a mutation. A network failure
  // after the gateway accepts a change must be recoverable: retrying with the
  // old generation would otherwise be rejected as stale even though the route
  // already reached its desired final state.
  const routing = await reconcileFinalTraffic(gatewayUrl, gatewayToken, {
    canaryPercentage: action === 'PROMOTE' ? 100 : 0,
    expectedCandidateVersion: candidateVersion,
    expectedGeneration,
    releaseId,
    stablePercentage: action === 'PROMOTE' ? 0 : 100,
  });
  const confirmation = await apiRequest(
    apiUrl,
    apiToken,
    `/v1/releases/${releaseId}/deployment-confirmations`,
    'POST',
    {
      action: action === 'PROMOTE' ? 'PROMOTION_CONFIRMED' : 'ROLLBACK_CONFIRMED',
      candidateVersion,
      confirmedGeneration: routing.generation,
      expectedGeneration,
      stablePercentage: action === 'PROMOTE' ? 0 : 100,
      canaryPercentage: action === 'PROMOTE' ? 100 : 0,
    },
  );

  if (confirmation.release?.status !== expectedStatus) {
    throw new Error(`Deployment confirmation did not finalize the release as ${expectedStatus}.`);
  }

  console.log(`[finalize] Gateway acknowledgement finalized the release as ${expectedStatus}.`);

  const finalized = {
    ...artifact,
    finalizedAt: new Date().toISOString(),
    phase: 'finalized',
    final: confirmation,
  };
  await writeArtifact(finalized);
  console.log(JSON.stringify(finalized, null, 2));
}

async function guardTraffic(gatewayUrl, token, body) {
  const { body: response, response: httpResponse } = await getJson(`${gatewayUrl}/admin/traffic`, {
    body: JSON.stringify(body),
    headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
    method: 'POST',
  });

  if (!httpResponse.ok) {
    throw new Error(`Gateway rejected guarded traffic update: ${JSON.stringify(response)}`);
  }

  if (
    response.releaseId !== body.releaseId ||
    response.candidateVersion !== body.expectedCandidateVersion ||
    response.stablePercentage !== body.stablePercentage ||
    response.canaryPercentage !== body.canaryPercentage ||
    response.generation !== body.expectedGeneration + 1
  ) {
    throw new Error('Gateway acknowledgement does not match the requested guarded traffic state.');
  }

  return response;
}

async function reconcileFinalTraffic(gatewayUrl, token, command) {
  const health = (await getJson(`${gatewayUrl}/health`)).body;
  const routing = health?.routing;

  if (!isRoutingSnapshot(routing)) {
    throw new Error('Gateway health response did not contain a valid routing snapshot.');
  }

  if (
    routing.releaseId === command.releaseId &&
    routing.candidateVersion === command.expectedCandidateVersion &&
    routing.stablePercentage === command.stablePercentage &&
    routing.canaryPercentage === command.canaryPercentage &&
    routing.generation === command.expectedGeneration + 1
  ) {
    console.log(
      '[finalize] Gateway already reflects the requested final routing; reconciling confirmation.',
    );
    return routing;
  }

  if (routing.generation !== command.expectedGeneration) {
    throw new Error(
      `Gateway generation ${routing.generation} cannot safely satisfy finalization expected at ${command.expectedGeneration}.`,
    );
  }

  return guardTraffic(gatewayUrl, token, command);
}

function isRoutingSnapshot(value) {
  return (
    value &&
    typeof value === 'object' &&
    (typeof value.releaseId === 'string' || value.releaseId === null) &&
    typeof value.candidateVersion === 'string' &&
    Number.isInteger(value.generation) &&
    Number.isInteger(value.stablePercentage) &&
    Number.isInteger(value.canaryPercentage) &&
    value.stablePercentage >= 0 &&
    value.stablePercentage <= 100 &&
    value.canaryPercentage >= 0 &&
    value.canaryPercentage <= 100 &&
    value.stablePercentage + value.canaryPercentage === 100
  );
}

async function transition(apiUrl, token, releaseId, expectedStatus, nextStatus) {
  const result = await apiRequest(apiUrl, token, `/v1/releases/${releaseId}/transitions`, 'POST', {
    expectedStatus,
    nextStatus,
  });

  if (result.release?.status !== nextStatus) {
    throw new Error(`Release ${releaseId} did not transition to ${nextStatus}.`);
  }

  return result.release;
}

async function waitForApi(apiUrl) {
  await waitFor(
    async () => (await getJson(`${apiUrl}/health`)).response.ok,
    'ReleaseGuard API did not become healthy.',
  );
}

async function waitForReport(apiUrl, token, releaseId) {
  const deadline =
    Date.now() + positiveInteger('RELEASEGUARD_REPORT_TIMEOUT_SECONDS', 180, 30, 1_800) * 1_000;

  while (Date.now() < deadline) {
    const response = await apiRequest(apiUrl, token, `/v1/releases/${releaseId}`, 'GET');
    const status = response.release?.status;

    if (status === 'REPORT_READY') {
      return response.release;
    }

    if (status === 'FAILED') {
      throw new Error(`Analysis failed for release ${releaseId}.`);
    }

    await wait(1_000);
  }

  throw new Error(`Timed out waiting for release ${releaseId} to reach REPORT_READY.`);
}

async function apiRequest(apiUrl, token, path, method, body, idempotencyKey) {
  const { body: responseBody, response } = await getJson(`${apiUrl}${path}`, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    method,
  });

  if (!response.ok) {
    throw new Error(`ReleaseGuard API ${method} ${path} failed: ${JSON.stringify(responseBody)}`);
  }

  return responseBody;
}

async function getJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: globalThis.AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  return { body: text.length === 0 ? {} : parseJson(text, `${url} response`), response };
}

async function run(command, args, commandEnvironment = environment) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: rootDirectory,
      env: commandEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        reject(new Error(`${command} ${args.join(' ')} exited ${code}: ${stderr || stdout}`));
      }
    });
  });
}

async function waitFor(condition, description) {
  const deadline = Date.now() + 120_000;

  while (Date.now() < deadline) {
    try {
      if (await condition()) {
        return;
      }
    } catch {
      // Services can refuse connections while their process starts.
    }

    await wait(500);
  }

  throw new Error(description);
}

function demoV1Policy() {
  return {
    absoluteMaxErrorRate: 0.02,
    absoluteMaxP95Ms: 500,
    criticalMaxErrorRate: 0.05,
    criticalP95IncreasePercent: 200,
    holdRiskScore: 30,
    maxErrorRateMultiplier: 3,
    minimumCanaryRequests: 100,
    minimumP99Requests: 1_000,
    rollbackRiskScore: 60,
    stableErrorRateFloor: 0.001,
    telemetryLagToleranceSeconds: 10,
    version: 'demo-v1',
  };
}

function parseArguments(values) {
  const output = {};

  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];

    if (!value.startsWith('--')) {
      throw new Error(`Unexpected argument: ${value}`);
    }

    const [name, inlineValue] = value.slice(2).split('=', 2);
    const nextValue = inlineValue ?? values[index + 1];

    if (!name || !nextValue || nextValue.startsWith('--')) {
      throw new Error(`Argument ${value} requires a value.`);
    }

    output[name] = nextValue;

    if (inlineValue === undefined) {
      index += 1;
    }
  }

  return output;
}

async function loadEnvironmentFile(path) {
  try {
    const contents = await readFile(path, 'utf8');
    const output = {};

    for (const line of contents.split(/\r?\n/u)) {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }

      const separator = trimmed.indexOf('=');

      if (separator <= 0) {
        throw new Error(`Invalid .env line: ${line}`);
      }

      output[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
    }

    return output;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      throw new Error('Create .env from .env.example before running a release scenario.');
    }

    throw error;
  }
}

function assertScenario(value) {
  if (value !== 'good' && value !== 'warning' && value !== 'bad') {
    throw new Error('Scenario must be good, warning, or bad.');
  }
}

function insideWorkspace(path) {
  const absolutePath = resolve(rootDirectory, path);

  if (relative(rootDirectory, absolutePath).startsWith('..')) {
    throw new Error('Artifact paths must remain inside the workspace.');
  }

  return absolutePath;
}

function parseJson(value, description) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${description} was not valid JSON.`);
  }
}

function requiredArtifactString(value, key) {
  const candidate = value?.[key];

  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new Error(`Release artifact is missing ${key}.`);
  }

  return candidate;
}

function optionalArtifactString(value, key) {
  const candidate = value?.[key];

  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

function requiredValue(name) {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} must be set.`);
  }

  return value;
}

function requiredUrl(name, fallback) {
  const value = environment[name]?.trim() || fallback;

  try {
    return new URL(value).toString().replace(/\/$/, '');
  } catch {
    throw new Error(`${name} must be an absolute URL.`);
  }
}

async function resolveSourceRevision(candidateImageId) {
  const jenkinsCommit = environment.GIT_COMMIT?.trim();

  if (jenkinsCommit) {
    return jenkinsCommit;
  }

  try {
    const revision = (await run('git', ['rev-parse', 'HEAD'])).trim();

    if (revision) {
      return revision;
    }
  } catch {
    // A newly initialized local workspace may not have its first commit yet.
  }

  // Do not invent a SHA: the locally built candidate image ID remains the
  // authoritative artifact identity when no source commit exists yet.
  const imageSha = candidateImageId.replace(/^sha256:/, '');

  if (!/^[a-f0-9]{64}$/.test(imageSha)) {
    throw new Error('Candidate image ID was not a SHA-256 identity.');
  }

  return `local-image:${imageSha}`;
}

function positiveInteger(name, fallback, minimum, maximum) {
  const value = Number(environment[name] ?? fallback);

  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }

  return value;
}

async function writeArtifact(value) {
  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function writeRecoveredFinalArtifact(artifact, release) {
  const finalized = {
    ...artifact,
    finalizedAt: new Date().toISOString(),
    phase: 'finalized',
    final: {
      recovered: true,
      release,
    },
  };

  await writeArtifact(finalized);
}

function wait(milliseconds) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
}
