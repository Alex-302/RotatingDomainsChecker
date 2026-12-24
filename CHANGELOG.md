# Changelog

This project follows Keep a Changelog structure with SemVer-oriented release numbers.

## [1.5.1] - 2026-07-23

### Fixed

- Antibot-accepted watchers with `force_search_ahead` and an unchanged canonical
  host no longer drop the collected additional working domains. The antibot branch
  in `src/index.ts` skipped replacement generation entirely when the canonical host
  matched `last_known_mirror` — even if `force_search_ahead` had discovered other
  pattern domains. Now replacements are generated whenever additional pattern domains
  exist, mirroring the non-antibot branch behavior.

- `$domain=` parameters with a single value (no `|` separator) did not receive
  additional domains from `force_search_ahead`. The single-value branch used
  `replaceDomain()` directly instead of `processDomainList()`, which is the
  only path that checks `additionalDomainsMap`. Switched to `processDomainList()`
  so that extra working domains are appended regardless of whether the value
  contains a pipe separator.

## [1.5.0] - 2026-06-16

### Added

- When `forceHeuristicOnCodes` match an error status code (e.g. 404, 500) and
  `probe_text` is configured, `HttpResolver.resolve()` now captures the response
  body and returns `success: true` if matched `finalBody`. This lets sites that serve
  identifiable content (e.g. branded 404 pages) be treated as working despite the
  non-2xx status, triggering the heuristic for further discovery.

## [1.4.6] - 2026-06-15

### Fixed

- The safety check in `replacer.ts` for `force_search_ahead` additional domains only
  prevented non-numeric-pattern domains from being added to numeric-pattern filter lines.
  Domains with a different base pattern but containing a digit (e.g. `sample002.xyz` on
  an `example{N}.com` line) passed through and contaminated the rule. Added a
  `matchesSamePattern()` check alongside `matchesNumericPattern()` in both the
  `additionalDomainsMap` build loop and `processDomainList()` step 5 so that cross-pattern
  domains are blocked from filter rules. Also updated `selectPatternAwareWorkingSet()` in
  `index.ts` to separate cross-pattern domains into a dedicated return field and log a
  warning when they are detected.

## [1.4.5] - 2026-06-10

### Fixed

- When a site was added manually to `watchers.yml` without any prior runtime state (no
  `success_since`, no `failed_since`), the first successful check never initialized
  `success_since`. All four success-branch guards only checked for domain change or
  failure→success recovery, but not for first-time initialization. Added `!site.success_since`
  to each guard so the timestamp is written on the first successful check regardless of
  domain change or prior failure state. The HDFilmCehennemi watcher with a manually-set
  `last_known_mirror` previously remained without `success_since` after a successful run; now
  it is correctly initialized.

## [1.4.4] - 2026-06-10

### Fixed

- When a site recovered from a failure state (`failed_since` present) but the effective new host
  was the same as the previous `last_known_mirror`, `updateSuccessSince` was skipped because the
  guard only checked for host changes. The failure fields (`failed_since`, `failed_days`,
  `potentially_dead`) were deleted without writing `success_since`, producing an inconsistent
  watcher state. Added `hadFailureBeforeThisRun` check to the replacement success branch so
  failure→success recovery with unchanged host correctly sets `success_since`.

## [1.4.3] - 2026-06-10

### Fixed

- Watcher state-only transitions (e.g., recovery from `potentially_dead` when `last_known_mirror`
  is unchanged) silently modified `watchers.yml` on disk but never triggered a git commit or pull
  request because `hasRealChanges` only checked domain changes and filter edits. Added a
  pre-git check that compares `failed_since` presence before and after processing, so entry into
  or exit from failure state now correctly triggers git operations.

## [1.4.2] - 2026-06-08

### Fixed

- Canonical domain selection in `selectPatternAwareWorkingSet` could pick a higher-numbered mirror
  over a lower-numbered one when the lower-numbered result had a `www.` prefix. `naturalCompare` was
  comparing alphabetically (`'w' > 'p'`), bypassing the numeric part. Fixed by stripping `www.` from
  comparison keys in all three sort calls within the function.
## [1.4.0] - 2026-06-02

### Added

- Shared `isRealDomainChange()` predicate in `src/utils.ts` that unifies mirror-change
  detection across all reporting layers. Uses pre-run `last_known_mirror` instead of
  `startedHost`, so discovery-entrypoint and redirect-only scenarios no longer produce
  false "mirror update" noise.
- Split summary reporting into three semantic sections:
  `🔄 Watchers with active mirror changed`, `📋 Watchers with filter mirror list changed`,
  and `🚩 Pattern→non-pattern`. Console and PR/commit outputs are now watcher-oriented
  with consistent wording.
- Per-watcher pattern-domain diff collection in `applyReplacements()`: displays added
  and removed domains alongside the active mirror. Each watcher's diff is independent
  even when multiple watchers share the same numeric pattern.
- `gitSkipReason()` guard prevents `test_live` mode from attempting real git/PR operations
  when `gh` CLI is unavailable (ENOENT).

### Fixed

- Pattern diffs were non-empty on repeat runs (idempotency). Added `usedAdditionalKeys`
  tracking through `processDomainList` to detect when the filter already contained all
  additional domains.
- Pattern diffs block was displayed inside the `Problems:` section. Moved it before the
  Problems heading in console output.
- Stale `docs/TODO_summary_reporting.md` monolithic file removed (superseded by sub-folder).

