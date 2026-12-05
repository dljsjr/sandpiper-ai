export const MAX_MONITOR_SUMMARY_LENGTH = 1024;
export const MAX_MONITOR_JSON_BYTES = 16 * 1024;
export const MAX_MONITOR_ERROR_LENGTH = 512;
// JSON may expand each UTF-8 byte to a six-character escape.
export const MAX_MONITOR_IO_ARG_BYTES = 2 * 1024 * 1024;
export const MONITOR_BRIDGE = '__monitorBridge';
export const MONITOR_CONFIG = '__monitorConfig';

// Trusted QuickJS program. The host sends the user's source as data, not as part of this
// program: Function compiles it in a separate scope, without access to the bridge token,
// handler selection, or completion record. Codemode freezes the VM's built-in prototypes.
export const MONITOR_RUNTIME = String.raw`
'use strict';
const { code, invocation, state, loadOnly, token } = load('${MONITOR_CONFIG}');
store('${MONITOR_CONFIG}', undefined);
let phase = 'load';
let handler;
let contractError;
let pending = 0;
const bridge = globalThis.${MONITOR_BRIDGE};
const contract = (message) => {
  contractError ??= message;
  throw new TypeError(message);
};
const describe = (error) => {
  try {
    if (typeof error === 'string') return error.slice(0, ${MAX_MONITOR_ERROR_LENGTH});
    const message = error && Object.getOwnPropertyDescriptor(error, 'message')?.value;
    if (typeof message === 'string') return message.slice(0, ${MAX_MONITOR_ERROR_LENGTH});
  } catch {}
  return 'Script threw a value with no error message';
};

function on(kind, callback) {
  if (phase !== 'load' || arguments.length !== 2 || kind !== invocation.kind ||
      typeof callback !== 'function' || handler !== undefined) {
    contract('Register exactly one matching on("' + invocation.kind + '", handler) during load');
  }
  handler = callback;
}
const quiet = () => ({ kind: 'quiet' });
const notify = (summary, data) => data === undefined ? { kind: 'notify', summary } : { kind: 'notify', summary, data };
const done = (summary, data) => data === undefined ? { kind: 'done', summary } : { kind: 'done', summary, data };

// Reject values JSON.stringify would silently change or omit. Copy data properties so
// serialization cannot call user getters or toJSON hooks. Limit the walk even for shared
// subtrees: the wire representation duplicates them.
function normalize(value, limit, label) {
  let remaining = limit;
  const plain = (item) => {
    const prototype = Object.getPrototypeOf(item);
    return prototype === null || prototype === Object.prototype;
  };
  const fail = () => { throw new TypeError(label + ' must be bounded JSON data'); };
  function visit(item, depth) {
    remaining -= typeof item === 'string' ? item.length + 1 : 1;
    if (remaining < 0 || depth > 32) fail();
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item !== 'object') return fail();
    const array = Array.isArray(item);
    if (array ? Object.getPrototypeOf(item) !== Array.prototype : !plain(item)) fail();
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) fail();
    const copy = array ? [] : Object.create(null);
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') ||
          (array && key !== String(copy.length))) fail();
      remaining -= key.length;
      copy[key] = visit(descriptor.value, depth + 1);
    }
    return copy;
  }
  const copy = visit(value, 0);
  if (JSON.stringify(copy).length > limit) fail();
  return copy;
}

function io(name) {
  return async (...args) => {
    if (phase !== 'handler') contract('Monitor I/O is only available during the handler');
    let safeArgs;
    try {
      // JSON positional arguments keep an explicitly omitted optional slot as null.
      safeArgs = normalize(args.map((value) => value === undefined ? null : value), ${MAX_MONITOR_IO_ARG_BYTES}, 'Monitor I/O arguments');
    } catch (error) {
      contract(describe(error));
    }
    pending++;
    try {
      return await bridge(token, name, safeArgs);
    } finally {
      pending--;
    }
  };
}

try {
  const register = new Function('on', 'quiet', 'notify', 'done', 'exec', 'http', 'read', '"use strict";\n' + code);
  const returned = register(on, quiet, notify, done, io('exec'), io('http'), io('read'));
  if (returned !== undefined) contract('Monitor code registers a handler; it must not return a value during load');
} catch (error) {
  return { kind: 'contract', message: contractError ?? describe(error) };
}
phase = 'loaded';
if (handler === undefined) contractError ??= 'Register a matching on("' + invocation.kind + '", handler)';
// Wait for registration's queued microtasks with I/O still disabled before entering the handler.
await bridge(token, 'begin', []);
if (contractError) return { kind: 'contract', message: contractError };
if (loadOnly) return { kind: 'loaded' };

phase = 'handler';
let result;
let thrown;
try {
  result = await handler({ ...invocation, state });
} catch (error) {
  thrown = describe(error);
  if (error instanceof InternalError) contractError ??= 'Monitor VM error: ' + thrown;
}
phase = 'finished';
if (pending > 0) contractError ??= 'Await monitor I/O before returning from the handler';
if (contractError) return { kind: 'contract', message: contractError };
try {
  const nextState = normalize(state, ${MAX_MONITOR_JSON_BYTES}, 'Monitor state');
  if (contractError) return { kind: 'contract', message: contractError };
  if (thrown !== undefined) return { kind: 'threw', message: thrown };
  const nextResult = normalize(result, ${MAX_MONITOR_JSON_BYTES}, 'Monitor result');
  if (contractError) return { kind: 'contract', message: contractError };
  return { kind: 'ran', state: nextState, result: nextResult };
} catch (error) {
  return { kind: 'contract', message: contractError ?? describe(error) };
}
`;
