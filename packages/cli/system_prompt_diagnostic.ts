import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  InMemoryCredentialStore,
  type Model,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createToolSearchExtension,
  type ExtensionAPI,
  type ExtensionFactory,
  hasTrustRequiringProjectResources,
  type InlineExtension,
  ModelRuntime,
  ProjectTrustStore,
  parseArgs,
  type ResourceLoader,
  resolveCliModel,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { OnePasswordStartup } from '../../extensions/onepassword/startup.js';
import { createReporter } from '../../extensions/system/reporter.js';
import type { TattlerTransport } from '../../extensions/tattler/tattler-ipc.js';
import type { Host } from '../core/src/host.js';
import { type EditableSpan, type RenderedText, verifyEditableSpans } from '../core/src/prompt-template.js';
import type { SandpiperAppendSystemPromptPart, SystemPromptBlock } from '../core/src/system-prompt.js';
import type { SandpiperExtensionDeps } from './sandpiper_resources.js';

const DIAGNOSTIC_COMMAND = '__sandpiper-system-prompt';
const CAPTURE_PROVIDER = 'sandpiper-prompt-capture';
const CAPTURE_MODEL = 'capture';

export interface SystemPromptDiagnosticOptions {
  readonly host: Host;
  readonly onePassword: OnePasswordStartup;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly agentDir: string;
  readonly tattlerRuntimeDir: string | undefined;
  readonly tattlerTransport: TattlerTransport;
}

export interface SystemPromptDiagnosticSources {
  readonly identity?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompts: readonly string[];
  readonly contextFiles: readonly string[];
}

export interface SystemPromptDiagnosticResult {
  readonly prompt: string;
  readonly warnings: readonly string[];
  readonly sources: SystemPromptDiagnosticSources;
  /** Runs of `prompt` copied verbatim from a template or user file, with their offsets in that file. */
  readonly editableSpans: readonly EditableSpan[];
  readonly format: 'text' | 'json' | 'blocks';
  readonly blocks: readonly SystemPromptBlock[];
}

// Match Pi's resolveProjectTrusted() without a prompt or project_trust handlers.
function resolveProjectTrust(cwd: string, agentDir: string, override: boolean | undefined): boolean {
  if (override !== undefined) return override;
  const savedDecision = new ProjectTrustStore(agentDir).get(cwd);
  if (!hasTrustRequiringProjectResources(cwd)) return savedDecision ?? true;
  if (savedDecision !== null) return savedDecision;
  return SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust() === 'always';
}

// Pi renders the preamble first, so its span offsets are offsets into the captured prompt.
function editableSpans(prompt: string, preamble: RenderedText | undefined): EditableSpan[] {
  if (preamble === undefined || !prompt.startsWith(preamble.text)) return [];
  return verifyEditableSpans(prompt, preamble.spans);
}

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return undefined;
  }
}

// Pi reads an appended prompt source that names a file and keeps any other source as text, in
// order. Pair each file's content with its path. Pi drops a leading byte order mark while reading.
function appendSystemPromptParts(resourceLoader: ResourceLoader | undefined): SandpiperAppendSystemPromptPart[] {
  if (resourceLoader === undefined) return [];
  const paths = resourceLoader.getAppendSystemPromptSources().map(({ path }) => path);
  return resourceLoader.getAppendSystemPrompt().map((content) => {
    const path = paths[0];
    if (path === undefined || readTextFile(path)?.replace(/^\uFEFF/, '') !== content) return { content };
    paths.shift();
    return { content, path };
  });
}

