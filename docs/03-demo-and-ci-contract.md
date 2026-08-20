# Demo and CI/CD Contract

## Local topology

```text
Jenkins agent
  |-- builds releaseguard/checkout:<candidate-version>@<digest>
  |-- deploys the candidate image to Compose
  |-- generates controlled checkout traffic
  |-- asks ReleaseGuard to analyze the captured window
  `-- reads report and performs the guarded deployment action

Gateway -> checkout-stable / checkout-canary -> inventory
              |                |
              `------- OTLP ---' -> Collector -> ClickHouse

ReleaseGuard API + worker -> PostgreSQL, Redis/BullMQ, ClickHouse
```

## Compose image contract

The stable and candidate services use distinct, explicit images:

```yaml
checkout-stable:
  image: releaseguard/checkout:${BASELINE_VERSION}
  pull_policy: never

checkout-canary:
  image: releaseguard/checkout:${CANDIDATE_VERSION}
  pull_policy: never
```

The deployment step runs `docker compose up -d --no-build --force-recreate
checkout-canary gateway` and verifies the running container image ID and
`service.version` against the release record. Checkout scenario and version are
Docker build arguments baked into the image; Compose does not override either.
`build:` may appear only in a developer convenience override, never in the
Jenkins deployment Compose file.

## Traffic mutation contract

Gateway traffic is control-plane state, not request-path state. It maintains an
in-memory routing snapshot that is updated from Redis/configuration changes;
the demo may refresh that snapshot periodically. The request path does not make
a Redis read.

The gateway's internal admin endpoint requires its own Jenkins-to-gateway token
and accepts:

```json
{
  "releaseId": "uuid",
  "expectedGeneration": 42,
  "expectedCandidateVersion": "build-184",
  "stablePercentage": 80,
  "canaryPercentage": 20
}
```

It atomically rejects a stale generation or mismatched active candidate with
`409 STALE_DEPLOYMENT`. A change is recorded in PostgreSQL as deployment
evidence. Promotion uses `0/100`; rollback uses `100/0`.

## Jenkins contract

- The pipeline uses `disableConcurrentBuilds()` or a service-scoped lock. A
  rejected concurrent release is explicit, never silently queued behind a stale
  deployment.
- The Jenkins agent, not the controller, invokes the Node scenario runner. Its
  HTTP client has a 10-second timeout and sends the Jenkins-scoped bearer
  credentials only to the local API and gateway.
- API JSON is provided with files or safe parameter construction; untrusted JSON
  is never interpolated into shell source.
- A local all-in-one Jenkins demo may mount Docker's socket only when clearly
  marked local-only. A production deployment would use scoped deployment
  credentials rather than Docker daemon access.

## Canonical pipeline sequence

```text
1. Checkout and test source.
2. Build and record immutable candidate image digest.
3. Deploy the exact candidate image at 0% traffic.
4. Create an idempotent ReleaseGuard release record.
5. Set guarded 80/20 traffic and wait for gateway acknowledgement.
6. Start the observation clock and generate traffic for its full duration.
7. Capture observation end and enqueue analysis.
8. Poll the immutable report until REPORT_READY or timeout.
9. PROMOTE: guarded 0/100 traffic promotion.
   HOLD or INSUFFICIENT_DATA: Jenkins human input with timeout; default rollback.
   ROLLBACK: guarded 100/0 traffic rollback and fail the build.
10. Verify the final routing state and archive the report URL as a build artifact.
```

Immediately after the gateway acknowledges 80/20, the runner writes a
`canary-active` artifact containing the release ID, candidate image ID, and
routing generation. Jenkins `post { failure { ... } }` uses that handle to
perform an emergency guarded rollback even if traffic generation or analysis
fails before the report is written. Finalization is idempotent for an artifact
that already records the requested terminal state.

The pipeline records the release ID, local immutable image content identifier,
generation, report, verdict, traffic evidence, and final traffic state under
`artifacts/`. In the local-only image build, Docker's `Image.Id` is the
immutable content identifier; it is not represented as a registry manifest
digest because the demo intentionally does not push to a registry.

A `ROLLED_BACK` terminal state deliberately marks the Jenkins deployment build
as failed after the rollback has been confirmed. This makes an automatically
safe rollback visible to CI users while preserving its immutable evidence.

## Scenario reproducibility

The Jenkins `SCENARIO` parameter is baked into a newly tagged candidate image
before deployment. It does not alter metrics after collection or seed
ReleaseGuard with an expected verdict. `good` uses a batch lookup, `warning`
adds 90ms before its batch lookup, and `bad` adds 600ms plus sequential lookup
fan-out. The generated cart has two items and traffic continues for the full
window, requiring at least 100 successful canary requests before analysis.
