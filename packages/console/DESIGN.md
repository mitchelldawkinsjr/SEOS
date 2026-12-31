---
name: "SEOS Command Center"
description: "Operator-grade dark-first console design system for SEOS, an engineering OS for running managed epics, agent workstreams, budgets, and human approval gates."
---

## Overview

SEOS Command Center is an **Operate-mode** owner console for an engineering operating system — built for calm, high-signal control rather than marketing or decorative dashboard sprawl. Every surface prioritizes immediate situational awareness: runtime mode (`mock / no-spend` vs. `opencode` live vs. `paid-off`), money and spend posture, control-plane health, and human-in-the-loop approval gates.

The visual style is **Obsidian Precision** — a deep charcoal-emerald dark-mode canvas with crisp 1px structural hairlines, tonal surface stepping, and disciplined tabular telemetry. It avoids purple-gradient AI chrome, ambient glow blobs, and hero marketing banners. "SEOS" reads as the product identity in the top command bar, anchored directly to live API connectivity and runtime posture.

## Colors

The palette is anchored in a deep obsidian-green neutral (`#0B0F0D`) paired with a calm sage-emerald primary (`#A0D1BB` in dark mode, `#2B6A54` in light mode) for active controls and healthy control-plane states. Semantic status roles — amber `warning` for `mock / no-spend` and pending human gates, crimson `error` for disconnected or failed probes, and cool `info` for contextual telemetry — are reserved strictly for state signaling and never used decoratively.

- **Primary:** Calm emerald-sage for primary actions (`Open epics`, `Approve gate`) and active navigation indicators.
- **Warning:** High-visibility amber for `mock / no-spend` runtime posture, budget thresholds, and human approval gates.
- **Error:** Crisp coral-red for unsupported capabilities, failed probes, or halted workstreams.
- **Surface Hierarchy:** Four distinct dark surface tiers (`surface` -> `surface-container-low` -> `surface-container` -> `surface-container-high`) separate the command shell, posture strip, operational panels, and interactive rows without heavy drop shadows.

```yaml
colors:
  light:
    primary: "#2B6A54"
    on-primary: "#E5FFF1"
    primary-container: "#AFF0D4"
    on-primary-container: "#1A5C47"
    secondary: "#4D6459"
    on-secondary: "#E5FFF1"
    secondary-container: "#CEE9DB"
    on-secondary-container: "#40574C"
    tertiary: "#2E6770"
    on-tertiary: "#ECFCFF"
    tertiary-container: "#BCF5FF"
    on-tertiary-container: "#245E67"
    error: "#B22B2F"
    on-error: "#FFF7F6"
    error-container: "#FD6260"
    on-error-container: "#65000C"
    background: "#F7FAF6"
    on-background: "#2C3430"
    surface: "#F7FAF6"
    surface-dim: "#D3DCD6"
    surface-bright: "#F7FAF6"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#F0F5F0"
    surface-container: "#E9EFEA"
    surface-container-high: "#E3EAE5"
    surface-container-highest: "#DCE5DF"
    on-surface: "#2C3430"
    surface-variant: "#DCE5DF"
    on-surface-variant: "#58615C"
    outline: "#747D78"
    outline-variant: "#ABB4AE"
    inverse-surface: "#0B0F0D"
    inverse-on-surface: "#9A9E9B"
    inverse-primary: "#BDFFE2"
    warning: "#7F5700"
    on-warning: "#FFFFFF"
    warning-container: "#FFDEAE"
    on-warning-container: "#281900"
    info: "#005BC0"
    on-info: "#FFFFFF"
    info-container: "#D8E2FF"
    on-info-container: "#001A41"
  dark:
    primary: "#A0D1BB"
    on-primary: "#194838"
    primary-container: "#2D5B4A"
    on-primary-container: "#BDEED7"
    secondary: "#B3CCBF"
    on-secondary: "#2E453B"
    secondary-container: "#294036"
    on-secondary-container: "#ACC5B8"
    tertiary: "#EDFCFF"
    on-tertiary: "#2E6770"
    tertiary-container: "#BCF5FF"
    on-tertiary-container: "#245E67"
    error: "#FF706D"
    on-error: "#490006"
    error-container: "#8F0E1A"
    on-error-container: "#FF9994"
    background: "#0B0F0D"
    on-background: "#DFE8E2"
    surface: "#0B0F0D"
    surface-dim: "#0B0F0D"
    surface-bright: "#262E2A"
    surface-container-lowest: "#000000"
    surface-container-low: "#0F1512"
    surface-container: "#151B18"
    surface-container-high: "#1A211E"
    surface-container-highest: "#1F2824"
    on-surface: "#DFE8E2"
    surface-variant: "#1F2824"
    on-surface-variant: "#A4ADA8"
    outline: "#6F7773"
    outline-variant: "#414A46"
    inverse-surface: "#F7FAF6"
    inverse-on-surface: "#525653"
    inverse-primary: "#3A6856"
    warning: "#FDBA45"
    on-warning: "#432C00"
    warning-container: "#604100"
    on-warning-container: "#FFDEAE"
    info: "#ADC7FF"
    on-info: "#002E68"
    info-container: "#004493"
    on-info-container: "#D8E2FF"
```

