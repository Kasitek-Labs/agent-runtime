# ADR 0005: Versioning and release policy

> Status: accepted (unreleased)

## Context

The runtime is still being assembled into a complete product. Internal phase labels such as "Phase 1" and "Phase 2" describe implementation slices, not published versions. Assigning semantic versions or publishing packages before the product works end to end creates false expectations and avoidable upgrade churn.

## Decision

- The package remains at `version: 0.0.0` and `private: true` during pre-release development.
- No git tag, npm publish, changelog release, or semantic-version claim is made until the first end-to-end release is accepted.
- Internal phase labels are written as "Phase N (unreleased)" and are not package versions.
- The first end-to-end release sets the starting public version, tag, changelog entry, and package publication together.
- After that release, use semantic versioning:
  - breaking public contract change → major;
  - backward-compatible feature → minor;
  - backward-compatible fix → patch.

## Consequences

- `pnpm pack` still works for local verification, producing a `0.0.0` tarball.
- Accidental `npm publish` is blocked by `private: true` until the release step removes it.
- The first release decision is explicit and requires end-to-end evidence.

## Verification

- `pnpm verify` passes with the placeholder version.
- A release checklist is added when the first end-to-end milestone is ready.
