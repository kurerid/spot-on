import * as z from 'zod';

export const MAX_IMAGE_SIDE = 16_384;
export const MAX_IMAGE_PIXELS = 16_000_000;
const shortText = z.string().min(1).max(1024);
const filePath = z.string().min(1).max(4096).regex(/^[^\x00-\x1f]+$/, 'Paths cannot contain control characters');
export const slug = z.string().regex(/^(?!(?:[Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Mm][0-9]|[Ll][Pp][Tt][0-9])$)[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/,
  'Use 1–80 letters, digits, hyphens or underscores, starting with a letter or digit. Windows device names are reserved.');
const time = z.number().int().min(1).max(120_000);
const httpUrl = z.url({ protocol: /^https?$/ });
const roles = z.enum([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell',
  'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion',
  'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell',
  'group', 'heading', 'img', 'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'marquee',
  'math', 'meter', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none',
  'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row',
  'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status',
  'strong', 'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox',
  'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
]);
const locatorContext = {
  index: z.number().int().min(0).max(100_000).optional(),
  frame: shortText.optional().describe('CSS selector of a unique iframe'),
};
const exact = z.boolean().optional();
export const locatorSchema = z.union([
  z.strictObject({ css: shortText, ...locatorContext }),
  z.strictObject({ testId: shortText, ...locatorContext }),
  z.strictObject({ role: roles, name: shortText.optional(), exact, ...locatorContext }),
  z.strictObject({ label: shortText, exact, ...locatorContext }),
  z.strictObject({ text: shortText, exact, ...locatorContext }),
]);
const actionBase = { locator: locatorSchema, timeout: time.optional() };
export const waitSchema = z.strictObject({
  ...actionBase,
  state: z.enum(['visible', 'hidden', 'attached', 'detached']).default('visible'),
});
const mouse = { button: z.enum(['left', 'middle', 'right']).optional() };
const choice = z.union([
  z.string(),
  z.strictObject({ value: z.string() }),
  z.strictObject({ label: z.string() }),
  z.strictObject({ index: z.number().int().min(0) }),
]);
const actions = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('click'), ...actionBase, ...mouse }),
  z.strictObject({ type: z.literal('dblclick'), ...actionBase, ...mouse }),
  z.strictObject({ type: z.literal('hover'), ...actionBase }),
  z.strictObject({ type: z.literal('fill'), ...actionBase, value: z.string().max(40_000) }),
  z.strictObject({ type: z.literal('press'), ...actionBase, key: shortText }),
  z.strictObject({ type: z.literal('selectOption'), ...actionBase, value: z.union([choice, z.array(choice).max(100)]) }),
  z.strictObject({ type: z.literal('check'), ...actionBase }),
  z.strictObject({ type: z.literal('uncheck'), ...actionBase }),
  waitSchema.extend({ type: z.literal('waitFor') }),
  z.strictObject({ type: z.literal('scrollIntoView'), ...actionBase }),
]);
const viewport = z.strictObject({
  width: z.number().int().min(1).max(MAX_IMAGE_SIDE).default(1440),
  height: z.number().int().min(1).max(MAX_IMAGE_SIDE).default(900),
});
const browser = z.strictObject({
  headless: z.boolean().default(true),
  sandbox: z.boolean().default(true),
  deviceScaleFactor: z.number().min(0.5).max(4).default(1),
  locale: shortText.default('en-US'),
  timezoneId: shortText.default('UTC'),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).default('light'),
  reducedMotion: z.enum(['reduce', 'no-preference']).default('reduce'),
  timeout: time.default(10_000),
  navigationTimeout: time.default(30_000),
});
const captureOptions = {
  animations: z.enum(['disabled', 'allow']).default('disabled'),
  caret: z.enum(['hide', 'initial']).default('hide'),
  scale: z.enum(['css', 'device']).default('css'),
  waitForImages: z.boolean().default(true),
  waitForFonts: z.boolean().default(true),
};
export const captureSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('viewport'), ...captureOptions }),
  z.strictObject({ mode: z.literal('fullPage'), ...captureOptions }),
  z.strictObject({ mode: z.literal('element'), target: locatorSchema, ...captureOptions }),
]);
const coordinate = z.number().int().min(0).max(MAX_IMAGE_SIDE);
export const regionSchema = z.strictObject({
  x: coordinate, y: coordinate,
  width: coordinate.min(1), height: coordinate.min(1),
  reason: shortText,
});
export const shiftRegionSchema = z.strictObject({
  x: coordinate, y: coordinate,
  width: coordinate.min(1), height: coordinate.min(1),
});
export const contentRegionSchema = z.strictObject({
  id: slug,
  label: shortText,
  reference: shiftRegionSchema,
  container: locatorSchema,
  rows: locatorSchema,
  emptyState: locatorSchema,
  whenEmpty: z.literal('exclude'),
});
export const comparisonSchema = z.strictObject({
  threshold: z.number().min(0).max(1).default(0.1),
  maxDiffPixelRatio: z.number().min(0).max(1).optional(),
  maxDiffPixels: z.number().int().min(0).max(MAX_IMAGE_PIXELS).optional(),
  includeAA: z.boolean().default(false),
  ignoreRegions: z.array(regionSchema).max(100).default([]),
  shiftRegions: z.array(shiftRegionSchema).max(8).default([]),
  contentRegions: z.array(contentRegionSchema).max(20).default([]),
});
const auth = z.union([
  z.strictObject({ profile: slug, expectedUrl: httpUrl.optional() }),
  z.strictObject({ storageState: filePath, expectedUrl: httpUrl.optional() }),
]);
const mock = z.strictObject({
  url: shortText.describe('Playwright URL glob matched against the complete request URL'),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).default('GET'),
  status: z.number().int().min(200).max(599).default(200),
});
const scenarioFields = {
  name: slug.default('default'),
  project: slug.default('default'),
  baseUrl: httpUrl.optional(),
  url: shortText.describe('Absolute HTTP(S) URL or a route relative to baseUrl'),
  reference: filePath.optional(),
  baseline: filePath.optional(),
  outputDir: filePath.optional(),
  viewport: viewport.prefault({}),
  browser: browser.prefault({}),
  auth: auth.optional(),
  actions: z.array(actions).max(200).default([]),
  ready: z.array(waitSchema).max(100).default([]),
  capture: captureSchema.prefault({ mode: 'viewport' }),
  comparison: comparisonSchema.prefault({}),
  fixedTime: z.iso.datetime({ offset: true }).optional(),
  mocks: z.array(z.union([
    mock.extend({ json: z.json() }),
    mock.extend({ fixture: filePath, contentType: shortText.default('application/json') }),
  ])).max(50).default([]),
  environment: z.enum(['strict', 'warn', 'ignore']).default('warn'),
};
export const scenarioSchema = z.strictObject({
  $schema: filePath.optional(),
  schemaVersion: z.literal(1),
  ...scenarioFields,
});
export const configDefaultsSchema = z.strictObject({
  ...scenarioSchema.omit({ schemaVersion: true, $schema: true }).partial().shape,
  viewport: viewport.partial().optional(),
  browser: browser.partial().optional(),
  comparison: comparisonSchema.partial().optional(),
});
export const globalSchema = z.strictObject({
  schemaVersion: z.literal(1),
  defaults: configDefaultsSchema.optional(),
});
export const sourceScenarioSchema = configDefaultsSchema.extend({
  $schema: scenarioSchema.shape.$schema,
  schemaVersion: scenarioSchema.shape.schemaVersion,
});
export type Scenario = z.output<typeof scenarioSchema>;
export type LocatorSpec = z.output<typeof locatorSchema>;
export type Action = Scenario['actions'][number];
export type WaitSpec = z.output<typeof waitSchema>;
export type ComparisonOptions = z.output<typeof comparisonSchema>;
