import assert from 'node:assert/strict';
import {test} from 'node:test';

import {commandEnv} from '../src/index.ts';

test('command environments drop model API keys and keep everything else', () => {
  const env = commandEnv({
    PATH: '/usr/bin',
    HOME: '/Users/dev',
    ANTHROPIC_API_KEY: 'sk-ant',
    openai_api_key: 'sk-openai',
    NPM_TOKEN: 'not-a-model-key',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/Users/dev');
  assert.equal(env.NPM_TOKEN, 'not-a-model-key');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.openai_api_key, undefined);
});

test('command environments drop database connection URLs so a command cannot read the login', () => {
  const env = commandEnv({
    PATH: '/usr/bin',
    N8N_WERK_LOCAL_PG_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
    N8N_LOOP_LOCAL_PG_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
    DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    N8N_WERK_DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    PGDATABASE: 'postgres',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.N8N_WERK_LOCAL_PG_URL, undefined);
  assert.equal(env.N8N_LOOP_LOCAL_PG_URL, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.N8N_WERK_DATABASE_URL, undefined);
  // A plain database name is not a credential; it stays.
  assert.equal(env.PGDATABASE, 'postgres');
});
