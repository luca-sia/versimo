import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealthMonitor, VersimoError, type HealthAlert, type ModuleRecord } from '../src/index.js';
import { postHogObserve } from '../src/posthog.js';
import { makeRecord } from './helpers.js';

const NOW = new Date('2026-04-01T10:00:00.000Z');

function memoryStore(initial: Record<string, ModuleRecord>) {
  const records = { ...initial };
  const writes: ModuleRecord[] = [];
  return {
    records,
    writes,
    store: {
      read: (m: string) => records[m],
      write: (r: ModuleRecord) => {
        writes.push(r);
        records[r.module] = r;
      },
    },
  };
}

type Call = { url: string; init?: RequestInit };

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { f, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('rolls back, writes the record and alerts when a check fails', async () => {
  const { store, writes, records } = memoryStore({ billing: makeRecord() });
  const alerts: HealthAlert[] = [];
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500 } },
    observe: () => ({ latencyMs: 900 }),
    alert: (a) => {
      alerts.push(a);
    },
    now: () => NOW,
  });
  const report = await monitor.check('billing');
  assert.equal(report.rolledBack, true);
  assert.equal(writes.length, 1);
  assert.equal(records.billing?.current, '2.3.1');
  assert.equal(records.billing?.history?.at(-1)?.reason, 'health: latency');
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0], {
    module: 'billing',
    at: NOW.toISOString(),
    version: '2.4.0',
    rolledBack: true,
    current: '2.3.1',
    failures: [{ check: 'latency', value: 900, limit: 500 }],
    text: 'Versimo: billing 2.4.0 failed its health checks (latency). Rolled back to 2.3.1.',
  });
});

test('a healthy module is not written and no alert is sent', async () => {
  const { store, writes } = memoryStore({ billing: makeRecord() });
  let alerts = 0;
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500 } },
    observe: () => ({ latencyMs: 100 }),
    alert: () => {
      alerts++;
    },
  });
  const report = await monitor.check('billing');
  assert.equal(report.verdict.healthy, true);
  assert.equal(writes.length, 0);
  assert.equal(alerts, 0);
});

test('with no last it alerts once per failing version, not on every check', async () => {
  const { store, writes } = memoryStore({ billing: makeRecord({ last: null }) });
  const alerts: HealthAlert[] = [];
  let latency = 900;
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500 } },
    observe: () => ({ latencyMs: latency }),
    alert: (a) => {
      alerts.push(a);
    },
  });
  await monitor.check('billing');
  await monitor.check('billing');
  assert.equal(writes.length, 0);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.text, 'Versimo: billing 2.4.0 failed its health checks (latency). There is no last version to roll back to.');
  latency = 100;
  await monitor.check('billing');
  latency = 900;
  await monitor.check('billing');
  assert.equal(alerts.length, 2, 'alerts again after it recovered and failed again');
});

test('a healthy tick with a throwing allowUrl hook does not clear the alert for a module with no last', async () => {
  const { store, writes } = memoryStore({ billing: makeRecord({ last: null }) });
  const alerts: HealthAlert[] = [];
  let latency = 900;
  let hookThrows = false;
  const failure = new Error('DNS lookup failed');
  const { f } = fakeFetch(() => new Response('ok'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500, url: 'https://billing.test/health' } },
    observe: () => ({ latencyMs: latency }),
    allowUrl: () => {
      if (hookThrows) throw failure;
      return true;
    },
    alert: (a) => {
      alerts.push(a);
    },
    fetch: f,
  });
  await monitor.check('billing');
  assert.equal(alerts.length, 1);
  latency = 100;
  hookThrows = true;
  await assert.rejects(monitor.check('billing'), (e: unknown) => e === failure);
  assert.equal(alerts.length, 1);
  latency = 900;
  hookThrows = false;
  await monitor.check('billing');
  assert.equal(writes.length, 0);
  assert.equal(alerts.length, 1);
});

test('fetches the check URL and treats a network error as status 0', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => {
    throw new TypeError('connection refused');
  });
  const monitor = createHealthMonitor({ store, checks: { billing: { url: 'https://billing.test/health' } }, fetch: f });
  const report = await monitor.check('billing');
  assert.equal(calls[0]?.url, 'https://billing.test/health');
  assert.equal(report.observation.urlStatus, 0);
  assert.equal(report.rolledBack, true);
});

