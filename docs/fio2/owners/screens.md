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
| E1: shell, themes, components | `fio2/e-screens` | #180, merged |
| E2: Everything and Needs-you on fake data | `fio2/e-screens-data` | #188, merged |

Status 2026-12-18: Brief E is complete. Nothing in flight. Next: the stage-two screens, as each facility they read lands (swap its fake for the real one in `config :fio, :screen_sources` and delete the fake).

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
| 2026-12-18 | Screens read facilities through `FioWeb.Sources`, configured by `config :fio, :screen_sources`. Until a facility exists its key points at a fake in `lib/fio/fake` with the design's function names (`list/1` for `attention_list`, `answer/1` for `attention_answer`, ...) | Brief E: fake the data behind the same function names; swapping in the real facility is a config change and deleting the fake |
| 2026-12-18 | Fake records live in one in-memory Agent (`Fio.Fake.Store`), seeded with invented sample data; fakes broadcast but write nothing to Activity | Stand-in data must not pollute the real event stream |
| 2026-12-18 | PubSub topic is the facility's name and the message is `{:<facility>, change}`; screens re-read on any message | Matches Activity; written into design.md Conventions |
| 2026-12-18 | design.md: Ask and Gate gain `at`, `context`, `if_unanswered`; Task gains `provider` and `at`; `attention_list` returns `{items}` ordered | The Needs-you card and the task row need them; ordering "oldest first" needs a time |
| 2026-12-18 | `FioWeb.Shell` on_mount assigns the needs-you count and owners for the navigation and follows Attention and Owners | One place for what every page's shell shows |
| 2026-12-18 | DOM ids for records go through `dom_id/2` | Record ids contain `/`, which breaks CSS selectors |
| 2026-12-18 | A fake Task that arrives in `needs_input` with a question raises an Ask; the seed has a matching Ask for its `needs_input` task | design.md: such a task "shows up in Attention without any other step" (review of E2) |
| 2026-12-18 | Fake Attention checks and closes an item in one store step | Two decisions on one item must not both succeed (review of E2); the real facility needs the same |
| 2026-12-18 | Every screen's `handle_info` ends with a catch-all | The shell hook passes Attention and Owners messages through to every screen (review of E2) |
| 2026-12-18 | The three design.md changes from E2 (record fields, PubSub topic convention, Screens table) are accepted | Leader, after #188 |
| 2026-12-18 | No sign-in on the screens | Leader's decision: the release binds loopback and Host is checked on every path; sign-in lands before M3 |

## Open questions

- The owner dot in the navigation should show the derived owner signal from Attention. The fake puts signal words in Owner `state`; the real wiring waits for Attention.

## Next session needs to know

- Read `docs/fio2/README.md`, `design.md` ("Screens" and "Conventions"),
  Brief E in `briefs.md`, and `mockups/README.md`.
- Every screen wraps its content in `<Layouts.app>` (pass `counts={@shell_counts}`
  and `owners={@shell_owners}`), lives in the `:screens` live_session, and reads
  facilities through `FioWeb.Sources`. Shared components are in
  `FioWeb.Components`, imported everywhere.
- To push a fake event into a running dev node: start it with
  `elixir --sname fio -S mix phx.server`, then `:rpc.call` into
  `Fio.Fake.Attention.push/1`, `Fio.Fake.Tasks.push/1` or
  `Fio.Fake.Conversation.post/1`.
