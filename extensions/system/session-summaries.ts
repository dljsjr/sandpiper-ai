import {
  buildSessionProjection,
  compact,
  type ExtensionAPI,
  type ExtensionContext,
  type FileOperations,
  generateBranchSummary,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { type Static, Type } from 'typebox';
import { Value } from 'typebox/value';
import {
  isSandpiperSummary,
  mergeSkills,
  savedSkills,
  skillLoads,
  summaryContext,
  withoutSkills,
} from './summary-context.js';

function messagesFrom(entries: readonly SessionEntry[]) {
  return entries.flatMap((entry) => (entry.type === 'message' ? [entry.message] : []));
}

const fileListsSchema = Type.Object({ readFiles: Type.Array(Type.String()), modifiedFiles: Type.Array(Type.String()) });
type FileLists = Static<typeof fileListsSchema>;

/**
 * Pi carries file lists forward only from compactions it wrote itself, and every summary
 * returned from this hook counts as written by an extension.
 */
function carryFileLists(fileOps: FileOperations, branchEntries: readonly SessionEntry[]): void {
  const previous = branchEntries.findLast((entry) => entry.type === 'compaction');
  if (previous?.type !== 'compaction' || !Value.Check(fileListsSchema, previous.details)) return;
  for (const path of previous.details.readFiles) fileOps.read.add(path);
  for (const path of previous.details.modifiedFiles) fileOps.edited.add(path);
}

/**
 * Pi carries file lists forward only from branch summaries it wrote itself. Presenting ours as
 * Pi's lets it merge their lists without this extension handling them.
 */
function asPiSummaries(entries: readonly SessionEntry[]): SessionEntry[] {
  return entries.map((entry) =>
    entry.type === 'branch_summary' && isSandpiperSummary(entry.details) ? { ...entry, fromHook: false } : entry,
  );
}

/** Messages the model will see after a tree navigation to `targetId`. */
function contextAt(ctx: ExtensionContext, targetId: string) {
  const target = ctx.sessionManager.getEntry(targetId);
  // Selecting a user message puts its text back in the editor and continues from its parent.
  const leafId = target?.type === 'message' && target.message.role === 'user' ? target.parentId : targetId;
  return buildSessionProjection(ctx.sessionManager.getEntries(), leafId).messages;
}

/** Routes summary requests through Pi's model registry, which knows extension providers and virtual models. */
function streamFor(ctx: ExtensionContext) {
  return (...args: Parameters<ExtensionContext['modelRegistry']['streamSimple']>) =>
    ctx.modelRegistry.streamSimple(...args);
}

export function registerSessionSummaryHooks(pi: ExtensionAPI): void {
  pi.on('session_before_compact', async ({ preparation, branchEntries, customInstructions, signal }, ctx) => {
    const { model } = ctx;
    if (!model) return;
    const kept = branchEntries.slice(branchEntries.findIndex(({ id }) => id === preparation.firstKeptEntryId));
    const skills = withoutSkills(
      mergeSkills(
        savedSkills(branchEntries),
        skillLoads([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages], pi.getCommands()),
      ),
      skillLoads(messagesFrom(kept), pi.getCommands()),
    );
    carryFileLists(preparation.fileOps, branchEntries);
    const result = await compact(
      preparation,
      model,
      undefined,
      undefined,
      customInstructions,
      signal,
      ctx.thinkingLevel,
      streamFor(ctx),
    );
    return {
      compaction: {
        ...result,
        summary: result.summary + summaryContext(skills, pi.getCommands()),
        // Pi's compact() always returns its file lists as details.
        details: { ...(result.details as FileLists), skillsLoaded: skills },
      },
    };
  });

  pi.on('session_before_tree', async ({ preparation, signal }, ctx) => {
    const { model } = ctx;
    const entries = preparation.entriesToSummarize;
    if (!preparation.userWantsSummary || entries.length === 0 || !model) return;
    const skills = withoutSkills(
      mergeSkills(savedSkills(entries), skillLoads(messagesFrom(entries), pi.getCommands())),
      skillLoads(contextAt(ctx, preparation.targetId), pi.getCommands()),
    );
    const result = await generateBranchSummary(asPiSummaries(entries), {
      model,
      signal,
      thinkingLevel: ctx.thinkingLevel,
      customInstructions: preparation.customInstructions,
      replaceInstructions: preparation.replaceInstructions,
      reserveTokens: pi.getSettings().branchSummary?.reserveTokens,
      streamFn: streamFor(ctx),
    });
    if (result.aborted) return { cancel: true };
    if (result.error !== undefined) throw new Error(result.error);
    const { summary = '', usage, readFiles = [], modifiedFiles = [] } = result;
    return {
      summary: {
        summary: summary + summaryContext(skills, pi.getCommands()),
        usage,
        details: { readFiles, modifiedFiles, skillsLoaded: skills },
      },
    };
  });
}
