import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const source = await readFile(new URL('../tests/fixtures/demo.html', import.meta.url), 'utf8');
const designs = new URL('../examples/designs/', import.meta.url);
const designCss = `<style>
body{background:#f3f5f8}
header{background:#6d3965}
.primary{background:#9c462b;border-color:#9c462b}
th{background:#cedbf2}
td:last-child{color:#2d5553}
dialog,.menu{border-color:#69428e}
</style>`;
const browser = await chromium.launch({ chromiumSandbox: true });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 620 }, deviceScaleFactor: 1 });
  await page.setContent(source.replace('</head>', designCss + '</head>'));
  const save = (target, name, extra = {}) => target.screenshot({
    path: fileURLToPath(new URL(name + '.png', designs)),
    animations: 'disabled', caret: 'hide', scale: 'css', ...extra,
  });
  const button = name => page.getByTestId(name);
  await save(page, 'page');
  await save(page, 'full-page', { fullPage: true });
  await save(button('users-table'), 'component');
  await button('create-user-button').click();
  await save(button('create-user-modal'), 'modal');
  await page.keyboard.press('Escape');
  await button('filter-button').click();
  await save(button('status-menu'), 'dropdown');
} finally {
  await browser.close();
}
