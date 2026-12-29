# Repository Agent Rules (`myke`)

## Day-to-Day Branching
- Keep active development on `dev`. Never work directly on `main`.

## Commit Attribution
- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`, `test:`).
- **Never** add `Co-Authored-By:` trailers or any AI/assistant name to commit messages.

## "Ship It" Workflow
Whenever the user says `"ship it"` in this repository:
1. **Bump version** across `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` (and `mobile/package.json` + `mobile/android/app/build.gradle` `versionCode`/`versionName` if `mobile/` changed, plus any versioned filenames in `README.md`).
2. **Verify builds and tests** pass with zero warnings (`bun run build`, `cargo test` in `src-tauri`).
3. **Commit & push branches:** Stage and commit all changes on `dev` using Conventional Commits (zero `Co-Authored-By:` or AI attribution), merge `dev` into `main` (`git checkout main` → `git merge dev`), push both `main` and `dev` to `origin` (`git push origin main` and `git push origin dev`), then switch back to `dev` (`git checkout dev`).
4. **Rebuild release artifacts:**
   - Desktop: `bun run tauri build` → `src-tauri/target/release/myke.exe`, `src-tauri/target/release/bundle/nsis/myke_<ver>_x64-setup.exe`, `src-tauri/target/release/bundle/msi/myke_<ver>_x64_en-US.msi`.
   - Android (if `mobile/` changed): inside `mobile/`, run `bun run build`, `bunx cap sync android`, and `android\gradlew.bat assembleDebug` → copy `mobile/android/app/build/outputs/apk/debug/app-debug.apk` to `src-tauri/target/release/myke-<ver>-android.apk` for upload.
5. **Publish GitHub Release:** Run `gh release create v<ver> <artifacts...> --target main --title "myke v<ver>" --notes "..."` uploading all rebuilt desktop executables/installers and Android APK.
