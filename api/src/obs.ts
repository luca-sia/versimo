/**
 * Request logs and PostHog capture for the API.
 * Events carry an action and an outcome only. No names, mail, keys or error text.
 */

export const POSTHOG_HOST = 'https://eu.i.posthog.com';
export const LIB = 'versimo-api';

export type ProductEventName =
  | 'project_created'
  | 'project_renamed'
  | 'project_deleted'
  | 'module_created'
  | 'module_released';

const EVENT = /^\$?[a-z0-9_]{1,64}$/;
const ACTION = /^(create|rename|delete|draft|promote|rollback|rollout)$/;
const TRACE = /^[A-Za-z0-9_-]{8,64}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

export interface CaptureBody {
  api_key: string;
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
}

/** A caller supplied trace id when it is safe to echo, otherwise a new one. */
export function traceIdFrom(header: string | null): string {
  const raw = header?.trim() ?? '';
  const parent = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/i.exec(raw);
  if (parent?.[1]) return parent[1];
  if (TRACE.test(raw)) return raw;
  return crypto.randomUUID().replaceAll('-', '');
}

export function logLine(fields: {
  trace_id: string;
  level: 'info' | 'error';
  event: string;
  duration_ms: number;
  status?: number;
}): string {
  return JSON.stringify({ service: 'versimo-api', env: 'production', ...fields });
}

export function errorName(error: unknown): string {
  return error instanceof Error && ERROR_NAME.test(error.name) ? error.name : 'Error';
}

/** One JSON line. The name only, never the message or the stack. */
export function logFailure(event: string, error: unknown): void {
  console.error(JSON.stringify({ service: 'versimo-api', level: 'error', event, name: errorName(error) }));
}

export function productProperties(action?: string): Record<string, string> {
  const properties: Record<string, string> = { outcome: 'ok' };
  if (action && ACTION.test(action)) properties.action = action;
  return properties;
}

/** Null when the key is not a project ingest key or the event name is not on the list. */
export function captureBody(
  key: string,
  event: string,
  properties: Record<string, string>,
): CaptureBody | null {
  if (!key.startsWith('phc_') || !EVENT.test(event)) return null;
  return {
    api_key: key,
    event,
    distinct_id: 'versimo-api',
    properties: { ...properties, $lib: LIB, $process_person_profile: false },
  };
}

export function exceptionBody(key: string, error: unknown): CaptureBody | null {
  const body = captureBody(key, '$exception', {});
  if (!body) return null;
  body.properties = {
    $lib: LIB,
    $process_person_profile: false,
    $exception_list: [{ type: errorName(error), value: 'redacted', mechanism: { handled: false, synthetic: false } }],
  };
  return body;
}

export function posthogKey(value: string | undefined): string {
  const key = value?.trim() ?? '';
  return key.startsWith('phc_') ? key : '';
}
