import {
  type AgentToolResult,
  highlightCode,
  type KeybindingHints,
  type Theme,
  type ToolRenderResultOptions,
} from '@earendil-works/pi-coding-agent';
import { Container, replaceControlCharacters, Text, truncateToWidth } from '@earendil-works/pi-tui';

const PREVIEW_LINES = 10;

class ScriptPreview extends Text {
  constructor(
    code: string,
    private readonly hint: (hidden: number) => string,
  ) {
    super(code, 0, 0);
  }

  override render(width: number): readonly string[] {
    const lines = super.render(width);
    return lines.length <= PREVIEW_LINES
      ? lines
      : [...lines.slice(0, PREVIEW_LINES), truncateToWidth(this.hint(lines.length - PREVIEW_LINES), width)];
  }
}

export function renderStartMonitorCall(
  args: { readonly id?: string; readonly code?: string } | undefined,
  theme: Theme,
  context: Pick<KeybindingHints, 'keyHint'> & { readonly expanded: boolean },
): Container {
  const row = new Container();
  const title = theme.fg('toolTitle', theme.bold('start_monitor'));
  const id = typeof args?.id === 'string' ? ` ${theme.fg('muted', replaceControlCharacters(args.id))}` : '';
  row.addChild(new Text(`${title}${id}`, 0, 0));
  if (typeof args?.code === 'string' && args.code) {
    const source = args.code.replace(/\r\n/g, '\n').replace(/\t/g, '   ').split('\n').map(replaceControlCharacters);
    const code = highlightCode(source.join('\n'), 'javascript').join('\n');
    const hint = (hidden: number) =>
      `${theme.fg('muted', `… (${hidden} more ${hidden === 1 ? 'line' : 'lines'},`)} ${context.keyHint('app.tools.expand', 'to expand')}${theme.fg('muted', ')')}`;
    row.addChild(context.expanded ? new Text(code, 0, 0) : new ScriptPreview(code, hint));
  }
  return row;
}

export function renderStartMonitorResult(
  result: AgentToolResult<unknown>,
  { isPartial }: ToolRenderResultOptions,
  theme: Theme,
  { isError }: { readonly isError: boolean },
): Text {
  if (isPartial) return new Text('', 0, 0);
  const icon = isError ? theme.fg('error', '✗') : theme.fg('success', '✓');
  const message = result.content
    .flatMap((block) => (block.type === 'text' ? block.text.split('\n').map(replaceControlCharacters) : []))
    .join('\n');
  return new Text(`\n${icon} ${message}`, 0, 0);
}
