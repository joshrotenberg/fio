# Mockups

Reference for layout and wording. Where a mockup and `../design.md` disagree,
the design wins. The sample data is invented.

| Screen | Picture | Source | Reads |
|---|---|---|---|
| Everything (main conversation, tasks pane) | `screens/everything.png` | `source/D-Main.dc.html` | Conversation, Activity, Attention |
| Owner thread | `screens/owner-thread.png` | `source/E-Thread.dc.html` | Conversation, Owners, Tasks, Context |
| Task run trace (phone) | `screens/run-trace-phone.png` | `source/E-Run.dc.html` | Tasks, Agents |
| Needs you (phone) | `screens/needs-you-phone.png` | `source/E-Inbox.dc.html` | Attention |
| Shared context (phone) | `screens/shared-context-phone.png` | `source/D-Context.dc.html` | Context |
| Nodes | `screens/nodes.png` | `source/E-Places.dc.html` | Nodes, Agents |
| Schedules and rules | `screens/schedules-and-rules.png` | `source/E-Rules.dc.html` | Schedule, Policy |
| Settings and health | `screens/settings-and-health.png` | `source/E-Health.dc.html` | System |

Notes:

- The pictures were taken from a design canvas. The grey border and the file
  name label at the top of each are not part of the screen.
- The source files are HTML with inline styles and a small script of sample
  data. They need the design canvas runtime to render, so read them for
  markup, spacing and colours rather than opening them in a browser.
- `everything.png` and `shared-context-phone.png` are from an earlier round
  and still show "regia" as the product name and "workers" in the side bar.
  Read them as fio, with a leader, owners and tasks.
- The Needs-you screen shows a phone notification. Notifications are held
  for later; the inbox itself is in scope.
