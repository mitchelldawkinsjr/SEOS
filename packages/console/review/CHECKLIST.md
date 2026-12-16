# Command Center panel review checklist

A reviewer (person or agent) goes through this for each page, with the desktop and phone
screenshots from `npm run review:ui` open beside it. Each finding names the page, the panel,
what a reader sees, and the smallest fix. The rules come from DESIGN.md.

## 1. First glance (the 5-second test)
- Can you tell from the top of the page what needs Mitchell, and by when?
- Is the one action that matters most the primary button? Is there only one primary?
- Does the runtime posture (mock, opencode live, paid-off) show without scrolling?

## 2. Words
- Plain words, no internal ids or route paths as the main label (a `/v1/...` path may sit in small print).
- Times read as "3:40 PM" or "2 hours ago", never raw ISO timestamps.
- No `undefined`, `null`, `NaN` or `[object Object]` anywhere.
- Empty states say what is missing and what to do, not just "No data".
- Errors say what failed and whether retrying helps.

## 3. Colour and state (DESIGN.md "Colors")
- Amber only for mock / no-spend posture, budget thresholds and waiting-on-human gates.
- Red only for failed, halted or disconnected states.
- Primary emerald only for primary actions and active nav. No decorative colour.
- A state is never shown by colour alone: it also has a word or an icon.

## 4. Layout
- Phone width (390px): nothing scrolls sideways. Wide tables sit in a scroll wrapper or turn into cards.
- Long values (branch names, file paths) wrap or truncate with a title, never overlap neighbours.
- Panels separate by surface tier and 1px hairlines, not by shadows.
- Numbers in tables are tabular and right-aligned.

## 5. Controls and access
- Every button and icon button has a readable name.
- Destructive actions (cancel, pause, widen into another stream's files) ask for a confirm that names the target.
- Keyboard: every action can be reached with Tab and shows a focus ring.
- Contrast passes WCAG AA (the spec runs axe when `@axe-core/playwright` is installed).

## 6. Live data
- Polling does not flash "Loading" over data already on screen.
- Stale data says how old it is.

## Report format
One line per finding: `page · panel · what a reader sees · fix · severity (blocker / should / nice)`.
Group by page, blockers first. Say which checks could not be run.
