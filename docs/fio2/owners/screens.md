# Owner notes: screens

## Responsible for

- Package E (the screen shell, optional): layout and navigation for desktop
  and phone, light and dark themes, the shared components every screen
  draws, and the Everything and Needs-you screens on fake data.
- After E: the screens in stage two, when a facility they read lands.

## Plan

Two stacked pull requests.

| PR | Branch | Scope |
|---|---|---|
| E1 | `fio2/e-screens` | Themes, the shell layout (left navigation, main pane, side pane; bottom bar on the phone), the shared components, the activity smoke page moved into the shell |
| E2 | `fio2/e-screens-data` (on E1) | Record changes in `design.md` the screens need, fake sources behind the design's function names with PubSub, the Everything and Needs-you screens |

## In flight

| Slice | Branch | State |
|---|---|---|
| E1: shell, themes, components | `fio2/e-screens` | draft |
| E2: Everything and Needs-you on fake data | `fio2/e-screens-data` | not started |

## Decisions

| Date | Decision | Why |
|---|---|---|
| 2026-12-18 | Worktree `../fio-screens`, branches `fio2/e-*` | Other owners use other worktrees |
| 2026-12-18 | Two daisyUI themes, `fio` (light, the mockup palette) and `fio-dark`, as CSS variables in the root layout, after custode's `theme_css/1`. The page follows the OS; a header button overrides and is remembered in `localStorage` under `fio-theme` | Brief E step 2; custode's pattern, fio's colours |
| 2026-12-18 | No web fonts: the system sans and mono stacks | Google Fonts CSS cannot be pinned with Subresource Integrity, and every other CDN asset in the root layout is pinned |
| 2026-12-18 | Colour carries one meaning each, from custode's `guides/ui-hierarchy.md`: warning (orange) wants you, info (blue) working, success (green) ready or done, error (red) blocked or failed; ambient states are muted text | Same rule as custode; the mockup uses the same families |
| 2026-12-18 | The provider chip shows the backend name it is given, styled the same for every backend; no provider is named or branched on in screen code | Backend agnostic principle (design.md, PR 182). The mockups' "Claude filled, Codex outlined" was dropped |
| 2026-12-18 | Muted text is at least `text-base-content/60` (4.5:1 on cards); `/40` only for disabled navigation | Review of E1 (contrast) |
| 2026-12-18 | Relative times are computed at render and do not tick; the absolute time is on hover | Kept for the shell; a ticking clock can come with the real screens if it matters |
| 2026-12-18 | Reviews: E1 by Codex (ran before the switch); from E2 on, a fresh Claude session with no shared context | Josh's Codex usage is nearly out until next week |
| 2026-12-18 | No sign-in on the screens | Leader's decision: the release binds loopback and Host is checked on every path; sign-in lands before M3 |

## Open questions

- None yet.

## Next session needs to know

- Read `docs/fio2/README.md`, `design.md` ("Screens" and "Conventions"),
  Brief E in `briefs.md`, and `mockups/README.md`.
- Every screen wraps its content in `<Layouts.app>`; shared components are in
  `FioWeb.Components` and are imported into every LiveView.
