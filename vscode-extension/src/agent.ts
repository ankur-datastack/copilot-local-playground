import * as vscode from 'vscode';
import { TOOL_SCHEMAS, runTool, toolsForRun, READ_ONLY_TOOLS, KNOWN_TOOL_NAMES } from './tools';

export { KNOWN_TOOL_NAMES, READ_ONLY_TOOLS };

const SYSTEM_PROMPT = `You are a coding agent with access to tools for reading, searching, and (when allowed) modifying files in the user's workspace. Take small, verifiable steps. Prefer reading before editing. When finished, respond with a concise GitHub-flavored markdown summary and no further tool calls.`;

type ChatMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | unknown; name?: string; tool_call_id?: string };

type Emit = (event: Record<string, unknown>) => void;

export interface AgentOpts {
  model: vscode.LanguageModelChat;
  messages: ChatMessage[];
  workspace: string;
  allowedTools?: string[];
  maxSteps?: number;
  emit: Emit;
  token: vscode.CancellationToken;
}

/**
 * Agent loop backed by vscode.lm. Handles tool calls emitted as stream parts,
 * executes them locally against the workspace, and feeds tool results back in
 * as LanguageModelToolResultPart for the next round.
 */
export async function runVSCodeAgent(opts: AgentOpts): Promise<void> {
  const { model, messages, workspace, emit, token } = opts;
  const allowed = opts.allowedTools?.length ? opts.allowedTools : READ_ONLY_TOOLS;
  const maxSteps = Math.min(Math.max(opts.maxSteps ?? 8, 1), 20);

  const tools: vscode.LanguageModelChatTool[] = toolsForRun(allowed).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters as object,
  }));

  // Build the running conversation as vscode.lm messages. We keep the full
  // history (including prior tool calls) on each iteration.
  const history: vscode.LanguageModelChatMessage[] = [];
  history.push(vscode.LanguageModelChatMessage.User(`[system]\n${SYSTEM_PROMPT}`));
  for (const m of messages) {
    if (m.role === 'system' && typeof m.content === 'string') {
      if (m.content) history.push(vscode.LanguageModelChatMessage.User(`[system]\n${m.content}`));
      continue;
    }
    if (m.role === 'user' && typeof m.content === 'string') {
      history.push(vscode.LanguageModelChatMessage.User(m.content));
      continue;
    }
    if (m.role === 'assistant' && typeof m.content === 'string') {
      history.push(vscode.LanguageModelChatMessage.Assistant(m.content));
      continue;
    }
    // Tool messages from prior turns are included as compact user messages
    // so the model sees context; vscode.lm re-emits its own tool parts itself.
    if (m.role === 'tool') {
      const body = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      history.push(vscode.LanguageModelChatMessage.User(`[tool:${m.name || 'result'}]\n${body}`));
    }
  }

  const startedAt = Date.now();

  for (let step = 1; step <= maxSteps; step++) {
    if (token.isCancellationRequested) {
      emit({ type: 'aborted' });
      return;
    }
    emit({ type: 'step_start', step });

    let response: vscode.LanguageModelChatResponse;
    try {
      response = await model.sendRequest(
        history,
        tools.length ? { tools } : {},
        token,
      );
    } catch (err) {
      const code = err instanceof vscode.LanguageModelError ? err.code : 'unknown';
      emit({ type: 'error', step, message: `${code}: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    let assistantText = '';
    const toolCalls: Array<{ callId: string; name: string; input: unknown }> = [];

    try {
      // response.stream yields text parts and tool call parts interleaved.
      for await (const part of response.stream) {
        // `part` can be a string (text delta) or an object with `value` / call fields
        // depending on VS Code version. Handle both defensively.
        if (typeof part === 'string') {
          assistantText += part;
          continue;
        }
        const anyPart: any = part;
        if (anyPart && typeof anyPart.value === 'string') {
          assistantText += anyPart.value;
          continue;
        }
        // Tool call part — VS Code exposes these as LanguageModelToolCallPart.
        const callId: string | undefined = anyPart?.callId ?? anyPart?.id;
        const name: string | undefined = anyPart?.name;
        if (callId && name) {
          toolCalls.push({
            callId,
            name,
            input: anyPart.input ?? anyPart.arguments ?? {},
          });
        }
      }
    } catch (err) {
      emit({ type: 'error', step, message: `stream error: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    if (assistantText) {
      emit({ type: 'assistant_text', step, content: assistantText });
      history.push(vscode.LanguageModelChatMessage.Assistant(assistantText));
    }

    if (toolCalls.length === 0) {
      emit({
        type: 'done',
        finishReason: 'stop',
        steps: step,
        latencyMs: Date.now() - startedAt,
        model: { id: model.id, family: model.family, vendor: model.vendor },
      });
      return;
    }

    // Execute every tool call and feed results back as user messages.
    // (We cannot reliably construct a vscode LanguageModelToolResultPart across
    // all API versions, so we fall back to a compact textual representation —
    // the model handles it fine.)
    for (const call of toolCalls) {
      emit({ type: 'tool_call', step, id: call.callId, name: call.name, args: call.input });
      let ok = true;
      let result: unknown;
      try {
        result = await runTool({ workspace, allowed }, call.name, (call.input as Record<string, unknown>) || {});
      } catch (err) {
        ok = false;
        result = { error: err instanceof Error ? err.message : String(err) };
      }
      emit({ type: 'tool_result', step, id: call.callId, name: call.name, ok, result });

      const payload = typeof result === 'string' ? result : JSON.stringify(result);
      history.push(vscode.LanguageModelChatMessage.User(`[tool_result:${call.name}]\n${payload.slice(0, 16000)}`));
    }
  }

  emit({
    type: 'done',
    finishReason: 'max_steps',
    steps: maxSteps,
    latencyMs: Date.now() - startedAt,
    model: { id: model.id, family: model.family, vendor: model.vendor },
    note: 'Agent stopped because the step ceiling was reached.',
  });
}