function emptyReply(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

interface PromptCapture {
  readonly factory: ExtensionFactory;
  /**
   * Answer for `model` from now on. The prompt names the model it is sent to, so the capture takes
   * that model's provider and id instead of naming itself.
   */
  standIn(model: Pick<Model<Api>, 'provider' | 'id' | 'name'>): void;
}

// An in-process provider that records the system prompt of the first request and answers with an
// empty reply, so the diagnostic shows exactly what Pi sends without credentials or network.
function createPromptCapture(onPrompt: (prompt: string) => void): PromptCapture {
  let captured = false;
  let api: Pick<ExtensionAPI, 'registerProvider'> | undefined;
  const register = (provider: string, id: string, name: string) =>
    api?.registerProvider(provider, {
      name,
      baseUrl: 'http://sandpiper-prompt-capture.invalid',
      apiKey: 'unused',
      api: 'openai-completions',
      models: [
        {
          id,
          name,
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
      streamSimple: (model: Model<Api>, context: TranscriptContext) => {
        if (!captured) {
          captured = true;
          onPrompt(getCurrentSystemPrompt(context.messages));
        }
        const reply = emptyReply(model);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: 'start', partial: reply });
          stream.push({ type: 'done', reason: 'stop', message: reply });
          stream.end();
        });
        return stream;
      },
    });
  return {
    factory: (pi) => {
      api = pi;
      register(CAPTURE_PROVIDER, CAPTURE_MODEL, 'Sandpiper prompt capture');
    },
    // Registered after startup, so the session never sees the stand-in's placeholder key as a credential.
    standIn: ({ provider, id, name }) => register(provider, id, name),
  };
}

/** The model a session would start on: the one `--provider`/`--model` select, else the default in settings. */
function targetModel(
  parsed: ReturnType<typeof parseArgs>,
  settingsManager: SettingsManager,
  modelRuntime: ModelRuntime,
): { readonly model?: Model<Api>; readonly warning?: string } {
  if (parsed.model) {
    const { model, error, warning } = resolveCliModel({
      cliProvider: parsed.provider,
      cliModel: parsed.model,
      modelRuntime,
    });
    if (error) throw new Error(error);
    return { model, warning };
  }
  const provider = settingsManager.getDefaultProvider();
  const id = settingsManager.getDefaultModel();
  return { model: provider && id ? modelRuntime.getModel(provider, id) : undefined };
}

