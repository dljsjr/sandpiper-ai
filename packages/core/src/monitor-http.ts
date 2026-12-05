import type { HostEnvironment } from './host.js';
import type { MonitorHeaders } from './monitor-script.js';

const MAX_HEADERS = 32;
const MAX_HEADER_BYTES = 32 * 1024;
const MAX_FIELD_LENGTH = 8 * 1024;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z_0-9]{0,127}$/;
const TRANSPORT_HEADERS = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function parseMonitorUrl(value: unknown): URL {
  const invalid = () => new TypeError('Use an absolute HTTP or HTTPS URL without credentials or a fragment');
  if (typeof value !== 'string' || value.length > 8192 || value.trim() !== value || /[\r\n\t\\]/.test(value)) {
    throw invalid();
  }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || value.includes('#')) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  return url;
}

function isHeaderValue(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) return false;
  for (let i = 0; i < value.length; i++) {
    const byte = value.charCodeAt(i);
    if ((byte < 32 && byte !== 9) || byte === 127 || byte > 255) return false;
  }
  return true;
}

function parseHeaderValue(value: unknown): MonitorHeaders[string] {
  if (isHeaderValue(value)) return value;
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const fields = Object.keys(value);
    if (fields.includes('env') && fields.every((key) => key === 'env' || key === 'prefix') && 'env' in value) {
      const { env } = value;
      const prefix = 'prefix' in value ? value.prefix : undefined;
      if (typeof env === 'string' && ENV_NAME.test(env) && (prefix === undefined || isHeaderValue(prefix))) {
        return prefix === undefined ? { env } : { env, prefix };
      }
    }
  }
  throw new TypeError('Use a valid HTTP header value or an environment reference { env, prefix? }');
}

export function parseMonitorHeaders(value: unknown): MonitorHeaders {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('HTTP headers must be an object');
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) throw new TypeError('Too many HTTP headers');
  const parsed = new Map<string, MonitorHeaders[string]>();
  let size = 0;
  for (const [name, raw] of entries) {
    const key = name.toLowerCase();
    if (!HEADER_NAME.test(name) || TRANSPORT_HEADERS.has(key) || key.startsWith('proxy-') || parsed.has(key)) {
      throw new TypeError('Invalid, reserved, or duplicate HTTP header name');
    }
    const field = parseHeaderValue(raw);
    size += key.length + (typeof field === 'string' ? field.length : field.env.length + (field.prefix?.length ?? 0));
    if (size > MAX_HEADER_BYTES) throw new TypeError('HTTP headers exceed the size limit');
    parsed.set(key, field);
  }
  return Object.fromEntries(parsed);
}

export function resolveMonitorHeaders(headers: MonitorHeaders, env: Readonly<HostEnvironment>): Headers {
  const resolved = new Headers();
  let size = 0;
  for (const [name, field] of Object.entries(headers)) {
    let value: string;
    if (typeof field === 'string') {
      value = field;
    } else {
      const secret = Object.hasOwn(env, field.env) ? env[field.env] : undefined;
      if (!secret || !isHeaderValue(secret) || !secret.trim()) {
        throw new Error('HTTP header environment variable is missing or invalid');
      }
      value = `${field.prefix ?? ''}${secret}`;
    }
    size += name.length + value.length;
    if (size > MAX_HEADER_BYTES || value.length > MAX_FIELD_LENGTH)
      throw new Error('HTTP headers exceed the size limit');
    resolved.set(name, value);
  }
  return resolved;
}