test('a 2xx check URL passes', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f } = fakeFetch(() => new Response('ok', { status: 200 }));
  const monitor = createHealthMonitor({ store, checks: { billing: { url: 'https://billing.test/health' } }, fetch: f });
  assert.equal((await monitor.check('billing')).verdict.healthy, true);
});

test('reads error counts from PostHog for the current version', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => json({ results: [[12, 100]] }));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxErrorRate: 0.05 } },
    observe: postHogObserve({ host: 'https://eu.posthog.com/', projectId: 42, apiKey: 'phx_test', windowMinutes: 10, fetch: f }),
    fetch: f,
  });
  const report = await monitor.check('billing');
  assert.deepEqual(report.observation, { requests: 100, errors: 12 });
  assert.equal(report.rolledBack, true);
  const call = calls[0]!;
  assert.equal(call.url, 'https://eu.posthog.com/api/projects/42/query/');
  assert.equal((call.init?.headers as Record<string, string>).Authorization, 'Bearer phx_test');
  const body = JSON.parse(String(call.init?.body));
  assert.equal(body.query.kind, 'HogQLQuery');
  assert.deepEqual(body.query.values, { module: 'billing', version: '2.4.0' });
  assert.match(body.query.query, /\$exception/);
  assert.match(body.query.query, /properties\.versimo_module = \{module\}/);
  assert.match(body.query.query, /toIntervalMinute\(10\)/);
});

test('PostHog is not asked when the module has no error rate check', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => json({ results: [[0, 0]] }));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500 } },
    observe: postHogObserve({ projectId: 1, apiKey: 'k', fetch: f }),
    fetch: f,
  });
  await monitor.check('billing');
  assert.equal(calls.length, 0);
});

test('a PostHog failure throws SOURCE_ERROR and does not roll back', async () => {
  const { store, writes } = memoryStore({ billing: makeRecord() });
  const { f } = fakeFetch(() => json({ detail: 'nope' }, 401));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxErrorRate: 0.05 } },
    observe: postHogObserve({ projectId: 1, apiKey: 'bad', fetch: f }),
    fetch: f,
  });
  await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'SOURCE_ERROR');
  assert.equal(writes.length, 0);
});

test('unsafe PostHog property names are refused', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f } = fakeFetch(() => json({ results: [[0, 0]] }));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxErrorRate: 0.05 } },
    observe: postHogObserve({ projectId: 1, apiKey: 'k', moduleProperty: "x = 1 OR '1'", fetch: f }),
    fetch: f,
  });
  await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT');
});

test('your own observation wins over PostHog', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f } = fakeFetch(() => json({ results: [[50, 100]] }));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxErrorRate: 0.05 } },
    observe: async (m, r, c) => ({ ...(await postHogObserve({ projectId: 1, apiKey: 'k', fetch: f })(m, r, c)), requests: 100, errors: 0 }),
    fetch: f,
  });
  assert.equal((await monitor.check('billing')).verdict.healthy, true);
});

test('an alert URL gets the alert as JSON with a Slack text', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => new Response('ok'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 1 } },
    observe: () => ({ latencyMs: 2 }),
    alert: 'https://hooks.slack.test/abc',
    fetch: f,
  });
  await monitor.check('billing');
  assert.equal(calls[0]?.url, 'https://hooks.slack.test/abc');
  assert.equal(calls[0]?.init?.method, 'POST');
  const body = JSON.parse(String(calls[0]?.init?.body));
  assert.equal(body.module, 'billing');
  assert.match(body.text, /Rolled back to 2\.3\.1/);
});

test('missing and invalid records fail before any check', async () => {
  const { store } = memoryStore({ broken: { ...makeRecord(), rollout: 500 } as ModuleRecord });
  const monitor = createHealthMonitor({ store, checks: {} });
  await assert.rejects(monitor.check('nope'), (e: VersimoError) => e.code === 'NOT_FOUND');
  await assert.rejects(monitor.check('broken'), (e: VersimoError) => e.code === 'INVALID_RECORD');
});

test('refuses a check URL that is not http or https, or carries userinfo', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  for (const url of [
    'file:///etc/passwd',
    'ftp://billing.test/health',
    'https://user:pass@billing.test/health',
    'https://user@billing.test/health',
  ]) {
    const { f, calls } = fakeFetch(() => new Response('ok'));
    const monitor = createHealthMonitor({ store, checks: { billing: { url } }, fetch: f });
    await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT');
    assert.equal(calls.length, 0, url);
  }
});

