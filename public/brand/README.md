# fio brand assets

The orbit-and-dot icon and the lowercase wordmark, as vector paths with no font dependency
(the wordmark was built from Comfortaa Bold, SIL Open Font License 1.1, and outlined; no font
files are included).

## Colors

| Name            | Hex       |
| --------------- | --------- |
| Lagoon Blue     | `#083855` |
| Venetian Orange | `#D55725` |

## Files

- `fio-icon-{color,white,black}.svg`: the icon alone (400 x 360 units).
- `fio-lockup-{color,white,black}.svg`: icon plus wordmark.
- `fio-app-icon-{color,white}.svg`: square 512 x 512 composition with a 64 unit safe area, for
  favicons and app icons.

Use the `white` variants on dark surfaces, `color` on light ones. The PNGs in `public/`
(`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`) are rendered
from the app icon; the maskable one sits on Lagoon Blue.
