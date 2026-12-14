import { describe, expect, it } from 'vitest';
import { lookupMonitorApi } from './monitor-api-docs.js';
import { checkMonitorScript } from './monitor-check.js';

const globals = new Set([
  'spawn',
  'exec',
  'http',
  'read',
  'sleep',
  'poll',
  'follow',
  'stream',
  'notify',
  'done',
  'fail',
  'console',
  'JSON',
  'Promise',
  'Error',
  'Math',
  'Date',
  'Object',
  'Array',
  'String',
  'Number',
  'Set',
]);

const check = (code: string) => checkMonitorScript(code, globals);

describe('checkMonitorScript', () => {
  it('accepts an ordinary monitor, including shadowing, destructuring, and classes', () => {
    expect(
      check(`
        class Tracker { #seen = new Set(); add(x) { this.#seen.add(x); } }
        const pick = ({ a, b: [c = 1, ...rest] = [] }, ...more) => a + c + rest.length + more.length;
        async function step(name) { const read = (x) => x; return read(name); }
        export default async function () {
          const tracker = new Tracker();
          label: for (const x of [1, 2]) { if (x) break label; }
          try { await step('one'); } catch ({ message }) { notify(message); }
          const { stdout } = await exec('ls');
          await exec('ls').then((r) => r.stdout);
          void exec('true');
          return pick({ a: 1 }) + JSON.stringify({ stdout, tracker });
        }
        export function onError(error) { return fail(error.message); }
      `),
    ).toEqual({ errors: [], warnings: [] });
  });

  it('rejects names that do not exist, once each, with Node APIs called out', () => {
    const { errors } = check(
      `export default async () => { nofity('x'); nofity('y'); setTimeout(() => {}, 1); require('fs'); };`,
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/^line 1: nofity is not defined/);
    expect(errors.join('\n')).toMatch(/setTimeout is not defined.*Node APIs/);
  });

  it('rejects a promise from the API used as its result, with the signature', () => {
    const { errors } = check(`export default async () => { const out = exec('ls').stdout; };`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/exec\(\) returns a promise; await it first, as in \(await exec\(…\)\)\.stdout/);
    expect(errors[0]).toContain('declare function exec(');
  });

  it('rejects the script’s own async functions as bare statements and warns about bare API calls', () => {
    const result = check(`
      export default async () => { work(); exec('make'); };
      async function work() {}
    `);
    expect(result.errors).toEqual(['line 2: work() is async but not awaited; await it or return it']);
    expect(result.warnings).toEqual([expect.stringMatching(/^line 2: exec\(\) is not awaited/)]);
  });

  it('rejects imports and reports syntax errors', () => {
    expect(check(`import fs from 'fs'; export default () => 1;`).errors).toEqual([
      'line 1: monitors cannot import modules; the API is available as globals',
    ]);
    expect(check(`export default async () => {`).errors[0]).toMatch(/^Syntax error: Unexpected token/);
  });

  it('warns when a spawned exit is used like its result', () => {
    expect(check(`export default async () => { const h = spawn('x'); return h.exit.code; };`).warnings).toEqual([
      "line 1: a spawned process's exit is a promise; use (await handle.exit).code",
    ]);
  });
});

describe('lookupMonitorApi', () => {
  it('answers with the index, a function, a topic, or a search', () => {
    expect(lookupMonitorApi(undefined)).toMatch(
      /^spawn: Start a process[\s\S]*Topics: module, outcomes, hooks, limits, examples$/,
    );
    expect(lookupMonitorApi('poll')).toContain('declare function poll<T>(');
    expect(lookupMonitorApi(['outcomes', 'notify'])).toMatch(/return value decides[\s\S]*declare function notify/);
    expect(lookupMonitorApi('rotation')).toContain('declare function follow(');
    expect(lookupMonitorApi('websocket')).toMatch(/^\/\/ No match for "websocket"/);
  });
});
