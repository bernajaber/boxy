// Makes a synthetic .loopthread with many shown-page files, so the import takes seconds. No real data.
import {writeFileSync} from 'node:fs';

import {zipSync} from 'fflate';

const [out, count] = [process.argv[2], Number(process.argv[3])];
const enc = new TextEncoder();
const json = v => enc.encode(JSON.stringify(v));
const files = {
  'manifest.json': json({
    formatVersion: 1,
    app: {version: '0.1.5', os: 'darwin', arch: 'arm64'},
    exportedAt: Date.now(),
    threadId: 'theirs',
    title: 'Orphan probe',
    turns: 1,
    running: false,
    repos: [],
    secretsRedacted: 0,
    missing: [],
  }),
  'thread.json': json({
    history: [
      {role: 'user', content: 'hello from the import'},
      {role: 'assistant', content: 'hi'},
    ],
    events: [
      {type: 'turn.started', text: 'hello from the import', at: 1, sessionId: 'x', seq: 0},
      {type: 'turn.finished', status: 'completed', usage: {inputTokens: 1, outputTokens: 1}, sessionId: 'x', seq: 1},
    ],
  }),
  'attachments/note.txt': enc.encode('attached'),
  'pages/index.html': enc.encode('<p>page</p>'),
};
for (let i = 0; i < count; i++) files[`attachments/previews/big/f${i}.html`] = enc.encode(`<p>${i}</p>`.repeat(20));
writeFileSync(out, zipSync(files));
