import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { healthBody, pingDb } from '../src/health.js';
import {
  captureBody,
  errorName,
  exceptionBody,
  LIB,
  productProperties,
  traceIdFrom,
} from '../src/obs.js';

describe('obs', () => {
  it('keeps a safe trace id and replaces anything else', () => {
    assert.equal(traceIdFrom('abc_DEF-1234'), 'abc_DEF-1234');
    assert.equal(traceIdFrom('00-' + 'ab'.repeat(16) + '-' + 'cd'.repeat(8) + '-01'), 'ab'.repeat(16));
    assert.notEqual(traceIdFrom('has spaces'), 'has spaces');
    assert.notEqual(traceIdFrom('short'), 'short');
    assert.notEqual(traceIdFrom(''), '');
  });

  it('sends project and release events with the versimo-api library and no free text', () => {
    const body = captureBody('phc_testkey', 'module_released', productProperties('promote'));
    assert.ok(body);
    assert.equal(body.properties.$lib, LIB);
    assert.equal(body.properties.$process_person_profile, false);
    assert.equal(body.properties.action, 'promote');
    assert.equal(body.properties.outcome, 'ok');
    assert.equal(body.distinct_id, 'versimo-api');
    assert.equal(captureBody('phx_secret', 'module_released', productProperties('promote')), null);
    assert.equal(productProperties('user@example.com').action, undefined);
  });

  it('records an exception as a type only', () => {
    const body = exceptionBody('phc_testkey', new Error('email user@example.com token sk-secret'));
    assert.ok(body);
    const list = body.properties.$exception_list as Array<{ type: string; value: string }>;
    assert.equal(list[0]?.type, 'Error');
    assert.equal(list[0]?.value, 'redacted');
    assert.equal(JSON.stringify(body).includes('user@example.com'), false);
    assert.equal(JSON.stringify(body).includes('sk-secret'), false);
    assert.equal(errorName('nope'), 'Error');
  });

  it('pings the database and hides the failure', async () => {
    assert.equal(await pingDb(async () => [{ ok: 1 }]), true);
    assert.equal(await pingDb(async () => [{ ok: '1' }]), true);
    assert.equal(await pingDb(async () => [{ ok: 0 }]), false);
    assert.equal(
      await pingDb(async () => {
        throw new Error('password=secret');
      }),
      false,
    );
    assert.deepEqual(healthBody(true, true), { status: 'ok', db: 'ok', read: 'ok' });
    assert.deepEqual(healthBody(false, false), { status: 'error', db: 'error', read: 'error' });
  });
});
