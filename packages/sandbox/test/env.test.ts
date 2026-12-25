import assert from 'node:assert/strict';
import {test} from 'node:test';

import {commandEnv, withoutDatabaseUrls} from '../src/index.ts';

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

test("command environments drop Boxy's own database URLs but keep a project's", () => {
  const env = commandEnv({
    PATH: '/usr/bin',
    N8N_WERK_LOCAL_PG_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
    N8N_LOOP_LOCAL_PG_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
    N8N_WERK_DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    N8N_LOOP_DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    ROKURA_DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    DATABASE_URL: 'postgres://user:secret@localhost/my_project',
    TEST_DATABASE_URL: 'postgres://user:secret@localhost/my_project_test',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.N8N_WERK_LOCAL_PG_URL, undefined);
  assert.equal(env.N8N_LOOP_LOCAL_PG_URL, undefined);
  assert.equal(env.N8N_WERK_DATABASE_URL, undefined);
  assert.equal(env.N8N_LOOP_DATABASE_URL, undefined);
  assert.equal(env.ROKURA_DATABASE_URL, undefined);
  // A command's own project database URL is not Boxy's and must stay, or its tools break.
  assert.equal(env.DATABASE_URL, 'postgres://user:secret@localhost/my_project');
  assert.equal(
    env.TEST_DATABASE_URL,
    'postgres://user:secret@localhost/my_project_test',
  );
});

test('withoutDatabaseUrls drops only Boxy database URLs, keeping API keys and project URLs', () => {
  const env = withoutDatabaseUrls({
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-user',
    N8N_WERK_LOCAL_PG_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
    N8N_WERK_DATABASE_URL: 'postgres://user:secret@db.example.com/app',
    DATABASE_URL: 'postgres://user:secret@localhost/my_project',
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.N8N_WERK_LOCAL_PG_URL, undefined);
  assert.equal(env.N8N_WERK_DATABASE_URL, undefined);
  // A user script keeps its own model key and its own project database URL.
  assert.equal(env.OPENAI_API_KEY, 'sk-user');
  assert.equal(env.DATABASE_URL, 'postgres://user:secret@localhost/my_project');
});
