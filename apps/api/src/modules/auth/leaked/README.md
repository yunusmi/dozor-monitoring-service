# Leaked passwords (T-424, Q-12)

Owner answer 2026-12-23: a new password is checked against an **offline** list of leaked passwords; no external service (HIBP and
the like) is called, because it is not reliably reachable from the RU region. A hit answers `400 password_leaked` on `body.password`
for sign-up, password reset, password change (`/me`) and invite acceptance (all call `assertNewPassword`, `../passwords.ts`).
The short list of `../passwords.ts` and the other weak rules come first and still answer `password_weak`.

## Files

| File | What |
|---|---|
| `leaked.ts` | comparison key, encode/decode, the lazily decoded Set of the process, `isLeakedPassword` |
| `list.data.ts` | GENERATED: the list (gzip, base64) with its source, SHA-256 of the input and entry count |
| `build-list.ts` | generator of `list.data.ts` from a local text file (no network) |

## Format

- Entries are comparison keys: `NFKC`, then lower case (the same as the short list). A password matches whatever its case.
- Only entries a new password can have are kept: 12..256 code points (`PASSWORD_MIN_LENGTH`, `PASSWORD_MAX_LENGTH` of
  `@dozor/core/config`), not blank; the first (most common) place of a duplicate wins; at most `--limit` entries (default 100 000).
- Stored as gzip (level 9, `node:zlib`) of the entries joined with `\n`, base64 in lines of 100 characters, inside a TS module:
  the production bundle (esbuild, `build/bundle.mjs`) has no files next to it, so a data file beside the source would be missing there.
- Decoded once per process, on the first check, into a `Set`. A list that is not base64/gzip, or whose distinct entries differ from
  `entries`, makes every check fail (500 on the new-password step, login unaffected): never an empty list that accepts everything.
- Passwords are never logged; errors of the list carry counts only.

## Source and licence

**Current state (2026-12-23):** generated from SecLists (Daniel Miessler and contributors, licence **MIT**) at commit
`c205c36a445bff37f8e58a9ec829105cd4975c58`, file `Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`
(the former `10-million-password-list-top-1000000.txt`, removed upstream as a duplicate). The list derives from Mark Burnett's
"10 million passwords" release (2015), which he published for research. Input SHA-256
`424a3e03a17df0a2bc2b3ca749d81b04e79d59cb7aeec8876a5a3f308d0caf51`, 46 146 entries of 12+ characters (`placeholder: false`).

To rebuild (newer commit, other limit):

1. Download the file at a fixed commit (replace `<commit>` with a commit SHA of `danielmiessler/SecLists`, not a branch name):
   `curl -fL -o top-1m.txt https://raw.githubusercontent.com/danielmiessler/SecLists/<commit>/Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`
   Put it in a temporary folder outside the repository.
2. From `apps/api`:
   `pnpm exec tsx src/modules/auth/leaked/build-list.ts --input <path>/top-1m.txt --source "https://github.com/danielmiessler/SecLists/blob/<commit>/Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt (SecLists, MIT)"`
   (without `--placeholder`). The top 1M is taken because only entries of 12+ characters are kept; `--limit` caps the result at the
   100 000 most common of them.
3. Update this section: source URL with commit, licence, SHA-256 and entry count (both are in `list.data.ts`), date.
4. `pnpm --filter @dozor/api test` (the unit tests check that the bundled list decodes and is well formed), then commit
   `list.data.ts` and this README. Expected size of `list.data.ts`: a few hundred KB.

After a rebuild, check that no fixture password of the integration tests is on it (for example
`correct horse battery staple`): such a test would start to answer `password_leaked`.

### SecLists licence notice (the bundled list is a subset of a SecLists file)

MIT License

Copyright (c) 2018 Daniel Miessler

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files
(the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
