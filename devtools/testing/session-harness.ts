import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type AssistantMessage,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type JsonObject,
  type Message,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type CreateAgentSessionServicesOptions,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionError,
  type ExtensionUIContext,
  type InlineExtension,
  ModelRuntime,
  type PrintModeOptions,
  runPrintMode,
  SessionManager,
  type SessionStartEvent,
  SettingsManager,
  type Theme,
} from '@earendil-works/pi-coding-agent';
import { vi } from 'vitest';

export interface Sandbox {
  readonly root: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly home: string;
  readonly sessionDir: string;
  readonly runtimeDir: string;
  write(relativePath: string, content: string): string;
  dispose(): Promise<void>;
}

export async function createSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'sp-test-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  const sessionDir = join(root, 'sessions');
  const runtimeDir = join(root, 'runtime');
  await Promise.all([cwd, agentDir, home, sessionDir, runtimeDir].map((dir) => mkdir(dir)));
  // Pi discovers ~/.agents/skills from HOME even when the agent directory is explicit.
  const previousHome = process.env.HOME;
  vi.stubEnv('HOME', home);
  let disposal: Promise<void> | undefined;
  return {
    root,
    cwd,
    agentDir,
    home,
    sessionDir,
    runtimeDir,
    write(relativePath, content) {
      const path = resolve(root, relativePath);
      const location = relative(root, path);
      if (isAbsolute(relativePath) || location === '..' || location.startsWith(`..${sep}`)) {
        throw new Error(`Fixture path must stay in the sandbox: ${relativePath}`);
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return path;
    },
    dispose() {
      if (disposal === undefined) {
        if (process.env.HOME !== home) throw new Error('Dispose session sandboxes in reverse creation order');
        vi.stubEnv('HOME', previousHome);
        disposal = rm(root, { recursive: true, force: true });
      }
      return disposal;
    },
  };
}

export interface RecordedRequest {
  readonly index: number;
  readonly systemPrompt: string;
  readonly toolNames: readonly string[];
  readonly messages: readonly Message[];
  readonly context: TranscriptContext;
}

export type ScriptStep =
  | { readonly text: string }
  | { readonly toolCall: string; readonly arguments?: JsonObject }
  | { readonly error: string }
  | ((request: RecordedRequest) => AssistantMessage);

const respondToRequest = Symbol('respondToRequest');

export interface ModelScript {
  readonly requests: readonly RecordedRequest[];
  enqueue(...steps: ScriptStep[]): void;
  [respondToRequest](context: TranscriptContext): AssistantMessage;
}

