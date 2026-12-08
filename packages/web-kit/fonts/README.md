# Self-hosted fonts

The three web apps load two families from this folder and no others: Inter for text and
Bricolage Grotesque for titles and the wordmark. Plus Jakarta Sans, the consoles' old display
face, was removed on 2026-12-08 (`docs/design/RESPONSIVE-FOUNDATION.md`). `next build` never
downloads anything from Google Fonts. With `next/font/google`, a failed download at build
time failed the whole build ("An error occurred in `next/font`").

How it fits together:

- `../src/fonts/inter.ts` loads the **latin** file with `next/font/local`. Next preloads it,
  sets `--font-inter` exactly as
  `next/font/google` did (`"Inter","Inter Fallback"`), and names the family as Google did.
- `inter.css` holds the size-matched Arial fallback face and the
  other Google subsets (latin-ext, which has the rupee sign, plus cyrillic, greek and
  vietnamese) under the same family name. A browser downloads one of these only when a page
  shows a character from it, as it did from Google.

## Source

From https://github.com/google/fonts (licence: SIL Open Font License 1.1):

| Family      | google/fonts file                | google/fonts commit                        | Upstream                      |
| ----------- | -------------------------------- | ------------------------------------------ | ----------------------------- |
| Inter 4.001 | `ofl/inter/Inter[opsz,wght].ttf` | `0b58fb370093f9a9f4ff785d94405710b79de67c` | https://github.com/rsms/inter |

`OFL-Inter.txt` is the licence file from the same commit, unchanged. Italic files are not
included: no app uses an italic Inter.

## Regenerating

`make-fonts.py` writes every Inter `.woff2` and `inter.css`. It cuts each source file into
Google's unicode-range subsets, keeps the OpenType features Google keeps, and pins Inter's
optical-size axis at 14 the way Google serves Inter when only weights are asked for. Output is
byte-for-byte repeatable.

```sh
pip install fonttools brotli
python make-fonts.py "path/to/Inter[opsz,wght].ttf"
```

If you change a unicode range there, change the latin range in `../src/fonts/*.ts` too
(next/font only accepts literal options, so it cannot import it).

## The brand display face: Bricolage Grotesque

The brand layer (`docs/design/DESIGN-SYSTEM.md`) adds one display family, loaded the same way
but by its own module, `../src/fonts/brand-display.ts` (`--font-brand-display`). It is cut by
`make-brand-fonts.py`, not `make-fonts.py`, so the Inter files above stay
byte-for-byte what they were.

| Family                    | google/fonts file                                               | google/fonts commit                        | Upstream                                  |
| ------------------------- | --------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------- |
| Bricolage Grotesque 1.001 | `ofl/bricolagegrotesque/BricolageGrotesque[opsz,wdth,wght].ttf` | `6ce172f74aa355ea43eb964fa4a91570a4d3064d` | https://github.com/ateliertriay/bricolage |

Licence: SIL Open Font License 1.1, `OFL-BricolageGrotesque.txt` (unchanged from the same
commit). Width is pinned at 100 and weight limited to 500-800; the optical-size axis (12-96) is
kept. Only latin (preloaded, about 72 KB) and latin-ext (rupee sign, accented capitals, about
29 KB) are cut.

```sh
python make-brand-fonts.py "path/to/BricolageGrotesque[opsz,wdth,wght].ttf"
```
