---
id: checkout-safe-rollback
title: Checkout safe rollback review
service: checkout-service
tags: [rollback, policy, canary]
last_reviewed: 2026-08-17
owner: platform
---

# Scope

Use this reference after the deterministic release policy has returned a
rollback-oriented verdict. The Jenkins pipeline remains the only component
allowed to execute the guarded rollback flow.

# Review checklist

Verify the immutable candidate image digest, analysis window, policy reasons,
and confirmed routing generation. Preserve the report URL and selected evidence
identifiers for the incident record.

# Boundary

This reference cannot trigger rollback, promote traffic, restart a service, or
override the policy engine. It only describes what a reviewer should verify.
