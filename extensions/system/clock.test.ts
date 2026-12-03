import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { clockMessage, formatClockTime, formatElapsed, registerClockHooks } from './clock.js';

function userEntry(timestamp: string): SessionEntry {
  return {
    type: 'message',
    id: `message-${timestamp}`,
    parentId: null,
    timestamp,
    message: { role: 'user', content: 'An earlier prompt', timestamp: Date.parse(timestamp) },
  };
}

function clockRunEntry(timestamp: string, data: unknown): SessionEntry {
  return { type: 'custom', id: `run-${timestamp}`, parentId: null, timestamp, customType: 'sandpiper:clock-run', data };
}

describe('formatClockTime', () => {
  const instant = new Date('2026-11-18T21:04:05Z');

  it.each([
    ['America/Chicago', 'Wednesday, 2026-11-18 15:04:05 -06:00 (America/Chicago)'],
    ['UTC', 'Wednesday, 2026-11-18 21:04:05 +00:00 (UTC)'],
    ['Asia/Kolkata', 'Thursday, 2026-11-19 02:34:05 +05:30 (Asia/Kolkata)'],
  ])('formats the local time in %s with its offset and zone name', (timeZone, expected) => {
    expect(formatClockTime(instant, timeZone)).toBe(expected);
  });
});

describe('formatElapsed', () => {
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it.each([
    [0, '0 s'],
    [59 * SECOND + 999, '59 s'],
    [MINUTE, '1 min'],
    [12 * MINUTE + 5 * SECOND, '12 min 5 s'],
    [2 * HOUR + 3 * MINUTE + 4 * SECOND, '2 h 3 min'],
    [3 * DAY, '3 d'],
    [3 * DAY + 4 * HOUR + 5 * MINUTE, '3 d 4 h'],
    [-5 * SECOND, '0 s'],
  ])('formats %d ms as %s, keeping the two largest units', (milliseconds, expected) => {
    expect(formatElapsed(milliseconds)).toBe(expected);
  });
});

describe('clock message', () => {
  const now = new Date('2026-11-18T21:04:05Z');
  const currentTime = 'Wednesday, 2026-11-18 21:04:05 +00:00 (UTC)';

  it('measures the time since the last message in the branch, ignoring later non-message entries', () => {
    const branch: SessionEntry[] = [
      userEntry('2026-11-18T18:00:00.000Z'),
      userEntry('2026-11-18T19:01:00.000Z'),
      {
        type: 'custom_message',
        id: 'status',
        parentId: null,
        timestamp: '2026-11-18T21:00:00.000Z',
        customType: 'test:status',
        content: 'A later custom message',
        display: false,
      },
      { type: 'custom', id: 'data', parentId: null, timestamp: '2026-11-18T21:04:00.000Z', customType: 'test:data' },
    ];

    expect(clockMessage(now, 'UTC', branch).content).toBe(
      `<clock currentTime="${currentTime}" timeSinceLastMessage="2 h 3 min"/>`,
    );
  });

  it('reports the most recent recorded run duration, separate from the time since the last message', () => {
    const branch = [
      clockRunEntry('2026-11-16T09:00:00.000Z', { version: 1, durationMs: 60_000 }),
      userEntry('2026-11-16T09:12:00.000Z'),
      clockRunEntry('2026-11-16T09:12:30.000Z', { version: 1, durationMs: 750_000 }),
    ];

    expect(clockMessage(now, 'UTC', branch).content).toBe(
      `<clock currentTime="${currentTime}" timeSinceLastMessage="2 d 11 h" previousTurnDuration="12 min 30 s"/>`,
    );
  });

  it.each([
    ['an unknown version', { version: 2, durationMs: 750_000 }],
    ['a missing duration', { version: 1 }],
  ])('leaves out the previous run duration when the recorded entry has %s', (_case, data) => {
    const branch = [clockRunEntry('2026-11-18T21:00:00.000Z', data)];

    expect(clockMessage(now, 'UTC', branch).content).toBe(`<clock currentTime="${currentTime}"/>`);
  });
});

it('records duration from the injected clock after the real Pi run settles', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  let now = Date.parse('2026-11-18T21:04:05Z');
  const model = createModelScript(() => {
    now += 750_000;
    return fauxAssistantMessage('done');
  });
  const proc = await startProcess(box, model, { extensions: [(pi) => registerClockHooks(pi, () => now, 'UTC')] });
  onTestFinished(() => proc.dispose());

  await proc.prompt('Start the run');

  expect(proc.entries().find((entry) => entry.type === 'custom_message')).toMatchObject({
    customType: 'sandpiper:clock',
    content: '<clock currentTime="Wednesday, 2026-11-18 21:04:05 +00:00 (UTC)"/>',
    display: false,
  });
  expect(proc.entries().filter((entry) => entry.type === 'custom')).toMatchObject([
    { customType: 'sandpiper:clock-run', data: { version: 1, durationMs: 750_000 } },
  ]);
});
