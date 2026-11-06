#!/usr/bin/env node
/* Writes src/tools.json: the device kit's tool catalog (hub/public/agent/atlas-tools.mjs createTools()), which
   the core's MCP server lists and checks calls against, so its tools have the same names, descriptions,
   arguments and hidden old names as today's. Run it after the kit's catalog changes (hub/ is frozen until parity,
   and the side-by-side check compares tools/list with today's backend):

     node krnl/crates/krnl-mcp/catalog.mjs          write it
     node krnl/crates/krnl-mcp/catalog.mjs --check  exit 1 if it is out of date */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTools, LOCAL_FILE_ACTIONS } from '../../../hub/public/agent/atlas-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'src', 'tools.json');
// The kit's default agent name: what the remote catalog says before handler.ts removes the agent argument.
// Each tool's properties in the order the kit lists them, which its refusals name them in (unknownArgumentsError):
// the core keeps JSON objects with their keys sorted.
const tools = createTools().map((t) => ({ ...t, propertyOrder: Object.keys(t.inputSchema.properties ?? {}) }));
const text = `${JSON.stringify({ tools, localFileActions: [...LOCAL_FILE_ACTIONS] }, null, 1)}\n`;
if (process.argv.includes('--check')) {
  const now = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
  if (now !== text) {
    console.error('krnl-mcp/src/tools.json is out of date: run node krnl/crates/krnl-mcp/catalog.mjs');
    process.exit(1);
  }
  console.log(`tools.json matches the kit: ${tools.length} tools`);
} else {
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(process.cwd(), OUT)}: ${tools.length} tools`);
}
