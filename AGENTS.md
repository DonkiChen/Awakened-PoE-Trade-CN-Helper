# Repository Guidelines

## Build and verification

- Run commands from the helper root: the generator resolves `data_repo/` locally and `../renderer/` in the parent checkout. The Gradle wrapper is 8.5, with a JVM 8 compilation toolchain.
- `.\gradlew.bat build` compiles and runs JUnit Platform tests in `src/test/kotlin`; it does not run the generator or require game exports. For a focused run: `.\gradlew.bat test --tests stat.TradeStatResolverTest`.
- `.\gradlew.bat generateTranslations` builds first, then runs `src/main/kotlin/Main.kt` using existing local exports. It does not export game data. `--args=--mod-names-only` writes only the marked `*_MODS` block; `--args=--check-mod-names` checks that block without writing it. For a read-only ID-vs-legacy stat audit: `.\gradlew.bat -q generateTranslations --args=--audit-stats --console=plain`. These modes still need exports.

## Export and translation inputs

- `.\scripts\build_and_export.bat` runs `scripts/exporter/export.mjs` using read-only virtual patch overlays over baseline game files or the international PoE CDN (`patch.poecdn.com`); it never modifies installed PoE files and does not require closing the game or building `PoePatcherCli`. Pass `--check` to validate the template, ZIPs, and export plan without writing outputs, `--intl-mode cdn|local|auto` to choose the international baseline (`auto` falls back to CDN when `INTL_GAME_PATH` is absent), or `--sources <list>` to export a subset. Restore ZIPs in `scripts/patch/` are optional and only used as a read-only clean baseline overlay when a local game directory is detected as currently Amsco-patched.
- `poe-dat-viewer/` and `PoePatcherCli/` are nested submodules. Export only needs `poe-dat-viewer/lib` (`npm install`, then `npx tsc`, Node ≥20); `viewer/` is a separate UI, not part of export. Run `node --test scripts/exporter/*.test.mjs` to test the virtual overlay exporter.
- Add required tables and columns in `data_repo/exported/config.template.json` and re-export. Per-source `config.json`, `files/`, and `tables/` are ignored local outputs. A successful partial export is not necessarily enough: `Main.kt` selects four mappers, and `tencent_amsco2` uses English stat descriptions from `intl_amsco2`.
- For CSD directives, start in `data/parser/CsdGameDirectives.kt` under `src/main/kotlin`; directive stat indices are 1-based, template slots 0-based. Keep manual compatibility mappings in `data_repo/extra/`. See [README.md](README.md) for mapper language settings and audit record format.
