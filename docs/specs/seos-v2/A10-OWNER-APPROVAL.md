# A10 owner approval package (non-Bedrock)

Evidence pack for production/sandbox acceptance. Auto-merge remains hard-disabled.

## Evidence (current)

| Gate | Evidence | Status |
|---|---|---|
| Mock acceptance E01–E38 | `npm run verify:v2` → `VERIFY_V2_OK` | pass |
| E20 restore drill | `scripts/e20-restore-drill.mjs` + VPS `/data/seos-v2.sqlite.bak` | pass |
| OpenCode LIVE | Doctor `opencode_live` + `opencode_go_auth` on `:8788` | pass |
| E37 OpenCode Go ($0) | `fixtures/e37/opencode-go-matched-pair.json` | pass |
| GitHub live path | HMAC webhook + token publish (`github_live`) | pass |
| Cezar pin + private cockpit | ADR 0002; `seos-v2-cezar`; `cezar_live` | pass |
| Cezar matrix API | `fixtures/cezar/matrix-probe-result.json` → `matrixApiGo` | pass when probed |
| Cezar mode flip | Requires `CEZ_DRY_RUN=0` + agent CLIs; keep `SEOS_V2_MODE=opencode` until then | deferred |
| Bedrock/Ergo | Out of scope for this pack | deferred |

## Intentional OFF

- Auto-merge
- Metered reserve / paid auto-enable
- SEOS warming
- Bedrock/Ergo routes

## Owner sign-off

- [x] I accept OpenCode as the active sandbox runtime until a non-dry Cezar cockpit is authorized
- [x] I accept GitHub HMAC + token publish as the live GitHub path (GitHub App optional later)
- [x] I accept the E37 OpenCode Go matched-pair evidence ($0) as the non-Bedrock pilot record
- [x] I authorize keeping Bedrock/Ergo OFF until AWS access + explicit enable
- [x] Signature / date: **Owner approved 2026-12-01** (chat directive: "A10 approved")

URLs: API `http://82.25.91.63:8788` · Console `http://82.25.91.63:8042`
