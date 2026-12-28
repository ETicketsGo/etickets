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

## Result (routine dependency PR, chore/dependency-alerts-2026-12)

Changes: lockfile refresh within ranges (vitest and @vitest/mocker 4.1.12, glob, minimatch 11.x, postcss
8.5.35 at top level), root `overrides` for `fast-uri`, `fast-xml-parser`, `protobufjs`, `terser`,
`postcss-selector-parser`, `glob@13`, `js-yaml@5`, and removal of the unused `uuid` + `@types/uuid`
dependencies from `apps/api` (nothing imports them).

Expected to close: `@vitest/mocker` (2), `fast-uri` (4), `fast-xml-parser` (2), `protobufjs` (2),
`terser`, `postcss-selector-parser`, the postcss top-level copy (alerts fixed at 8.5.x), `glob` and
`minimatch` copies that moved to fixed majors, the `apps/api` uuid manifest alert.

Remain, and why:

- `zod` (4): needs zod 4; deferred as documented above.
- `postcss` 8.4.31 inside `next` 15.5.29: no 15.5.x release bundles a fixed postcss and Next 16 is a
  major upgrade; waits for a Next patch or the Next 16 migration.
- `decode-uri-component` (2): the only fixed versions (0.5.x) are ESM-only, while `query-string` 7
  (under expo-router) loads it with `require`; an override could break the mobile bundle. Waits for
  the Expo SDK upgrade.
- `uuid` 9.0.1 under `gaxios` / `teeny-request`, `glob` 7.2.3 / 10.5.0, `minimatch` 3 / 9 / 10,
  `js-yaml` 3.15: pinned by their parents (Google libraries, jest, rimraf) to older majors; no
  safe override without breaking the parent. Dev/build tooling or Google client internals.
