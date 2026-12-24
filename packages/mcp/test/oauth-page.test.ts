import assert from 'node:assert/strict';
import test from 'node:test';

import {oauthCallbackPage} from '../src/oauth-page.ts';

test('oauthCallbackPage renders success state with service name and cleans URL query params', () => {
  const html = oauthCallbackPage({ok: true, service: 'Gmail'});
  assert.match(html, /Signed in to Gmail/);
  assert.match(html, /You can close this tab and return to Boxy\./);
  assert.match(html, /history\.replaceState/);
  assert.match(html, /rel="icon"/);
});

test('oauthCallbackPage renders failure state and escapes untrusted error and service text', () => {
  const html = oauthCallbackPage({
    ok: false,
    service: '<script>alert(1)</script>',
    error: 'access_denied <img src=x onerror=alert(1)>',
    returnTo: 'the terminal',
  });

  assert.match(html, /Sign-in didn't finish/);
  assert.match(html, /Return to the terminal to try again\./);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /access_denied &lt;img src=x onerror=alert\(1\)&gt;/);
});
