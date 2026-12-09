/**
 * Writes docs/design/NOTIFICATION-CATALOG.md from the code. Run after changing a notification
 * type, its catalog entry or its channel policy:
 *
 *   cd apps/api && npm run notifications:catalog
 *
 * Sends nothing and reads no database. The catalog spec fails until the file is regenerated.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderCatalogMarkdown } from '../src/notifications/catalog/catalog-doc';

const src = resolve(__dirname, '../src');
const out = resolve(__dirname, '../../../docs/design/NOTIFICATION-CATALOG.md');
writeFileSync(out, renderCatalogMarkdown(src));
console.log(`Wrote ${out}`);