## [1.3.0] - 2026-05-31

### Added

- Early exit on JS redirect when `probe_text` matched on the current domain.
  If a client-side JS redirect (`location.replace`, `window.location`, `location.href`) is detected
  after `probe_text` is confirmed, the resolver stops following the chain and returns the current
  domain as the working mirror. This prevents decoy redirects from leading to false failures.
  Meta refresh redirects are always followed (server-like behavior).
  When `force_search_ahead` is enabled, heuristic search continues after early exit to find
  additional working domains.

## [1.2.1] - 2026-05-30

### Changed

- Replaced full-file read with streaming in filter replacement (`readline/promises` + `createReadStream`).
  Large filter files are processed incrementally, reducing peak memory per file.
- Converted config I/O to async (`fs.promises`) for all three exports — `loadConfig`, `loadWatchers`, `saveWatchers`.
  Config loading no longer blocks the event loop.

## [1.2.0] - 2026-05-28

### Added

- Structured versioning policy for release finalization.
- SemVer validation and explicit patch/minor/major release scripts.

### Changed

- Version source of truth is now `package.json`; sync updates `src/index.ts` and `package-lock.json`.
- Version and changelog updates are expected only during task/chat finalization together with handoff.

## [1.1.51] - 2026-05-28

### Fixed

- Replaced `message: any` with `message: unknown` in diagnostics handling and aligned related helper usage.
  Diagnostics/event processing became stricter and safer without changing user-facing runtime behavior.

### [1.1.50]

- Finalized state semantics and made heuristic alias retention order-independent.
  Watchers now handle success/failure transitions more predictably, and async completion order no longer changes the
  final replacement set.

### [1.1.40]

- Added complete blocker marker coverage and fixed pattern/non-pattern transition handling plus shared-host alias
  retention.
  Replacement logic now covers more filter syntax, keeps the last pattern anchor, and preserves reachable aliases.

### [1.1.3]

- Sorted `force_search_ahead` collected domains by natural order.
  Canonical mirror selection and replacement sets became deterministic across repeated runs.

### [1.1.24]

- Switched to a forced resolver path and implemented discovery-only entrypoint replacement semantics.
  Gateway and shortener entrypoints can discover mirrors without corrupting replacements, and DNS became more stable
  across environments.

### [1.1.23]

- Prevented shortener hostnames from `initial_domain` URLs entering the replacement host map.
  Discovery-only gateway hosts stop leaking into actual filter replacements.

### [1.1.22]

- Reverted the `dns.lookup()` approach after GitHub Actions lockups.
  DNS checks became safer for CI, even though this version label was only a temporary test suffix.
- Preserved original LF or CRLF line endings in rewritten filter files.
  Replacement runs no longer create unrelated line-ending diffs.

### [1.1.21]

- Added glob-like matching for `filterDirPattern`.
  Filter selection works better in repositories that use varying directory naming patterns.

### [1.1.20]

- Fixed predicted-domain cleanup during replacement.
  Valid candidate domains are less likely to disappear from resulting filter updates.

### [1.1.19]

- Added DNS pre-flight validation before main execution.
  The tool now fails fast when DNS is broadly broken instead of reporting many downstream site failures.

### [1.1.16]

- Added per-site `skip_text_allow`.
  Individual watchers can suppress specific global parked-page phrases without weakening the global rule set.

### [1.1.15]

- Prevented false domain updates when an entrypoint resolves to an already known mirror.
  Stable sites no longer produce churn just because checks start from a redirect alias.

### [1.1.13]

- Prevented spurious PRs caused by redirect shorteners in `initial_domain`.
  Entry aliases no longer look like real domain changes by themselves.

### [1.1.12]

- Improved heuristic fallback for non-pattern `initial_domain` values.
  Watchers can still find the next pattern mirror even when discovery starts from a non-pattern entrypoint.

### [1.1.11]

- Added deterministic natural-order selection for `last_known_mirror`.
  The canonical mirror stops bouncing between equally valid candidates.

### [1.1.10]

- Fixed host map overwrites and DNS-check timer leakage.
  Multi-domain replacements became more reliable and batch runs avoid unnecessary lingering timers.

### [1.1.9]

- Continued heuristic search for `force_search_ahead` sites even after a Phase 1 success.
  Additional working mirrors can now be collected even when the entrypoint already resolves.

### [1.1.7]

- Added heuristic history with pattern change detection and stabilized GitHub Action packaging.
  Pattern-based mirror tracking became more resilient and the packaged action became safer to run in CI.

### [1.1.2]

- Prioritized `probe_text` over `skip_text`.
  Real mirrors are less likely to be rejected when expected content appears alongside parked-page text.

### [1.1.0]

- Added JavaScript and meta refresh redirect support with heuristic history improvements.
  Mirror discovery now works for more redirect styles and keeps better continuity across repeated runs.

### [1.0.2]

- Added global `skip_text` handling and the `force_search_ahead` flow.
  Parked pages are rejected more reliably, and sites can continue searching beyond the first candidate when needed.

- Improved antibot and probe handling during heuristic fallback.
  Protected mirrors no longer interfere as much with continued candidate collection.

### [1.0.1]

- Preserved YAML comments during config and watcher rewrites, and added `[N]domain.tld` pattern support.
  Commented YAML files survive updates, and heuristic discovery can follow prefix-numbered mirrors.

### [1.0.0]

- Initial release of the rotating-domain checker.
  The project could resolve mirrors, update filter files, and drive git-based update workflows.