export function createModelScript(...steps: ScriptStep[]): ModelScript {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    enqueue: (...responses) => {
      steps.push(...responses);
    },
    [respondToRequest](input) {
      const context = structuredClone(input);
      const { messages } = context;
      const request: RecordedRequest = {
        index: requests.length,
        context,
        messages,
        systemPrompt: getCurrentSystemPrompt(messages),
        toolNames: getCurrentTools(messages).map((tool) => tool.name),
      };
      requests.push(request);
      const step = steps.shift();
      if (step === undefined) throw new Error(`Unscripted model request #${request.index + 1}`);
      if (typeof step === 'function') return step(request);
      if ('error' in step) return fauxAssistantMessage([], { stopReason: 'error', errorMessage: step.error });
      if ('toolCall' in step) {
        return fauxAssistantMessage(fauxToolCall(step.toolCall, step.arguments ?? {}), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(step.text);
    },
  };
}

export type UiEvent =
  | { readonly kind: 'notify'; readonly message: string; readonly level: 'info' | 'warning' | 'error' }
  | { readonly kind: 'status'; readonly key: string; readonly text: string | undefined }
  | { readonly kind: 'widget'; readonly key: string; readonly lines: readonly string[] | 'component' | undefined }
  | { readonly kind: 'title'; readonly title: string }
  | { readonly kind: 'header'; readonly installed: boolean }
  | { readonly kind: 'editorText'; readonly text: string }
  | {
      readonly kind: 'dialog';
      readonly method: keyof UiAnswers;
      readonly title: string;
      readonly answer: string | boolean | undefined;
    };

export interface UiAnswers {
  select?(title: string, options: readonly string[]): string | undefined;
  confirm?(title: string, message: string): boolean;
  input?(title: string, placeholder?: string): string | undefined;
  editor?(title: string, prefill?: string): string | undefined;
}

function recordingUi(events: UiEvent[], answers: UiAnswers, fail: (error: Error) => never): ExtensionUIContext {
  let editorText = '';
  let toolsExpanded = false;
  function dialog<T extends string | boolean | undefined>(method: keyof UiAnswers, title: string, answer?: () => T): T {
    if (!answer) fail(new Error(`Unscripted ${method} dialog: ${title}`));
    const value = answer();
    events.push({ kind: 'dialog', method, title, answer: value });
    return value;
  }
  const setEditorText = (text: string) => {
    editorText = text;
    events.push({ kind: 'editorText', text });
  };
  return {
    select: async (title, choices) => dialog('select', title, answers.select?.bind(answers, title, choices)),
    confirm: async (title, message) => dialog('confirm', title, answers.confirm?.bind(answers, title, message)),
    input: async (title, placeholder) => dialog('input', title, answers.input?.bind(answers, title, placeholder)),
    editor: async (title, prefill) => dialog('editor', title, answers.editor?.bind(answers, title, prefill)),
    notify: (message, level = 'info') => {
      events.push({ kind: 'notify', message, level });
    },
    setStatus: (key, text) => {
      events.push({ kind: 'status', key, text });
    },
    setWidget: (key, content) => {
      events.push({ kind: 'widget', key, lines: typeof content === 'function' ? 'component' : content?.slice() });
    },
    setTitle: (title) => {
      events.push({ kind: 'title', title });
    },
    setEditorText,
    pasteToEditor: (text) => setEditorText(editorText + text),
    getEditorText: () => editorText,
    setToolsExpanded: (expanded) => {
      toolsExpanded = expanded;
    },
    getToolsExpanded: () => toolsExpanded,
    onTerminalInput: () => () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setHeader: (factory) => {
      events.push({ kind: 'header', installed: factory !== undefined });
    },
    setFooter: () => {},
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    custom: async () => fail(new Error('The recording UI does not render components')),
    theme: new Proxy({} as Theme, {
      get: () => fail(new Error('The recording UI does not render themes')),
    }),
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
  };
}

export type LifecycleEvent =
  | { readonly type: 'session_start'; readonly reason: SessionStartEvent['reason']; readonly sessionId: string }
  | { readonly type: 'session_shutdown'; readonly reason: string }
  | { readonly type: 'session_tree'; readonly newLeafId: string | null; readonly oldLeafId: string | null }
  | { readonly type: 'before_agent_start' | 'agent_settled' | 'turn_end' };

type Resources = NonNullable<CreateAgentSessionServicesOptions['resourceLoaderOptions']>;
interface SessionOptions {
  readonly extensions?: readonly InlineExtension[];
  readonly flags?: Readonly<Record<string, string | boolean>>;
  readonly session?: 'memory' | 'new-file' | { readonly open: string };
  readonly settings?: Parameters<typeof SettingsManager.inMemory>[0];
  readonly resources?: Omit<Resources, 'extensionFactories' | 'noExtensions'>;
  readonly tools?: readonly string[];
}

export interface ProcessOptions extends SessionOptions {
  readonly mode?: 'print' | 'json' | 'rpc' | 'tui';
  readonly ui?: UiAnswers;
  /** Opt in only when the test will assert on the recorded extension errors. */
  readonly allowExtensionErrors?: boolean;
}

export interface HarnessProcess {
  readonly runtime: AgentSessionRuntime;
  readonly session: AgentSession;
  readonly ui: readonly UiEvent[];
  readonly errors: readonly ExtensionError[];
  readonly lifecycle: readonly LifecycleEvent[];
  readonly events: readonly AgentSessionEvent[];
  readonly shutdownRequests: number;
  prompt(text: string): Promise<void>;
  compact(): Promise<void>;
  command(name: string, args?: string): Promise<void>;
  trigger(message: {
    readonly customType: string;
    readonly content: string;
    readonly display?: boolean;
  }): Promise<void>;
  newSession(): Promise<void>;
  switchSession(path: string): Promise<void>;
  fork(entryId: string, position?: 'before' | 'at'): Promise<void>;
  navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<void>;
  reload(): Promise<void>;
  sessionFile(): AgentSession['sessionFile'];
  entries(): ReturnType<SessionManager['getEntries']>;
  branch(): ReturnType<SessionManager['getBranch']>;
  toolResults(): Extract<AgentSessionEvent, { type: 'tool_execution_end' }>[];
  dispose(): Promise<void>;
}

function createFailureChannel() {
  let failure: Error | undefined;
  function record(error: Error) {
    failure ??= error;
  }
  return {
    record,
    fail(error: Error): never {
      record(error);
      throw error;
    },
    check() {
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
    },
  };
}

async function buildRuntime(
  box: Sandbox,
  model: ModelScript,
  options: SessionOptions,
  fail: (error: Error) => never,
  observer?: InlineExtension,
): Promise<AgentSessionRuntime> {
  const faux = fauxProvider({ provider: 'sandpiper-harness' });
  const respond: FauxResponseFactory = (context) => {
    faux.appendResponses([respond]);
    try {
      return model[respondToRequest](context);
    } catch (error) {
      // Pi turns a provider throw into an assistant error instead of rejecting the prompt.
      return fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  faux.setResponses([respond]);
  const extensionFactories: InlineExtension[] = [
    { name: 'harness-model', factory: (pi) => pi.registerProvider(faux.provider) },
    ...(options.extensions ?? []),
  ];
  if (observer) extensionFactories.push(observer);

  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, ...options.settings });
  const extensionFlagValues = new Map(Object.entries(options.flags ?? {}));
  const { cwd, agentDir, sessionDir } = box;
  const source = options.session ?? 'memory';
  const sessionManager =
    source === 'memory'
      ? SessionManager.inMemory(cwd)
      : source === 'new-file'
        ? SessionManager.create(cwd, sessionDir)
        : SessionManager.open(source.open, sessionDir);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
  });

  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        extensionFlagValues,
        resourceLoaderOptions: {
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          ...options.resources,
          noExtensions: true,
          extensionFactories,
          extensionsOverride(base) {
            const loaded = options.resources?.extensionsOverride?.(base) ?? base;
            if (loaded.errors.length > 0) {
              const errors = loaded.errors.map(({ path, error }) => new Error(`${path}: ${error}`));
              fail(
                new AggregateError(
                  errors,
                  `Failed to load extensions: ${errors.map((error) => error.message).join('; ')}`,
                ),
              );
            }
            return loaded;
          },
        },
      });
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model: faux.getModel(),
          tools: options.tools?.slice(),
        })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    { cwd, agentDir, sessionManager },
  );
  if (source === 'memory') {
    // Pi would have no sandbox storage directory after a transition from memory to a file.
    const rejectFileSession = async (): Promise<never> => {
      throw new TypeError(
        'To switch or import session files, start with session: "new-file" or session: { open: path }.',
      );
    };
    runtime.switchSession = rejectFileSession;
    runtime.importFromJsonl = rejectFileSession;
  }
  return runtime;
}