## Typography

A three-role technical font triad balances structural authority with dense scannability: **Schibsted Grotesk** for display, page titles, and section headings; **Commissioner** for operational body copy, navigation, and control labels; and **Source Code Pro** for API endpoints, capability probe keys, Bearer status, timestamps, and tabular figures (`tabular-nums`).

```yaml
typography:
  display-md:
    fontFamily: "Schibsted Grotesk"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.75px
  display-md-mobile:
    fontFamily: "Schibsted Grotesk"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.5px
  headline-lg:
    fontFamily: "Schibsted Grotesk"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 30px
    letterSpacing: -0.3px
  headline-md:
    fontFamily: "Schibsted Grotesk"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.2px
  title-md:
    fontFamily: "Commissioner"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  body-md:
    fontFamily: "Commissioner"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 21px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Commissioner"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 19px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Commissioner"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0.1px
  label-sm:
    fontFamily: "Commissioner"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.5px
  mono-md:
    fontFamily: "Source Code Pro"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 19px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "Source Code Pro"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 17px
    letterSpacing: 0px
```

## Layout & Spacing

Desktop-first **12-column Fluid Grid** constrained to a `1360px` max container width (`24px` page gutters on laptop/desktop, `16px` on compact viewports), built on a strict `4px` / `8px` spacing scale. The shell pairs a sticky `56px` top command bar (SEOS product mark and live API/Bearer chip) with a one-line worker strip beneath it that opens the list of workers. The one menu is a bar fixed to the bottom of every page at every screen size: all nine pages from tablet width up, four and **More** on a phone. Main content uses a `2:1` or `12-column` asymmetric grid so telemetry, capability probes, adapters, and agent roster sit in scannable, aligned panes rather than a single narrow vertical column.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 24px
  section: 32px
  page-margin: 24px
```

## Elevation & Depth

SEOS uses **Tonal Layers + Crisp Hairline Outlines** (`1px solid outline-variant`) instead of drop shadows or glassmorphism. There is no `backdrop-blur` anywhere in the console. Depth is communicated by stepping surface tones (`surface` -> `surface-container-low` -> `surface-container` -> `surface-container-high`) and pairing structured tables/lists with subtle `1px` borders. Focus rings use a sharp `2px` `primary` outline with a `2px` offset for keyboard accessibility.

## Shapes

Technical, restrained corner radii: `4px` (`sm`) for status pills, API chips, and capability badges; `6px` (`DEFAULT`) for buttons and inputs; `8px` (`md`) for operational panels and table containers; `12px` (`lg`) for drawers or confirmation dialogs.

```yaml
rounded:
  sm: 4px
  DEFAULT: 6px
  md: 8px
  lg: 12px
  full: 9999px
```

## Motion & Micro-interaction

Motion is crisp, minimal, and respects `prefers-reduced-motion: reduce`. Interactive hover/focus transitions land in `100ms` (`state-change`), while panel or drawer reveals take `180ms` (`surface-enter`). No decorative pulsing dots, no infinite loops, and no layout-shifting animations — only `opacity`, `color`, `border-color`, and `transform` are animated.

```yaml
motion:
  state-change:
    duration: 100ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone of voice:** Direct, factual, and operator-focused. State exact system facts (`Authenticated against http://82.25.91.63:8788 with Bearer token`, `Default V2 mode — no live provider spend until budgets are authorized`). Never use marketing fluff or AI buzzwords.
- **Capitalisation:** Sentence case for headings, labels, buttons, and table headers (`Control plane status`, `Open epics`, `Capability probes`); uppercase monospace/label-sm only for compact telemetry keys (`MODE`, `FRESHNESS`, `GITHUB`, `CEZAR`, `SPEND`).
- **Button and action labels:** Action-oriented verb phrases (`Open epics`, `Review approvals`, `Authorize budget`, `Run probe`), never `Submit` or `OK`.
- **Empty, loading, and error states:** Every table and panel names what is absent and why (`No active workstreams — create an epic in Epics to dispatch agents`, `cezar.auth — unsupported in current runtime`), with a concrete next step when actionable.
- **Numbers, dates, and units:** All timestamps, counts, and currency figures use `tabular-nums` (`Dec 2, 2026, 02:08 UTC`, `$0.00 / $250.00`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Banner** → `@components/banner.html` — `banner-info`, `banner-with-action`, `banner-dismissible`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Table** → `@components/table.html` — `table-standard`, `table-interactive`, `table-selectable`