export async function renderSystemPrompt(
  options: SystemPromptDiagnosticOptions,
  createExtensions: (deps: SandpiperExtensionDeps) => InlineExtension[],
): Promise<SystemPromptDiagnosticResult> {
  const parsed = parseArgs([...options.args]);
  const errors = parsed.diagnostics.filter((diagnostic) => diagnostic.type === 'error');
  if (errors.length > 0) {
    throw new Error(errors.map((diagnostic) => diagnostic.message).join('\n'));
  }
  if (parsed.messages.length > 0 || parsed.fileArgs.length > 0) {
    throw new Error('sandpiper-system-prompt does not accept prompt messages or @file arguments');
  }

  const warnings = parsed.diagnostics
    .filter((diagnostic) => diagnostic.type === 'warning')
    .map((diagnostic) => diagnostic.message);
  const { host, agentDir, tattlerRuntimeDir, tattlerTransport, onePassword } = options;
  const settingsManager = SettingsManager.create(options.cwd, agentDir, {
    projectTrusted: resolveProjectTrust(options.cwd, agentDir, parsed.projectTrustOverride),
  });
  // Prompt rendering needs model metadata for normal session setup, never stored provider credentials.
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: join(agentDir, 'models.json'),
    signal: AbortSignal.timeout(15_000),
  });
  let renderedPrompt: string | undefined;
  let preamble: RenderedText | undefined;
  let blocks: readonly SystemPromptBlock[] = [];
  let identitySource: string | undefined;
  let sessionResources: ResourceLoader | undefined;
  const extensionErrors = new Set<string>();
  const capture = createPromptCapture((prompt) => {
    renderedPrompt = prompt;
  });
  const extensionFactories = [
    // Pi's CLI loads tool_search as a built-in extension in this shape, so the prompt lists deferred
    // tools as it does there. The other built-ins (MCP, codemode, llama.cpp) are not loaded.
    { name: 'tool-search', factory: createToolSearchExtension(), replaceable: true, builtin: true },
    ...createExtensions({
      host,
      onePassword,
      agentDir,
      tattlerRuntimeDir,
      tattlerTransport,
      // One render sends one prompt, so the warning about a prompt that changed mid-session cannot fire.
      promptChangeDiffDir: undefined,
      reporter: createReporter((message) => {
        extensionErrors.add(message);
      }),
      systemPromptDiagnostic: {
        commandName: DIAGNOSTIC_COMMAND,
        onPrompt: (_prompt, sources) => {
          identitySource = sources.identity;
        },
        onPreamble: (rendered, renderedBlocks) => {
          preamble = rendered;
          blocks = renderedBlocks;
        },
        appendSystemPromptParts: () => appendSystemPromptParts(sessionResources),
      },
    }),
    capture.factory,
  ];

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir: runtimeAgentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: runtimeAgentDir,
      settingsManager,
      modelRuntime,
      extensionFlagValues: parsed.unknownFlags,
      resourceLoaderOptions: {
        additionalExtensionPaths: parsed.extensions,
        additionalSkillPaths: parsed.skills,
        additionalPromptTemplatePaths: parsed.promptTemplates,
        additionalThemePaths: parsed.themes,
        noExtensions: parsed.noExtensions,
        noSkills: parsed.noSkills,
        noPromptTemplates: parsed.noPromptTemplates,
        noThemes: parsed.noThemes,
        noContextFiles: parsed.noContextFiles,
        systemPrompt: parsed.systemPrompt,
        appendSystemPrompt: parsed.appendSystemPrompt,
        extensionFactories,
      },
    });
    sessionResources = services.resourceLoader;
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      tools: parsed.tools,
      excludeTools: parsed.excludeTools,
      noTools: parsed.noTools ? 'all' : parsed.noBuiltinTools ? 'builtin' : undefined,
    });
    const extensionDiagnostics = services.resourceLoader.getExtensions().errors.map(({ path, error }) => ({
      type: 'error' as const,
      message: `Failed to load extension "${path}": ${error}`,
    }));

    return {
      ...created,
      services,
      diagnostics: [...services.diagnostics, ...extensionDiagnostics],
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: options.cwd,
    agentDir,
    sessionManager: SessionManager.inMemory(options.cwd),
  });

  let format: SystemPromptDiagnosticResult['format'];
  try {
    for (const diagnostic of runtime.diagnostics) {
      if (diagnostic.type === 'error') {
        throw new Error(diagnostic.message);
      }
      warnings.push(diagnostic.message);
    }

    await runtime.session.bindExtensions({
      mode: 'print',
      onError: (error) => {
        extensionErrors.add(`Extension error (${error.extensionPath}): ${error.error}`);
      },
    });
    const flags = runtime.session.extensionRunner.getFlagValues();
    format = flags.get('json') === true ? 'json' : flags.get('blocks') === true ? 'blocks' : 'text';
    await runtime.session.prompt(`/${DIAGNOSTIC_COMMAND}`);
    // Extensions may register the provider, so the model is resolved once they are loaded.
    const target = targetModel(parsed, settingsManager, runtime.session.modelRuntime);
    if (target.warning) warnings.push(target.warning);
    if (target.model) capture.standIn(target.model);
    const captureModel = runtime.session.modelRuntime.getModel(
      target.model?.provider ?? CAPTURE_PROVIDER,
      target.model?.id ?? CAPTURE_MODEL,
    );
    if (!captureModel) {
      throw new Error('Sandpiper prompt capture provider is not registered');
    }
    await runtime.session.setModel(captureModel);
    await runtime.session.prompt('Render the system prompt.');
  } finally {
    await runtime.dispose();
  }

  if (renderedPrompt === undefined) {
    throw new Error(
      [...extensionErrors].join('\n') || 'Sandpiper system prompt diagnostic command did not produce a prompt',
    );
  }

  const resourceLoader = runtime.services.resourceLoader;
  return {
    prompt: renderedPrompt,
    warnings: [...warnings, ...extensionErrors],
    sources: {
      identity: identitySource,
      systemPrompt: resourceLoader.getSystemPromptSource()?.path,
      appendSystemPrompts: resourceLoader.getAppendSystemPromptSources().map(({ path }) => path),
      contextFiles: resourceLoader.getAgentsFiles().agentsFiles.map(({ path }) => path),
    },
    editableSpans: editableSpans(renderedPrompt, preamble),
    format,
    blocks,
  };
}
