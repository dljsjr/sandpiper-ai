import type { ContextUsage, SessionEntry, TurnEndEventResult } from '@earendil-works/pi-coding-agent';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createModelScript, createSandbox, startProcess } from '../../devtools/testing/session-harness.js';
import { contextUsageEntry, modelMessage } from './context-management.js';
import { createContextManagementExtension } from './neutral-capability-extension.js';

const WINDOW = 1_000_000;
const timestamp = '2026-11-19T00:00:00.000Z';

function usageAt(percent: number | null): ContextUsage {
  return { tokens: percent === null ? null : (percent * WINDOW) / 100, contextWindow: WINDOW, percent };
}

function usageReport(percentUsed: number): SessionEntry {
  return {
    type: 'custom_message',
    id: `usage-${percentUsed}`,
    parentId: null,
    timestamp,
    customType: 'sandpiper:context-usage',
    content: '',
    display: false,
    details: { version: 1, percentUsed, tokensUsed: (percentUsed * WINDOW) / 100, contextWindow: WINDOW },
  };
}

function modelReport(model: { provider: string; id: string; name: string }): SessionEntry {
  return {
    type: 'custom_message',
    id: `model-${model.id}`,
    parentId: null,
    timestamp,
    customType: 'sandpiper:model',
    content: '',
    display: false,
    details: { version: 1, ...model },
  };
}

const compaction: SessionEntry = {
  type: 'compaction',
  id: 'compaction',
  parentId: null,
  timestamp,
  summary: 'Compacted',
  firstKeptEntryId: 'after-compaction',
  tokensBefore: WINDOW,
};

describe('context usage reports', () => {
  it('renders a bare element with tokens left and a save-your-work alert on crossing 80%', () => {
    expect(contextUsageEntry('completed', usageAt(51.4), [])).toEqual({
      type: 'custom_message',
      customType: 'sandpiper:context-usage',
      content: '<contextUsage percentUsed="51" tokensLeft="486k" contextWindow="1M"/>',
      display: false,
      details: { version: 1, percentUsed: 51, tokensUsed: 514_000, contextWindow: WINDOW },
    });
    expect(contextUsageEntry('completed', usageAt(80.2), [usageReport(71)])?.content).toBe(
      '<contextUsage percentUsed="80" tokensLeft="198k" contextWindow="1M"/>\n' +
        '<sandpiper_system_notification source_type="harness" source_id="system">\n' +
        '  <instructions>Context usage is above 80%. Make sure you&apos;ve persisted anything you don&apos;t want to forget before continuing your current work.</instructions>\n' +
        '</sandpiper_system_notification>',
    );
    expect(contextUsageEntry('completed', usageAt(95), [usageReport(81)])?.content).toBe(
      '<contextUsage percentUsed="95" tokensLeft="50k" contextWindow="1M"/>',
    );
  });

  it('reports each 10% step once, reading the last report from the session branch', () => {
    const branch = [usageReport(51)];

    expect(contextUsageEntry('completed', usageAt(58), branch)).toBeUndefined();
    expect(contextUsageEntry('completed', usageAt(61), branch)?.details).toMatchObject({ percentUsed: 61 });
  });

  it('does not report again when a reading dips and rises without a compaction', () => {
    const branch = [usageReport(81)];

    expect(contextUsageEntry('completed', usageAt(45), branch)).toBeUndefined();
    expect(contextUsageEntry('completed', usageAt(83), branch)).toBeUndefined();
  });

  it('starts over after a compaction in the branch', () => {
    expect(contextUsageEntry('completed', usageAt(15), [usageReport(81), compaction])?.details).toMatchObject({
      percentUsed: 15,
    });
  });

  it('skips turns that did not complete and readings Pi cannot estimate yet', () => {
    expect(contextUsageEntry('aborted', usageAt(55), [])).toBeUndefined();
    expect(contextUsageEntry('completed', usageAt(null), [])).toBeUndefined();
  });
});

describe('model reports', () => {
  const opus = { provider: 'claude-cli', id: 'claude-opus-5-5', name: 'Claude Opus 5.5 (via CC CLI)' };

  it('names the model at the start of the first run on it', () => {
    expect(modelMessage(opus, [])).toMatchObject({
      customType: 'sandpiper:model',
      display: false,
      details: { version: 1, ...opus },
    });
  });

  it('stays quiet while the model matches the last report in the branch, even as a new object', () => {
    expect(modelMessage({ ...opus }, [modelReport(opus)])).toBeUndefined();
  });

  it('reports a switch to another model, escaping its attributes', () => {
    const other = { provider: 'local', id: 'q&a', name: 'A "quoted" model' };

    expect(modelMessage(other, [modelReport(opus)])?.content).toBe(
      '<model provider="local" id="q&amp;a" name="A &quot;quoted&quot; model"/>',
    );
  });

  it('names the model again after a compaction, as the summary may drop the last report', () => {
    expect(modelMessage(opus, [modelReport(opus), compaction])?.details).toMatchObject({ id: opus.id });
  });

  it('stays quiet without a model', () => {
    expect(modelMessage(undefined, [])).toBeUndefined();
  });
});

it('records model and usage reports without losing earlier turn-end entries or continuing the run', async () => {
  const box = await createSandbox();
  onTestFinished(() => box.dispose());
  const model = createModelScript({ text: 'done' });
  const earlier = { type: 'custom', customType: 'test:earlier', data: {} } as const;
  const proc = await startProcess(box, model, {
    extensions: [
      (pi) => {
        pi.on('turn_end', (event): TurnEndEventResult => ({ entries: [...event.entries, earlier] }));
      },
      createContextManagementExtension(),
    ],
  });
  onTestFinished(() => proc.dispose());
  const activeModel = proc.session.model;
  if (!activeModel) throw new Error('The harness did not select a model');
  await proc.session.setModel({ ...activeModel, contextWindow: 4_000 });

  await proc.prompt('A prompt with enough tokens to cross the first reporting threshold. '.repeat(36));

  expect(model.requests).toHaveLength(1);
  expect(proc.entries().filter((entry) => entry.type === 'custom' || entry.type === 'custom_message')).toMatchObject([
    {
      customType: 'sandpiper:model',
      display: false,
      details: { version: 1, id: activeModel.id, provider: activeModel.provider, name: activeModel.name },
    },
    earlier,
    {
      customType: 'sandpiper:context-usage',
      display: false,
      details: { version: 1, percentUsed: expect.any(Number), contextWindow: 4_000 },
    },
  ]);
});
