import { runTool, toolsForRun, READ_ONLY_TOOLS, WRITE_TOOLS } from './tools.js';

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_SYSTEM_PROMPT = `You are a coding agent. You have access to tools that can read, search, and (when allowed) modify files in the user's workspace and run shell commands.

Guidelines:
- Work in small, verifiable steps. Prefer reading and searching before editing.
- Call tools when you need information. Do not invent file contents.
- Keep final responses concise and use GitHub-flavored markdown.
- Before writing files, briefly state what you're about to change.
- When finished, respond with a short summary (no tool calls).`;

/**
 * Run an agent loop against the GitHub Models chat-completions endpoint.
 *
 * @param {object} opts
 * @param {string} opts.endpoint          Base URL of the models API.
 * @param {string} opts.token             PAT used for Bearer auth.
 * @param {string} opts.model             Model id.
 * @param {Array}  opts.messages          Initial chat history.
 * @param {string} opts.workspace         Absolute path the agent is allowed to touch.
 * @param {string[]} opts.allowedTools    Subset of known tool names.
 * @param {number} opts.maxSteps          Hard ceiling on model round-trips.
 * @param {(event:object)=>void} opts.emit  Sink for SSE events.
 * @param {AbortSignal} [opts.signal]     Abort signal from the HTTP client.
 */
export async function runAgent(opts) {
  const {
    endpoint,
    token,
    model,
    messages,
    workspace,
    allowedTools = READ_ONLY_TOOLS,
    maxSteps = DEFAULT_MAX_STEPS,
    emit,
    signal,
  } = opts;

  const tools = toolsForRun(allowedTools);
  const history = [
    { role: 'system', content: DEFAULT_SYSTEM_PROMPT },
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

    const body = {
      model,
      messages: history,
      temperature: 0.2,
      top_p: 1,
      stream: false,
      ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
    };

    const res = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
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

    // Any visible text from the assistant this round.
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

    // Execute every tool call from this round and append tool messages.
    for (const call of toolCalls) {
      const name = call.function?.name;
      let args;
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch (err) {
        args = { __parse_error: String(err.message || err), raw: call.function?.arguments };
      }
      emit({ type: 'tool_call', step, id: call.id, name, args });

      let result;
      let ok = true;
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

function safeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

export const KNOWN_TOOL_NAMES = [...READ_ONLY_TOOLS, ...WRITE_TOOLS];
