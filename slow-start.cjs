// Applied only to the throwaway copies, never to the branch: node slow-start.cjs <copy>/packages/host/src/app-context.ts
const fs = require('fs');
const file = process.argv[2];
const start = '      await this.ensureCatalogForModel(this.store.thread(threadId)?.modelId);\n';
const keep = '      keep: async (threadId, message) => {\n';
let s = fs.readFileSync(file, 'utf8');
if (s.split(start).length !== 2 || s.split(keep).length !== 2) throw new Error('place not found');
s = s
  .replace(start, '      await new Promise(r => setTimeout(r, 1500)); // proof only\n' + start)
  .replace(keep, keep + "        if (message.text.includes('[unsaved]')) throw new Error('disk full'); // proof only\n");
fs.writeFileSync(file, s);
