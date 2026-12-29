# Repository Agent Rules (`myke`)

## Day-to-Day Branching
- Keep active development on `dev`. Never work directly on `main`.

## Commit Attribution
- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`, `test:`).
- **Never** add `Co-Authored-By:` trailers or any AI/assistant name to commit messages.

## "Ship It" Workflow
Whenever the user says `"ship it"` in this repository:
1. Verify builds and tests pass (`bun run build`, `cargo test` in `src-tauri`).
2. Stage and commit all changes on `dev` using Conventional Commits (no AI/co-author attribution).
3. Merge `dev` into `main` (`git checkout main` then `git merge dev`).
4. Push both `main` and `dev` to `origin` (`git push origin main` and `git push origin dev`).
5. Switch back to `dev` (`git checkout dev`).
