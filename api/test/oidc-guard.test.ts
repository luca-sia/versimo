import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createOidc } from '../src/oidc.js';
import { fakeIdp, ISSUER } from './idp.js';

describe('OIDC discovery guards', () => {
  for (const [key, value] of [
    ['authorization_endpoint', 'https://evil.example/oauth2/authorize'],
    ['token_endpoint', 'https://evil.example/oauth2/token'],
    ['userinfo_endpoint', 'https://evil.example/oauth2/userinfo'],
    ['jwks_uri', 'https://evil.example/jwks'],
    ['end_session_endpoint', 'https://evil.example/oauth2/end-session'],
  ] as const) {
    it(`refuses ${key} from another origin`, async () => {
      const idp = fakeIdp('u', 'U', { discovery: { [key]: value } });
      await assert.rejects(createOidc(ISSUER, idp.fetch).endpoints(), new RegExp(`discovery-${key}`));
    });
  }

  it('refuses a discovery fetch that redirects', async () => {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, redirect: init?.redirect });
      if (init?.redirect !== 'manual') {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          userinfo_endpoint: `${ISSUER}/oauth2/userinfo`,
          jwks_uri: `${ISSUER}/jwks`,
        });
      }
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
    }) as typeof fetch;
    await assert.rejects(createOidc(ISSUER, f).endpoints(), /discovery-302/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.redirect, 'manual');
  });

  it('refuses a key fetch that redirects', async () => {
    const idp = fakeIdp();
    const token = await idp.logoutToken();
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === `${ISSUER}/jwks`) {
        seen.push({ url, redirect: init?.redirect });
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/jwks' } });
      }
      return idp.fetch(input, init);
    }) as typeof fetch;
    await assert.rejects(createOidc(ISSUER, f).logoutToken(token, { clientId: 'versimo' }), /jwks-302/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.redirect, 'manual');
  });
});
