---
name: panel-review
description: Review one or all SEOS Command Center pages for UI and UX problems. Use when asked to review, audit or check a console panel or page, or after changing packages/console.
---

1. Start the control plane in mock mode and the console dev server (see packages/console/README or e18 spec setup).
2. In packages/console run `npm run review:ui`. It screenshots every page at desktop (1440px) and phone (390px) width into `review/out/`, and fails on sideways scrolling, raw timestamps, undefined/NaN text, unnamed buttons and console errors.
3. Open each screenshot and go through `packages/console/review/CHECKLIST.md` for that page.
4. Report findings in the checklist's format, blockers first. Say which checks you could not run.
5. Do not change code unless asked. Proposed fixes go in the report.
