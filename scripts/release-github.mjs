// Use only the native GitHub API in privileged jobs. The old repository is read
// during the first release, without forwarding Werk's workflow token.
import {createReadStream, statSync} from 'node:fs';

export const repository = 'bernajaber/boxy';
export const legacyRepository = 'n8n-io/werk-releases';
export const ciWorkflow = 'boxy-ci';

export function github(repo, token, request = fetch) {
  async function send(path, {method = 'GET', data, file, binary = false} = {}) {
    const headers = {
      Accept: binary
        ? 'application/octet-stream'
        : 'application/vnd.github+json',
    };

    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) headers['Content-Type'] = 'application/json';

    if (file) {
      headers['Content-Length'] = String(statSync(file).size);
      headers['Content-Type'] = 'application/octet-stream';
    }

    const host = file ? 'uploads.github.com' : 'api.github.com';
    const response = await request(`https://${host}/repos/${repo}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(file || binary ? 600_000 : 30_000),
      ...(data && {body: JSON.stringify(data)}),
      ...(file && {body: createReadStream(file), duplex: 'half'}),
    });

    if (!response.ok) {
      const remaining = response.headers?.get('x-ratelimit-remaining');
      let detail = '';

      try {
        const text = await response.text();

        if (text) {
          try {
            detail = JSON.parse(text).message || text;
          } catch {
            detail = text;
          }
        }
      } catch {}

      const suffix = [detail, remaining === '0' ? 'rate limit exhausted' : '']
        .filter(Boolean)
        .join('; ');

      throw new Error(
        `GitHub ${method} ${repo}${path} returned ${response.status}${suffix ? `: ${suffix}` : ''}`,
      );
    }

    if (response.status === 204) return;

    return binary ? response.body : response.json();
  }

  return {
    get: send,
    async all(path, key) {
      const items = [];

      for (let page = 1; ; page++) {
        const suffix = path.includes('?') ? '&' : '?';
        const response = await send(
          `${path}${suffix}per_page=100&page=${page}`,
        );

        const entries = key ? response[key] : response;
        if (!Array.isArray(entries))
          throw new Error(`Invalid response for ${path}`);
        items.push(...entries);
        if (entries.length < 100) return items;
      }
    },
    post: (path, data) => send(path, {method: 'POST', data}),
    patch: (path, data) => send(path, {method: 'PATCH', data}),
    upload: (id, name, file) =>
      send(`/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        file,
      }),
    deleteAsset: id => send(`/releases/assets/${id}`, {method: 'DELETE'}),
    download: id => send(`/releases/assets/${id}`, {binary: true}),
  };
}
