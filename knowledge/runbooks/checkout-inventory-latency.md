---
id: checkout-inventory-latency
title: Checkout inventory latency investigation
service: checkout-service
tags: [latency, inventory, canary]
last_reviewed: 2026-08-17
owner: platform
---

# Scope

Use this reference when a canary checkout release shows elevated tail latency
and inventory spans dominate the critical path. Treat telemetry and the
deterministic policy report as the source of live incident facts.

# Safe investigation sequence

Compare candidate and stable p95/p99 latency for the same closed-open window.
Inspect the bounded inventory operation aggregate and sanitized error-signature
counts. Confirm that the candidate image digest and deployment generation match
the report before escalating the dependency owner.

# Escalation signal

If inventory operation latency rises with the candidate while stable traffic is
healthy, collect the cited aggregates and page the inventory on-call through the
normal incident process. This runbook does not authorize traffic changes.