test('an invalid check URL still lets the metric checks roll back, then reports the error', async () => {
  for (const url of ['ftp://b.test/h', 'https://user:pass@b.test/h']) {
    const { store, records } = memoryStore({ billing: makeRecord() });
    const alerts: HealthAlert[] = [];
    const { f, calls } = fakeFetch(() => new Response('ok'));
    const monitor = createHealthMonitor({
      store,
      checks: { billing: { url, maxLatencyMs: 1 } },
      observe: () => ({ latencyMs: 2 }),
      alert: (a) => void alerts.push(a),
      fetch: f,
    });
    await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT', url);
    assert.equal(calls.length, 0, url);
    assert.equal(records.billing?.current, '2.3.1', url);
    assert.equal(alerts.length, 1, url);
    assert.equal(alerts[0]?.rolledBack, true, url);
    assert.deepEqual(alerts[0]?.failures.map((x) => x.check), ['latency'], url);
  }
});

test('an allowUrl hook that throws still lets the metric checks roll back, then reports the error', async () => {
  const { store, records } = memoryStore({ billing: makeRecord() });
  const alerts: HealthAlert[] = [];
  const failure = new Error('DNS lookup failed');
  const { f, calls } = fakeFetch(() => new Response('ok'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { url: 'https://billing.test/health', maxLatencyMs: 1 } },
    observe: () => ({ latencyMs: 2 }),
    allowUrl: () => {
      throw failure;
    },
    alert: (a) => void alerts.push(a),
    fetch: f,
  });
  await assert.rejects(monitor.check('billing'), (e: unknown) => e === failure);
  assert.equal(calls.length, 0);
  assert.equal(records.billing?.current, '2.3.1');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.rolledBack, true);
  assert.deepEqual(alerts[0]?.failures.map((x) => x.check), ['latency']);
});

const redirectTo = (status: number, location: string) => new Response(null, { status, headers: { location } });

test('a redirect to an allowed URL is followed, checked and does not roll back', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { store } = memoryStore({ billing: makeRecord() });
    const { f, calls } = fakeFetch((url) => (url.endsWith('/health') ? redirectTo(status, '/health/') : new Response('ok')));
    const seen: string[] = [];
    const monitor = createHealthMonitor({
      store,
      checks: { billing: { url: 'http://billing.test/health' } },
      allowUrl: (url) => {
        seen.push(url);
        return true;
      },
      fetch: f,
    });
    const report = await monitor.check('billing');
    assert.equal(report.observation.urlStatus, 200, String(status));
    assert.equal(report.rolledBack, false);
    assert.deepEqual(seen, ['http://billing.test/health', 'http://billing.test/health/']);
    assert.deepEqual(calls.map((c) => c.url), seen);
    assert.ok(calls.every((c) => c.init?.redirect === 'manual'));
  }
});

test('a redirect to a refused URL is not fetched, names the target and does not roll back', async () => {
  for (const location of [
    'http://127.0.0.1/secret',
    'ftp://billing.test/health',
    'file:///etc/passwd',
    'https://user:pass@billing.test/health',
    'http://[bad',
  ]) {
    const { store, records } = memoryStore({ billing: makeRecord() });
    const before = records.billing?.current;
    const { f, calls } = fakeFetch(() => redirectTo(302, location));
    const monitor = createHealthMonitor({
      store,
      checks: { billing: { url: 'https://billing.test/health' } },
      allowUrl: (url) => new URL(url).hostname === 'billing.test',
      fetch: f,
    });
    await assert.rejects(
      monitor.check('billing'),
      (e: VersimoError) => e.code === 'INVALID_INPUT' && e.message.includes('redirects to'),
      location,
    );
    assert.equal(calls.length, 1, location);
    assert.equal(records.billing?.current, before);
  }
});

test('a refused redirect still lets the metric checks roll back, then reports the error', async () => {
  const { store, records } = memoryStore({ billing: makeRecord() });
  const before = records.billing?.current;
  const alerts: HealthAlert[] = [];
  const { f } = fakeFetch(() => redirectTo(302, 'ftp://billing.test/health'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { url: 'https://billing.test/health', maxLatencyMs: 1 } },
    observe: () => ({ latencyMs: 2 }),
    alert: (a) => void alerts.push(a),
    fetch: f,
  });
  await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.message.includes('redirects to'));
  assert.notEqual(records.billing?.current, before);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.rolledBack, true);
  assert.deepEqual(alerts[0]?.failures.map((x) => x.check), ['latency']);
});

