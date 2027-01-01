import {API_ROUTES} from '@n8n-werk/protocol/constants';

import type {DeviceStore} from './devices';
import type {Gate, Reached} from './http';
import {
  assertSameOriginMutation,
  clearSessionCookieHeaders,
  HttpError,
  readJson,
  requestToken,
  send,
  sessionCookieHeader,
} from './respond';

/** One person's server: devices pair with a code from the server's log, and all reach the same host. */
export function deviceGate(
  devices: DeviceStore,
  host: Reached,
  opts: {foldersRoot?: string} = {},
): Gate {
  return {
    refusal: 'Pair this device first.',
    reach: token => (devices.authenticate(token) ? host : undefined),
    capabilities: () => ({
      signIn: 'pairing',
      ownMachine: true,
      ...(opts.foldersRoot && {serverFolders: opts.foldersRoot}),
    }),
    async routes(req, res, path) {
      const method = req.method ?? 'GET';

      const authed = () => {
        assertSameOriginMutation(req);
        const token = requestToken(req);

        if (!token || !devices.authenticate(token))
          throw new HttpError(401, 'Pair this device first.');

        return token;
      };

      if (method === 'GET' && path === API_ROUTES.me) {
        const token = authed();
        res.setHeader('set-cookie', sessionCookieHeader(req, token));
        send(res, 200, {paired: true});

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.signOut) {
        const token = authed();
        const device = devices.authenticate(token);
        if (device) devices.revoke(device.id);
        res.setHeader('set-cookie', clearSessionCookieHeaders(req));
        send(res, 200, {ok: true});

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.pair) {
        assertSameOriginMutation(req);
        const body = (await readJson(req)) as {code?: unknown; name?: unknown};
        const paired = devices.pair(
          typeof body?.code === 'string' ? body.code : '',
          typeof body?.name === 'string' ? body.name : 'Device',
        );

        if (!paired)
          throw new HttpError(403, 'That code is wrong or has expired.');
        res.setHeader('set-cookie', sessionCookieHeader(req, paired.token));
        send(res, 200, paired);

        return true;
      }

      if (method === 'GET' && path === API_ROUTES.devices) {
        authed();
        send(res, 200, devices.list());

        return true;
      }

      if (method === 'POST' && path === API_ROUTES.pairings) {
        authed();
        send(res, 200, devices.newPairingCode());

        return true;
      }

      const revoke = /^\/api\/devices\/([0-9a-f]+)$/.exec(path);

      if (method === 'DELETE' && revoke) {
        authed();
        if (!devices.revoke(revoke[1]!))
          throw new HttpError(404, 'No such device.');
        send(res, 200, {ok: true});

        return true;
      }

      return false;
    },
  };
}
