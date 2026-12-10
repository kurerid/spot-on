---
name: design-compare-layout-transfer
description: Reproduce a user-provided web design faithfully and validate it with the local Design Compare CLI. Use for screenshot or design-PNG implementation work where visual differences must be measured and diagnosed.
---

# Design Compare Layout Transfer

Use this workflow when a user supplies a design image and asks for an implementation that matches it. Follow the current authorization and design-reproduction rules. A supplied screenshot alone does not establish permission to reproduce a proprietary interface exactly. When the user has the needed rights, preserve the visual details they requested. Keep the requested interaction behavior working while changing the presentation.

## Establish a reproducible comparison

1. Find the project instructions, the design PNG, the dev-server entry point, and existing scenario files before editing. Read the project README because its Design Compare version is the source of truth for supported fields.
2. Resolve the CLI once. In a repository that builds Design Compare, prefer `node dist/cli/index.js`; build it with the repository's documented build command if `dist/cli/index.js` is absent or stale. In another project, use `design-compare` when `command -v design-compare` succeeds. Confirm the selected command with `--version`, `review --help`, and `doctor` before depending on browser capture. Check the current JSON schema or README before using optional comparison features.
3. Compare the same page state as the design. Set the viewport to the PNG dimensions, use the same route, and make `actions`, `ready`, date/time, and mock data deterministic. Use stable `testId` locators where available. When the design shows populated data, prefer local fixtures or scenario `mocks` over a live changing backend.
4. Run `review` before making visual claims. With a scenario, use:

   ```bash
   design-compare review --config design-compare.json --json
   ```

   Or replace the executable with `node dist/cli/index.js`. Read the returned `reportPath` and open `report.html`.

## Iterate from evidence

Use Design Compare CLI as the sole tool for visual comparison between the design and the implementation. Inspect its generated report and PNG artifacts to understand discrepancies. Do not perform independent screenshot comparisons, pixel analysis, image-diff scripts, or use other comparison tools. Browser tools and DOM inspection may be used for navigation, interaction, and investigating implementation details; visual comparison and quantitative conclusions must come from the CLI and its artifacts. If the CLI cannot answer a comparison question, say so and report the limitation rather than substituting another comparison method.

Read these report fields separately:

- `executionStatus` says whether Chromium completed the scenario.
- `comparisonStatus` is `match` when image dimensions match and Pixelmatch finds zero active differences after configured masks.
- `comparison.withinTolerance` says whether configured limits were met.
- `diffPercentage` is a measurement, not a verdict about visual fidelity.

Use `reference.png`, `actual.png`, `diff.png`, and `overlay.png` together. Start with viewport, state, large layout regions, widths, heights, and separators. Then correct typography, spacing, colors, icons, and small details. Re-run `review` after each meaningful visual change. A low global percentage can still conceal a conspicuous mismatch in a small area, and a high percentage can come from a data-dependent region.

For a suspected local positioning error, add a manual `comparison.shiftRegions` entry or run:

```bash
design-compare review --config design-compare.json \
  --shift-region 1090,152,234,700 --json
```

Treat `dx` and `dy` as a pixel-level hypothesis about the actual PNG, not proof of a CSS cause. Inspect the highlighted region and the underlying DOM before changing CSS.

## Data-dependent content

If the design has records but the page is empty, do not mask the region merely to reduce the percentage. First make the page populated with deterministic mock data when the layout needs verification.

When an empty state is intentional, use `comparison.contentRegions` only for viewport capture with CSS scale. The HTML report can select a rectangle on the reference PNG and copy a starter fragment. Complete its `container`, `rows`, and `emptyState` locators with elements from the same DOM container. The CLI excludes the reference rectangle from its secondary content comparison only after it confirms one visible empty state and no visible rows. The primary comparison remains the source of record. Report any region marked `invalid`, `unsupported`, or unverified instead of treating it as matched.

```json
{
  "comparison": {
    "contentRegions": [{
      "id": "catalog-rows",
      "label": "Catalog rows",
      "reference": { "x": 252, "y": 150, "width": 1712, "height": 710 },
      "container": { "testId": "catalog-body" },
      "rows": { "testId": "catalog-row" },
      "emptyState": { "testId": "catalog-empty" },
      "whenEmpty": "exclude"
    }]
  }
}
```

Use `comparison.ignoreRegions` only for known, explicitly justified unstable pixels. Give each region a concrete reason. It changes the denominator, so report it as excluded rather than solved.

## Completion

Run the repository's required type checks and tests after implementation. Report the command used, report path, comparison status, percentage, excluded or unverified regions, and visible remaining differences. Use `approve --confirm` or replace an approved baseline only after the user explicitly asks for approval. Do not create or update visual baselines as part of ordinary layout transfer.