test('the status at the end of a redirect decides the check', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f } = fakeFetch((url) =>
    url.endsWith('/health') ? redirectTo(301, 'https://billing.test/down') : new Response('no', { status: 503 }),
  );
  const monitor = createHealthMonitor({ store, checks: { billing: { url: 'https://billing.test/health' } }, fetch: f });
  const report = await monitor.check('billing');
  assert.equal(report.observation.urlStatus, 503);
  assert.equal(report.rolledBack, true);
});

test('a redirect loop fails the check after 20 redirects', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => redirectTo(302, '/health'));
  const monitor = createHealthMonitor({ store, checks: { billing: { url: 'https://billing.test/health' } }, fetch: f });
  const report = await monitor.check('billing');
  assert.equal(calls.length, 21);
  assert.equal(report.observation.urlStatus, 0);
  assert.equal(report.rolledBack, true);
});

test('an allowUrl hook can block a private check URL and let a public one through', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const blocked = fakeFetch(() => new Response('ok'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { url: 'http://127.0.0.1/health' } },
    allowUrl: (url) => !new URL(url).hostname.startsWith('127.'),
    fetch: blocked.f,
  });
  await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT');
  assert.equal(blocked.calls.length, 0);

  const allowed = fakeFetch(() => new Response('ok'));
  const ok = createHealthMonitor({
    store,
    checks: { billing: { url: 'https://billing.test/health' } },
    allowUrl: (url) => new URL(url).hostname === 'billing.test',
    fetch: allowed.f,
  });
  assert.equal((await ok.check('billing')).verdict.healthy, true);
  assert.equal(allowed.calls.length, 1);
});

test('refuses an alert URL that is not http or https, or carries userinfo, before any fetch', async () => {
  for (const alert of [
    'file:///tmp/alert',
    'ftp://hooks.slack.test/abc',
    'https://user:pass@hooks.slack.test/abc',
  ]) {
    const { store } = memoryStore({ billing: makeRecord() });
    const { f, calls } = fakeFetch(() => new Response('ok'));
    const monitor = createHealthMonitor({
      store,
      checks: { billing: { maxLatencyMs: 1 } },
      observe: () => ({ latencyMs: 2 }),
      alert,
      fetch: f,
    });
    await assert.rejects(monitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT');
    assert.equal(calls.length, 0, alert);
  }
});

test('the alert fetch uses manual redirects and the allowUrl hook', async () => {
  const { store } = memoryStore({ billing: makeRecord() });
  const { f, calls } = fakeFetch(() => new Response('ok'));
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 1 } },
    observe: () => ({ latencyMs: 2 }),
    alert: 'https://hooks.slack.test/abc',
    allowUrl: (url) => new URL(url).hostname === 'hooks.slack.test',
    fetch: f,
  });
  await monitor.check('billing');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.init?.redirect, 'manual');

  const blocked = fakeFetch(() => new Response('ok'));
  const privateMonitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 1 } },
    observe: () => ({ latencyMs: 2 }),
    alert: 'http://169.254.169.254/latest/meta-data',
    allowUrl: (url) => new URL(url).hostname !== '169.254.169.254',
    fetch: blocked.f,
  });
  await assert.rejects(privateMonitor.check('billing'), (e: VersimoError) => e.code === 'INVALID_INPUT');
  assert.equal(blocked.calls.length, 0);
});

test('start checks every module on a timer and reports errors without stopping', async () => {
  const { store, records } = memoryStore({ billing: makeRecord() });
  const errors: string[] = [];
  let latency = 100;
  const monitor = createHealthMonitor({
    store,
    checks: { billing: { maxLatencyMs: 500 } },
    observe: () => ({ latencyMs: latency }),
    onError: (m) => errors.push(m),
  });
  const stop = monitor.start(['missing', 'billing'], 5);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(records.billing?.current, '2.4.0');
  latency = 900;
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assert.equal(records.billing?.current, '2.3.1');
  assert.ok(errors.length >= 1 && errors.every((m) => m === 'missing'));
});
