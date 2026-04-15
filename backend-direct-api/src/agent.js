import { runTool, toolsForRun, READ_ONLY_TOOLS, WRITE_TOOLS } from './tools.js';
import { randomUUID } from 'node:crypto';

const DEFAULT_MAX_STEPS = 8;
const SYSTEM_PROMPT = `You are a coding agent with access to tools for reading, searching, and (when allowed) modifying files in the user's workspace. Take small, verifiable steps. Prefer reading before editing. When finished, respond with a concise GitHub-flavored markdown summary and no further tool calls.`;

/**
 * Agent loop against Copilot's OpenAI-compatible chat endpoint.
 * Uses the shared CopilotClient for session-token refresh.
 */
export async function runCopilotAgent({
  client,
  model,
  messages,
  workspace,
  allowedTools = READ_ONLY_TOOLS,
  maxSteps = DEFAULT_MAX_STEPS,
  emit,
  signal,
}) {
  const tools = toolsForRun(allowedTools);
  const history = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...messages.filter((m) => m.role !== 'system' || m.content),
  ];

  const startedAt = Date.now();
  let totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) {
      emit({ type: 'aborted' });
      return;
    }
    emit({ type: 'step_start', step });

    const token = await client.getSessionToken();
    const body = {
      model: model || 'gpt-4o',
      messages: history,
      temperature: 0.2,
      top_p: 1,
      stream: false,
      ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    };

    const res = await fetch(client.chatUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': client.userAgent,
        'Editor-Version': client.editorVersion,
        'Editor-Plugin-Version': client.pluginVersion,
        'Openai-Intent': 'conversation-panel',
        'X-Request-Id': randomUUID(),
        'VScode-SessionId': client.sessionId,
        'VScode-MachineId': client.machineId,
        'Copilot-Integration-Id': 'vscode-chat',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      emit({ type: 'error', step, status: res.status, body: safeJson(text) });
      return;
    }

    const json = await res.json();
    if (json.usage) {
      totalUsage.prompt_tokens += json.usage.prompt_tokens || 0;
      totalUsage.completion_tokens += json.usage.completion_tokens || 0;
      totalUsage.total_tokens += json.usage.total_tokens || 0;
    }

    const choice = json.choices?.[0];
    const message = choice?.message ?? { role: 'assistant', content: '' };
    history.push(message);

    if (typeof message.content === 'string' && message.content.length) {
      emit({ type: 'assistant_text', step, content: message.content });
    }

    const toolCalls = message.tool_calls || [];
    if (toolCalls.length === 0) {
      emit({
        type: 'done',
        finishReason: choice?.finish_reason || 'stop',
        steps: step,
        latencyMs: Date.now() - startedAt,
        usage: totalUsage,
        model: json.model || model,
      });
      return;
    }

    for (const call of toolCalls) {
      const name = call.function?.name;
      let args;
      try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; }
      catch (err) { args = { __parse_error: String(err.message || err) }; }
      emit({ type: 'tool_call', step, id: call.id, name, args });

      let ok = true;
      let result;
      try {
        result = await runTool({ workspace, allowed: allowedTools }, name, args);
      } catch (err) {
        ok = false;
        result = { error: String(err.message || err) };
      }
      emit({ type: 'tool_result', step, id: call.id, name, ok, result });

      history.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: JSON.stringify(result).slice(0, 16_000),
      });
    }
  }

  emit({
    type: 'done',
    finishReason: 'max_steps',
    steps: maxSteps,
    latencyMs: Date.now() - startedAt,
    usage: totalUsage,
    model,
    note: 'Agent stopped because the step ceiling was reached.',
  });
}

function safeJson(t) { try { return JSON.parse(t); } catch { return t; } }

export const KNOWN_TOOL_NAMES = [...READ_ONLY_TOOLS, ...WRITE_TOOLS];
