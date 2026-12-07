import { mkdir, writeFile } from 'node:fs/promises';
import * as z from 'zod';
import { jsonText } from '../files.js';
import { sourceScenarioSchema } from './schema.js';

const directory = new URL('../../schemas/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL('scenario.schema.json', directory), jsonText({
  title: 'Design Compare Scenario v1',
  ...z.toJSONSchema(sourceScenarioSchema, { io: 'input', target: 'draft-2020-12', reused: 'ref' }),
}));