export function buildUnboundRuntime(box: Sandbox, model: ModelScript, options: SessionOptions) {
  return buildRuntime(box, model, options, (error) => {
    throw error;
  });
}

export async function startProcess(box: Sandbox, model: ModelScript, options: ProcessOptions): Promise<HarnessProcess> {
  const failure = createFailureChannel();
  const ui: UiEvent[] = [];
  const errors: ExtensionError[] = [];
  const events: AgentSessionEvent[] = [];
  const lifecycle: LifecycleEvent[] = [];
  let shutdownRequests = 0;
  const runtime = await buildRuntime(box, model, options, failure.fail, {
    name: 'harness-observer',
    factory(pi) {
      pi.on('session_start', (event, ctx) => {
        lifecycle.push({ ...event, sessionId: ctx.sessionManager.getSessionId() });
      });
      pi.on('session_shutdown', (event) => {
        lifecycle.push(event);
      });
      pi.on('session_tree', (event) => {
        lifecycle.push(event);
      });
      pi.on('before_agent_start', () => {
        lifecycle.push({ type: 'before_agent_start' });
      });
      pi.on('agent_settled', () => {
        lifecycle.push({ type: 'agent_settled' });
      });
      pi.on('turn_end', () => {
        lifecycle.push({ type: 'turn_end' });
      });
    },
  });
  const mode = options.mode ?? 'print';
  const uiContext = mode === 'rpc' || mode === 'tui' ? recordingUi(ui, options.ui ?? {}, failure.fail) : undefined;
  let unsubscribe: (() => void) | undefined;
  async function bind(session: AgentSession) {
    unsubscribe?.();
    unsubscribe = session.subscribe((event) => events.push(event));
    await session.bindExtensions({
      mode,
      uiContext,
      commandContextActions: {
        waitForIdle: () => runtime.session.waitForIdle(),
        newSession: (options) => runtime.newSession(options),
        switchSession: (path, options) => runtime.switchSession(path, options),
        fork: (entryId, options) => runtime.fork(entryId, options),
        navigateTree: (id, options) => runtime.session.navigateTree(id, options),
        reload: () => runtime.session.reload(),
      },
      onError: (error) => {
        errors.push(error);
        if (!options.allowExtensionErrors) {
          failure.record(
            new Error(`Extension ${error.extensionPath} failed on ${error.event}: ${error.error}`, { cause: error }),
          );
        }
      },
      shutdownHandler: () => {
        shutdownRequests++;
      },
    });
  }
  async function settle(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
      await runtime.session.waitForIdle();
    } finally {
      failure.check();
    }
  }
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      try {
        await runtime.dispose();
      } finally {
        unsubscribe?.();
        failure.check();
      }
    })());

  runtime.setRebindSession(bind);
  try {
    await settle(() => bind(runtime.session));
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    runtime,
    ui,
    errors,
    events,
    lifecycle,
    get session() {
      return runtime.session;
    },
    get shutdownRequests() {
      return shutdownRequests;
    },
    prompt: (text) => settle(() => runtime.session.prompt(text)),
    compact: () => settle(() => runtime.session.compact()),
    command: (name, args) =>
      settle(async () => {
        if (!runtime.session.extensionRunner.getCommand(name)) throw new Error(`No extension command /${name}`);
        await runtime.session.prompt(args === undefined ? `/${name}` : `/${name} ${args}`);
      }),
    trigger: (message) =>
      settle(() =>
        runtime.session.sendCustomMessage({ ...message, display: message.display ?? false }, { triggerTurn: true }),
      ),
    newSession: () => settle(() => runtime.newSession()),
    switchSession: (path) => settle(() => runtime.switchSession(path)),
    fork: (id, position) => settle(() => runtime.fork(id, { position })),
    navigateTree: (id, options) => settle(() => runtime.session.navigateTree(id, options)),
    reload: () => settle(() => runtime.session.reload()),
    sessionFile: () => runtime.session.sessionFile,
    entries: () => runtime.session.sessionManager.getEntries(),
    branch: () => runtime.session.sessionManager.getBranch(),
    toolResults: () => events.filter((event) => event.type === 'tool_execution_end'),
    dispose,
  };
}

interface PrintOptions extends SessionOptions {
  /** Opt in when a test expects a message on Pi's error port. */
  readonly allowPrintErrors?: boolean;
}

export interface PrintResult {
  readonly exitCode: number;
  readonly reply: string;
  readonly errorOutput?: string;
}

export async function runPrint(
  box: Sandbox,
  model: ModelScript,
  options: PrintOptions,
  input: Pick<PrintModeOptions, 'initialMessage' | 'messages'>,
): Promise<PrintResult> {
  const failure = createFailureChannel();
  const runtime = await buildRuntime(box, model, options, failure.fail);
  let reply = '';
  const diagnostics: string[] = [];
  const exitCode = await runPrintMode(runtime, {
    ...input,
    mode: 'text',
    output: {
      stdout: (text) => {
        reply += text;
      },
      stderr: (message) => {
        diagnostics.push(message);
      },
    },
  });
  failure.check();
  if (diagnostics.length === 0) return { exitCode, reply };
  const errorOutput = diagnostics.join('\n');
  if (!options.allowPrintErrors) throw new Error(`Pi print mode reported a failure:\n${errorOutput}`);
  return { exitCode, reply, errorOutput };
}
