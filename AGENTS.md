# Design Compare

Run `npm run typecheck` and `npm test` before delivering changes. Install the matching Chromium with `npx playwright install chromium` if needed.

Edit `src/config/schema.ts` to change the scenario contract. The build regenerates `schemas/scenario.schema.json` from that source. Keep the README, examples and tests aligned with CLI behavior.

Use the local fixtures for browser tests. Keep screenshots, user configurations and authorization state out of version control. Approving visual baselines requires the developer's explicit authorization.
