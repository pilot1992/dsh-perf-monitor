# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-04

First public release; behaviour is 1.0.0 plus the packaging and output-location
fixes below.

### Changed

- Recordings are written to `$DSH_HOME/perf/<label>-<id>/` (`~/.dsh` when
  `DSH_HOME` is unset) instead of `.dsh-perf/` inside the session working
  directory, so recording a run in a git checkout no longer leaves an untracked
  folder behind. `perf_record_start` still honours `output`: absolute paths are
  used as given, relative paths resolve against the session working directory.
  The tool description, the plugin detail page and the README document the new
  default.

### Added

- `LICENSE` (MIT, `Copyright (c) 2026 pilot1992`).
- `test` script — `npm test` runs `node --test` over the three test files by
  name, because they are `*-test.mjs` and a bare `node --test` would miss them.
- `engines` (`node >=22`, `dsh >=0.2.0-rc.2 <0.3.0-0`), `repository`, `author`,
  `homepage`, `bugs` in `package.json`.
- `CHANGELOG.md`, `.gitignore`, and a rewritten `README.md` (English, with a
  Chinese quick overview).
- `test/`, `LICENSE` and `CHANGELOG.md` are part of the published file set, so an
  installed copy can be verified.

### Fixed

- Removed `"private": true`; the package can be published.
- Windows-only counter coverage is now stated on the front page: the README, the
  plugin detail page (`docs/DETAIL.md`) and both locale descriptions say that
  other platforms fall back to CPU and memory totals.

### Unchanged

- The `typeperf` streaming design (one child per counter family, one fixed
  column layout per child), the non-Windows fallback branch, and the per-engine
  GPU aggregation.
