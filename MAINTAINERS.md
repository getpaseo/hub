# Maintaining Paseo Hub

Product usage belongs in the [public Hub documentation](https://paseo.sh/docs/hub). The few internal docs are in [`docs/`](docs/).

## Verify a change

Run what [CI](.github/workflows/ci.yml) runs.

The source-built browser and Hub suites test against the Paseo commit in `PASEO_E2E_COMMIT`. When a Hub change needs a Paseo protocol or CLI change, update that SHA and prove the combined contract before merging. Never use a branch or other mutable reference. To run those suites locally, point `PASEO_E2E_WORKTREE` at a `getpaseo/paseo` checkout of that commit. A different commit can fail like a code regression.

## Publish a release

A release is three artifacts: the `@getpaseo/hub` npm package, a multi-architecture container image, and a GitHub Release. You publish npm locally. The tag publishes the other two. The release is done when all three are out.

1. Update the version in `package.json` and `package-lock.json`.
2. Add a `## <version> - YYYY-MM-DD` section to `CHANGELOG.md`. It describes the self-hosted release, so leave out hosted-only changes: plans, pricing, trials, billing, and hosted usage limits.
3. Run `npm run release:check`, then commit to `main` and push.
4. Publish npm from that clean `main` checkout. Then run the published package from outside the repository, open the URL Hub prints, and stop it with Ctrl+C once the first-run page loads.

   ```sh
   npm whoami
   npm publish --access public
   npm view @getpaseo/hub version
   cd "$(mktemp -d)" && npx @getpaseo/hub@<version>
   ```

5. Tag the release commit and push the tag. A tag push does not rerun CI.

   ```sh
   git tag -a v<version> <commit> -m "Paseo Hub v<version>"
   git push origin v<version>
   ```

6. Before announcing, check the GitHub Release, anonymous access to both image tags, and that `npm view @getpaseo/hub dist-tags` shows the new version as `latest`.

## Update public documentation

Public docs live in `getpaseo/paseo` under `public-docs/`. Open a companion PR when an API, interface, or workflow change affects what users need to know or do, or makes a page wrong. Internal changes and fixes that restore expected behavior need none. Write for the reader's task, not the architecture or maintainer process.

## Keep internal docs small

- `docs/` holds approach and philosophy, plus gotchas, invariants, and runbooks that code and comments cannot carry.
- No code descriptions, file or symbol maps, or anything one grep answers.
- Never copy `public-docs/hub/`, and never commit QA screenshots.
- Put a code-level fact in a comment next to the code.
