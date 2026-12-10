export type ChangeField = 'reason' | 'ticket' | 'environment';

export interface ChangeFields {
  reason?: string;
  ticket?: string;
  environment?: string;
}

export interface ChangeSettings {
  required: ChangeField[];
}

export const NO_CHANGE_RULES: ChangeSettings = { required: [] };

export const CHANGE_FIELDS: readonly ChangeField[] = ['reason', 'ticket', 'environment'];

const CLIENT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export function missingChangeFields(settings: ChangeSettings, input: object): ChangeField[] {
  const values = input as Record<string, unknown>;
  return settings.required.filter((field) => {
    const value = values[field];
    return typeof value !== 'string' || value.trim() === '';
  });
}

export function changeRefusal(missing: ChangeField[]): string {
  return `This project needs ${missing.join(', ')} on every change. Add ${missing.length > 1 ? 'them' : 'it'} and try again.`;
}

export function changeFields(input: object): ChangeFields {
  const values = input as Record<string, unknown>;
  const out: ChangeFields = {};
  for (const field of CHANGE_FIELDS) {
    const value = values[field];
    if (typeof value === 'string' && value.trim() !== '') out[field] = value.trim();
  }
  return out;
}

export function isClientLabel(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_LABEL.test(value);
}

export function clientLabel(name: string | undefined, id: string): string {
  const clean = (name ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+|-+$/g, '').slice(0, 40);
  return `${clean || 'MCP'}-${id.replace(/[^A-Za-z0-9]+/g, '').slice(0, 7)}`;
}
