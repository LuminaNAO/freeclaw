# Per-user plugin transpile cache (2026-11-16, operator)

## Defect (found 16 Nov 2026, production)

`src/plugins/loader.ts` creates the jiti loader without `fsCache`, so jiti uses its default shared cache directory
`os.tmpdir()/jiti` (/tmp/jiti). On a multi-tenant host the first user to run any gateway or CLI creates that directory,
mode 755, owned by them. Then:

1. Every other user's cache writes fail silently and every `openclaw` command re-transpiles the TypeScript extensions
   (msteams alone about 13 s): `openclaw config get` takes ~17 s instead of ~2.7 s on every hosted agent, which broke
   fccc's 20 s ssh step cap.
2. Security: jiti reuses a cache file whose embedded source hash matches, so the owner of /tmp/jiti (a client agent's
   unix user) can plant transpiled code that another user's gateway executes = cross-user code injection.

## Rule

1. The jiti cache is per user, never shared: `fsCache` = `<resolved state dir>/cache/jiti` (the same state dir the
   gateway already uses, e.g. ~/.openclaw), created 0700 if missing. If it cannot be created, jiti runs with
   `fsCache: false` (correct, just slower) and logs once.
2. Every place in src/ and extensions/ that calls `createJiti` passes the same resolved cache option (one helper).
3. Tests: the loader passes a cache path under the state dir; two different state dirs get two different caches; an
   uncreatable cache dir falls back to `fsCache: false`; no code path uses os.tmpdir() for jiti.
