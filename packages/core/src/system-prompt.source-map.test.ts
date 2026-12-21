import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type EditableSpan, verifyEditableSpans } from 'pi-system-prompt-ext/prompt-template';
import {
  buildSandpiperSystemPrompt,
  environmentBlock,
  type SandpiperBaseSystemPromptOptions,
  type SandpiperSystemPromptOptions,
} from 'pi-system-prompt-ext/system-prompt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSystemPromptTemplates } from './system-prompt.js';

function uncovered(text: string, spans: readonly EditableSpan[]): string[] {
  const segments: string[] = [];
  let offset = 0;
  for (const span of spans) {
    expect(span.start).toBeGreaterThanOrEqual(offset);
    if (span.start > offset) segments.push(text.slice(offset, span.start));
    offset = span.end;
  }
  if (offset < text.length) segments.push(text.slice(offset));
  return segments;
}

const RENDER_DEFAULTS = {
  templates: loadSystemPromptTemplates(),
  platform: 'darwin',
  sessionStartDate: '2026-09-08',
} as const;

describe('system prompt source map', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sandpiper-prompt-source-map-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('maps all text to a template or user file except the computed values', async () => {
    const userProfilePath = join(root, 'USER.md');
    const agentsPath = join(root, 'AGENTS.md');
    const userProfile = '# Doug\r\nPrefers <clear> plans\n';
    const agents = 'Use <jj> & keep it tidy.\n';
    writeFileSync(userProfilePath, userProfile);
    writeFileSync(agentsPath, agents);
    const options: SandpiperSystemPromptOptions = {
      ...RENDER_DEFAULTS,
      piCodingAgentPackage: '/opt/pi',
      piCodingAgentVersion: '1.2.3',
      sandpiperCodingAgentPackage: '/opt/sp',
      userProfile,
      userProfilePath,
      versionControl: { system: 'git', detection: 'session_start' },
    };
    const promptOptions: SandpiperBaseSystemPromptOptions = {
      selectedTools: ['skill'],
      appendSystemPrompt: 'Appended',
      contextFiles: [{ path: agentsPath, content: agents }],
      skills: [{ name: 'jj', description: 'Jujutsu', filePath: '/skills/jj/SKILL.md' }],
    };

    const { text, spans } = buildSandpiperSystemPrompt(options, promptOptions);

    expect(verifyEditableSpans(text, spans)).toEqual(spans);
    expect(uncovered(text, spans)).toEqual([
      '\n',
      '\n',
      '\n',
      '\n\n',
      '1.2.3',
      '/opt/pi',
      '/opt/sp',
      '\n\n',
      '<available_skills>\n  <skill name="jj" location="/skills/jj/SKILL.md">Jujutsu</skill>\n</available_skills>',
      '\n\n',
      `<context_file path="${agentsPath}">\n`,
      '</context_file>',
      '\n\n',
      'Appended',
      '\n',
      environmentBlock({
        sessionStartDate: '2026-09-08',
        platform: 'darwin',
        versionControl: { system: 'git', detection: 'session_start' },
      }),
    ]);
    const templateDir = dirname(loadSystemPromptTemplates().system_prompt.path);
    expect(new Set(spans.map((span) => span.path))).toEqual(
      new Set([
        ...[
          'system_prompt',
          'identity',
          'interaction_style',
          'role',
          'user_profile',
          'harness_docs',
          'skills',
          'skill_load_instruction_skill_tool',
          'injected_context',
          'user_appended_prompt',
          'system_notification_protocol',
        ].map((name) => join(templateDir, `${name}.md`)),
        userProfilePath,
        agentsPath,
      ]),
    );
  });

  it('maps credential section prose to the templates without mapping the bot name', async () => {
    const templates = loadSystemPromptTemplates();
    const botName = 'fixture-app[bot]';
    const { text, spans } = buildSandpiperSystemPrompt(
      { ...RENDER_DEFAULTS, templates, credentials: { githubBotName: botName, onePasswordEnvironmentLoaded: true } },
      {},
    );
    const mapped = verifyEditableSpans(text, spans);
    expect(mapped.filter(({ path }) => path === templates.github_identity.path)).toHaveLength(2);
    expect(mapped.filter(({ path }) => path === templates.onepassword_environment.path)).toHaveLength(1);
    expect(uncovered(text, mapped)).toContain(botName);
  });

  it('maps an identity override to the file it was read from', async () => {
    const identityPath = join(root, 'identity.md');
    const identity = '<identity>from file</identity>\n';
    writeFileSync(identityPath, identity);

    const fromFile = buildSandpiperSystemPrompt({ ...RENDER_DEFAULTS, identityOverride: identity, identityPath }, {});
    const raw = buildSandpiperSystemPrompt({ ...RENDER_DEFAULTS, identityOverride: identity }, {});

    expect(verifyEditableSpans(fromFile.text, fromFile.spans)).toContainEqual({
      start: '<system_prompt>'.length,
      end: '<system_prompt>'.length + identity.length,
      path: identityPath,
      sourceStart: 0,
      sourceEnd: identity.length,
    });
    expect(raw.text).toBe(fromFile.text);
    expect(raw.spans.some((span) => span.path === identityPath)).toBe(false);
  });

  it('maps appended prompt parts read from files when they reproduce the appended text', async () => {
    const appendPath = join(root, 'APPEND_SYSTEM.md');
    writeFileSync(appendPath, 'From file\n');
    const appendSystemPromptParts = [{ content: 'From file\n', path: appendPath }, { content: '<raw>text</raw>' }];

    const mapped = buildSandpiperSystemPrompt(
      { ...RENDER_DEFAULTS, appendSystemPromptParts },
      { appendSystemPrompt: 'From file\n\n\n<raw>text</raw>' },
    );
    const mismatched = buildSandpiperSystemPrompt(
      { ...RENDER_DEFAULTS, appendSystemPromptParts },
      { appendSystemPrompt: 'Something else' },
    );

    const start = mapped.text.indexOf('<content>From file') + '<content>'.length;
    expect(mapped.text).toContain('<content>From file\n\n\n<raw>text</raw></content>');
    expect(verifyEditableSpans(mapped.text, mapped.spans)).toContainEqual({
      start,
      end: start + 'From file\n'.length,
      path: appendPath,
      sourceStart: 0,
      sourceEnd: 'From file\n'.length,
    });
    expect(mismatched.text).toContain('<content>Something else</content>');
    expect(mismatched.spans.some((span) => span.path === appendPath)).toBe(false);
  });

  it('renders templates read from the given directory', async () => {
    const templateDir = join(root, 'templates');
    cpSync(dirname(loadSystemPromptTemplates().system_prompt.path), templateDir, { recursive: true });
    const identityPath = join(templateDir, 'identity.md');
    writeFileSync(
      identityPath,
      readFileSync(identityPath, 'utf-8').replace('an expert software engineer', 'an edited engineer'),
    );

    const { text, spans } = buildSandpiperSystemPrompt(
      { ...RENDER_DEFAULTS, templates: loadSystemPromptTemplates(templateDir) },
      {},
    );

    expect(text).toContain('You are an edited engineer working as a coding agent');
    expect(verifyEditableSpans(text, spans).filter((span) => span.path === identityPath)).toHaveLength(1);
  });

  it('fails loudly on a placeholder no section provides', () => {
    const templateDir = join(root, 'templates');
    cpSync(dirname(loadSystemPromptTemplates().system_prompt.path), templateDir, { recursive: true });
    writeFileSync(join(templateDir, 'harness_docs.md'), 'Pi version: {{piVersoin}}\n');

    expect(() =>
      buildSandpiperSystemPrompt(
        { ...RENDER_DEFAULTS, piCodingAgentPackage: '/opt/pi', templates: loadSystemPromptTemplates(templateDir) },
        {},
      ),
    ).toThrow(
      expect.objectContaining({ templatePath: join(templateDir, 'harness_docs.md'), placeholder: 'piVersoin' }),
    );
  });
});
