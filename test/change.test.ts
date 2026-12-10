import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeFields, changeRefusal, clientLabel, isClientLabel, missingChangeFields } from '../src/change.js';

test('finds the change fields a project needs that a change leaves out', () => {
  assert.deepEqual(missingChangeFields({ required: ['reason', 'ticket'] }, { reason: 'Fix', ticket: '  ' }), ['ticket']);
  assert.deepEqual(missingChangeFields({ required: [] }, {}), []);
  assert.equal(changeRefusal(['reason']), 'This project needs reason on every change. Add it and try again.');
  assert.deepEqual(changeFields({ reason: ' Fix login ', ticket: '', environment: 'prod', other: 'x' }), { reason: 'Fix login', environment: 'prod' });
});

test('makes a client label the API accepts from any client name and id', () => {
  assert.equal(clientLabel('Claude CLI', 'ab12cd'), 'Claude-CLI-ab12cd');
  assert.equal(clientLabel(undefined, 'ab12cd'), 'MCP-ab12cd');
  assert.equal(clientLabel('...', 'ab12cd'), 'MCP-ab12cd');
  for (const label of [clientLabel('x'.repeat(200), 'ab12cd'), clientLabel('Cursor', '#'.repeat(20) + 'f'.repeat(30)), clientLabel('é', 'ab')]) {
    assert.equal(isClientLabel(label), true, label);
  }
  assert.equal(isClientLabel('bad label!'), false);
  assert.equal(isClientLabel('-leading'), false);
});
