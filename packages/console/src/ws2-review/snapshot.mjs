/**
 * Page-side snapshot gathering for the WS2 review.
 *
 * `collectSnapshotInPage` is serialized and executed in the browser by
 * Playwright; it must stay self-contained (no references to module scope).
 * The snapshot is plain JSON so the pure checklist evaluator can be unit
 * tested without a browser.
 */
export function collectSnapshotInPage() {
  const clean = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();

  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const style = getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const panelFor = (el) => {
    const section = el.closest("section");
    if (section) {
      const labelledBy = section.getAttribute("aria-labelledby");
      if (labelledBy) {
        const label = document.getElementById(labelledBy);
        if (label && clean(label.textContent)) return clean(label.textContent);
      }
      const heading = section.querySelector("h2, h3");
      if (heading && clean(heading.textContent)) return clean(heading.textContent);
    }
    if (el.closest(".page-head")) return "Page head";
    if (el.closest(".topbar")) return "Command bar";
    if (el.closest(".bottom-nav")) return "Bottom navigation";
    return "Page";
  };

  const unique = (values) => [...new Set(values.filter(Boolean))];

  const bodyText = document.body ? document.body.innerText || "" : "";
  const rawPlaceholders = unique(
    bodyText.match(/\b(?:undefined|NaN)\b|\bnull\b(?!\))|\[object Object\]/g) || [],
  );
  const rawIsoTimestamps = unique(
    bodyText.match(
      /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    ) || [],
  );
  const rawClockTimes = unique(bodyText.match(/\b\d{2}:\d{2}:\d{2}\b/g) || []);

  const buttons = [...document.querySelectorAll("button, [role='button']")]
    .filter(isVisible)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      text: clean(el.innerText),
      source: clean(el.textContent),
      ariaLabel: clean(el.getAttribute("aria-label")),
      title: clean(el.getAttribute("title")),
      inMain: Boolean(el.closest("main")),
      className: typeof el.className === "string" ? el.className : "",
    }));

  const actionLabels = [...document.querySelectorAll(".btn")]
    .filter(isVisible)
    .map((el) => ({
      kind: "action",
      tag: el.tagName.toLowerCase(),
      source: clean(el.textContent),
      transform: getComputedStyle(el).textTransform || "none",
    }))
    .filter((label) => label.source);

  const tableHeaders = [...document.querySelectorAll("main th")]
    .filter(isVisible)
    .map((el) => ({
      kind: "table-header",
      source: clean(el.textContent),
      transform: getComputedStyle(el).textTransform || "none",
    }))
    .filter((header) => header.source);

  const primaryButtons = [...document.querySelectorAll("main .btn-primary")]
    .filter(isVisible)
    .map((el) => clean(el.textContent));

  const amberPills = [...document.querySelectorAll(".pill-amber")]
    .filter(isVisible)
    .map((el) => ({ text: clean(el.textContent), panel: panelFor(el) }))
    .filter((pill) => pill.text);

  const tables = [...document.querySelectorAll("main table")].map((table) => {
    const headers = [...table.querySelectorAll("thead th")].map((th) => clean(th.textContent));
    const rows = [...table.querySelectorAll("tbody tr")];
    const firstColumn = rows
      .map((row) => clean(row.querySelector("td") ? row.querySelector("td").textContent : ""))
      .filter(Boolean);
    const columns = headers.map((header, index) => {
      const cells = rows
        .map((row) => row.querySelectorAll("td")[index])
        .filter(Boolean);
      return {
        header,
        aligns: unique(cells.map((cell) => getComputedStyle(cell).textAlign || "start")),
        missingTabularFigures: cells.some((cell) =>
          isVisible(cell) && /\d/.test(cell.innerText) &&
          !getComputedStyle(cell).fontVariantNumeric.includes("tabular-nums")
        ),
      };
    });
    return { panel: panelFor(table), headers, firstColumn, columns };
  });

  const viewportWidth = document.documentElement.clientWidth;
  const mode = document.querySelector(".status-cluster .posture-chip:not(.spend)");
  const bounds = mode?.getBoundingClientRect();
  const scrollWidth = document.documentElement.scrollWidth;
  const overflowingPanels = unique(
    [...document.querySelectorAll("main *")]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && (rect.right > viewportWidth + 1 || rect.left < -1);
      })
      .map(panelFor),
  );

  return {
    layout: {
      viewportWidth,
      scrollWidth,
      horizontalOverflow: scrollWidth - viewportWidth,
      overflowingPanels,
    },
    text: {
      rawPlaceholders,
      rawIsoTimestamps,
      rawClockTimes,
    },
    controls: {
      buttons,
      actionLabels,
      tableHeaders,
      primaryButtons,
    },
    design: {
      amberPills,
      postureVisible: Boolean(isVisible(mode) && clean(mode.innerText) &&
        bounds.top >= 0 && bounds.bottom <= window.innerHeight &&
        bounds.left >= 0 && bounds.right <= viewportWidth),
    },
    tables,
  };
}
