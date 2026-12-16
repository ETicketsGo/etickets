# Dependency alert triage (2026-12-15)

GitHub Dependabot listed 30 open alerts on `main`: 7 high, 19 medium, 4 low. None is in code we
wrote; all are libraries. Triage = how exposed we really are, and the fix.

## High (7)

| Package (version in use)                                  | Where                                            | Real exposure                                                                                                                                                                                                                                                                      | Action                                                                                                                                                                                      |
| --------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| zod 3.25.76 (4 alerts: api, mobile, validation, lockfile) | Request validation                               | Memory use when validating a huge array against a size rule. The API caps every request body before validation (`apps/api/src/common/request-limits.ts`, wired in `main.ts`), so an attacker cannot send the oversized input. The mobile app only validates our own API responses. | Low real risk. The only fixed version is zod 4 (a major upgrade touching every schema). Planned as its own PR after launch; alerts dismissed as "tolerable risk" with this note until then. |
| postcss 8.4.31 inside `next` (2 alerts)                   | Build time only (CSS compile)                    | Needs an attacker-controlled CSS source map during our own build. Not reachable at runtime.                                                                                                                                                                                        | Fixed when Next.js ships a newer postcss; upgrade Next.js in the next routine dependency PR.                                                                                                |
| decode-uri-component 0.2.2                                | `expo-router` > `query-string` in the mobile app | Slow decoding of a crafted link, on the user's own phone only. No server exposure.                                                                                                                                                                                                 | npm `overrides` to the fixed version if expo-router accepts it; otherwise wait for the Expo SDK upgrade.                                                                                    |

## Medium (19) and low (4)

All transitive. Groups:

- **Dev/test only, never shipped:** `@vitest/mocker` (2), `fast-uri` (4). Fix with a routine
  upgrade of vitest / ajv.
- **Build tools:** `terser`, `postcss` (2), `postcss-selector-parser`, `glob` (3), `minimatch`
  (2), `js-yaml`. Not reachable by users. Routine upgrade.
- **Runtime, server side:** `fast-xml-parser` (2; AWS SDK - parses AWS's own responses),
  `protobufjs` (2; OpenTelemetry/Google libraries - our own telemetry), `uuid` (2; we never pass
  a buffer to v3/v5/v6). Low real risk; routine upgrade.

## Plan

1. One routine dependency PR: `npm update` within allowed ranges plus targeted `overrides` for
   the transitive packages above; full CI; deploy to QA with the next release. Expected to clear
   most medium/low alerts and the decode-uri-component alert.
2. Next.js patch upgrade in the same or the following PR (clears the postcss alerts).
3. zod 4 migration after launch as its own PR.
4. Keep Dependabot alerts on; review monthly in the launch tracker.
