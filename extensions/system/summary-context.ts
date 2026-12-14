import {
  parseSkillBlock,
  type SessionEntry,
  type SessionMessageEntry,
  type SlashCommandInfo,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { SKILL_TOOL_NAME } from '../../packages/core/src/skill-tool-reachability.js';
import { escapeXml } from '../../packages/core/src/system-notification.js';
import { loadedSkillTarget } from './skill-loading-tool.js';

type Message = SessionMessageEntry['message'];
type ToolResult = Extract<Message, { role: 'toolResult' }>;

export interface LoadedSkill {
  readonly name: string;
  readonly path: string;
}

const loadedSkillSchema = Type.Object({ name: Type.String(), path: Type.String() });
const savedSkillsSchema = Type.Object({ skillsLoaded: Type.Array(loadedSkillSchema) });

/** One entry per skill file; a later load of the same file replaces an earlier one. */
export function mergeSkills(...lists: readonly (readonly LoadedSkill[])[]): LoadedSkill[] {
  const byPath = new Map<string, LoadedSkill>();
  for (const { name, path } of lists.flat()) byPath.set(path, { name, path });
  return [...byPath.values()];
}

/**
 * Skills that scripts, such as codemode's, loaded through calls recorded on this result. Only the
 * script's output reached the model, and the record does not say whether it included the skill, so
 * every successful load counts: listing a skill that was not read costs a reload, while missing one
 * leaves the agent working without its instructions.
 */
function nestedSkillLoads(message: ToolResult, commands: readonly SlashCommandInfo[]): LoadedSkill[] {
  return (message.nestedCalls?.calls ?? []).flatMap((call) =>
    call.name === SKILL_TOOL_NAME && call.status === 'ok' && call.arguments
      ? (loadedSkillTarget(call.arguments, commands) ?? [])
      : [],
  );
}

function skillLoad(message: Message, commands: readonly SlashCommandInfo[]): LoadedSkill[] {
  if (message.role === 'toolResult') {
    const nested = nestedSkillLoads(message, commands);
    if (message.toolName !== SKILL_TOOL_NAME || message.isError) return nested;
    return Value.Check(loadedSkillSchema, message.details) ? [...nested, message.details] : nested;
  }
  if (message.role !== 'user') return [];
  // A /skill:name command reaches the model as a user message that starts with Pi's skill block.
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content[0]?.type === 'text'
        ? message.content[0].text
        : '';
  const block = parseSkillBlock(text);
  return block ? [{ name: block.name, path: block.location }] : [];
}

/** Skills whose instructions these messages brought into context. */
export function skillLoads(messages: readonly Message[], commands: readonly SlashCommandInfo[]): LoadedSkill[] {
  return mergeSkills(messages.flatMap((message) => skillLoad(message, commands)));
}

/** Whether a summary entry's details came from these hooks. */
export function isSandpiperSummary(details: unknown): boolean {
  return Value.Check(savedSkillsSchema, details);
}

/** Skills that earlier compactions and branch summaries recorded as no longer in context. */
export function savedSkills(entries: readonly SessionEntry[]): LoadedSkill[] {
  return mergeSkills(
    entries.flatMap((entry) =>
      (entry.type === 'compaction' || entry.type === 'branch_summary') && Value.Check(savedSkillsSchema, entry.details)
        ? entry.details.skillsLoaded
        : [],
    ),
  );
}

/** Skills in `skills` that `stillLoaded` does not load again. */
export function withoutSkills(skills: readonly LoadedSkill[], stillLoaded: readonly LoadedSkill[]): LoadedSkill[] {
  const paths = new Set(stillLoaded.map(({ path }) => path));
  return skills.filter(({ path }) => !paths.has(path));
}

const RUTTER_SKILL_COMMAND = 'skill:rutter';

function skillsLoadedBlock(skills: readonly LoadedSkill[], catalog: ReadonlySet<string>): string[] {
  if (skills.length === 0) return [];
  const items = skills.map(({ name, path }) =>
    catalog.has(path)
      ? `<skill>${escapeXml(name)}</skill>`
      : `<skill path="${escapeXml(path)}">${escapeXml(name)}</skill>`,
  );
  return [
    [
      '<skills-loaded>',
      'These skills were loaded before this summary. Their instructions are no longer in context. Load a skill again before you do work that it covers.',
      ...items,
      '</skills-loaded>',
    ].join('\n'),
  ];
}

/** Text appended to a Pi summary: the skill instructions it dropped, and how to recall what it left out. */
export function summaryContext(skills: readonly LoadedSkill[], commands: readonly SlashCommandInfo[]): string {
  const skillCommands = commands.filter(({ source }) => source === 'skill');
  const blocks = skillsLoadedBlock(skills, new Set(skillCommands.map(({ sourceInfo }) => sourceInfo.path)));
  if (skillCommands.some(({ name }) => name === RUTTER_SKILL_COMMAND)) {
    blocks.push(
      [
        '<earlier-conversation>',
        'The full conversation before this summary is still in the session file. To recall its details, use the rutter skill and add --include-active to rutter commands.',
        '</earlier-conversation>',
      ].join('\n'),
    );
  }
  return blocks.map((block) => `\n\n${block}`).join('');
}
