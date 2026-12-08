// Settings written by the bundle's setup job (catalog.schema and the Genie space id). Loaded before any
// other module reads process.env. Real environment variables win, so local dev can override them.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const file = resolve(process.cwd(), 'runtime.json');
if (existsSync(file)) {
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  for (const [k, v] of Object.entries(cfg)) if (!process.env[k] && v) process.env[k] = v;
}
