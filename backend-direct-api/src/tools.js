import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

// Hard caps to stop a runaway tool call from eating memory or the event loop.
const MAX_READ_BYTES = 200 * 1024; // 200 KB
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_HITS = 200;
const MAX_SEARCH_FILES = 2000;
const MAX_SHELL_MS = 30_000;
const MAX_SHELL_OUTPUT = 64 * 1024;

const IGNORED_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'out', '.next', '.turbo', '.logs']);

function resolveInside(workspace, rel) {
  const ws = path.resolve(workspace);
  const abs = path.resolve(ws, rel || '.');
  if (abs !== ws && !abs.startsWith(ws + path.sep)) {
    throw new Error(`path '${rel}' escapes the workspace`);
  }
  return abs;
}

async function assertIsDirectory(workspace) {
  const stat = await fs.stat(workspace).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`workspace '${workspace}' is not an existing directory`);
  }
}

// ---- Tool registry ----

export const TOOL_SCHEMAS = {
  list_dir: {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the contents of a directory inside the workspace. Returns files and subdirectories with sizes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace. Use "." for workspace root.', default: '.' },
        },
        required: [],
      },
    },
  },
  read_file: {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the workspace. Content is truncated to ~200 KB.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace.' },
        },
        required: ['path'],
      },
    },
  },
  search_code: {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search for a literal string across text files in the workspace (like a simple grep).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Literal substring to search for. Case-sensitive.' },
          globPrefix: {
            type: 'string',
            description: 'Optional subdirectory to limit the search (e.g. "src").',
          },
        },
        required: ['pattern'],
      },
    },
  },
  write_file: {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 text file inside the workspace. Creates parent directories as needed.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  run_shell: {
    type: 'function',
    function: {
      name: 'run_shell',
      description: 'Run a bash command in the workspace directory. 30-second timeout, 64 KB output cap. Returns stdout, stderr, and exit code.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Single bash command line. Use && / | as needed.' },
        },
        required: ['command'],
      },
    },
  },
};

export const READ_ONLY_TOOLS = ['list_dir', 'read_file', 'search_code'];
export const WRITE_TOOLS = ['write_file', 'run_shell'];

// ---- Tool implementations ----

const HANDLERS = {
  async list_dir({ workspace }, { path: rel = '.' }) {
    const abs = resolveInside(workspace, rel);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const out = [];
    for (const e of entries.slice(0, MAX_LIST_ENTRIES)) {
      const full = path.join(abs, e.name);
      let size = null;
      if (e.isFile()) {
        try { size = (await fs.stat(full)).size; } catch { /* ignore */ }
      }
      out.push({ name: e.name, type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other', size });
    }
    return {
      path: path.relative(workspace, abs) || '.',
      entries: out,
      truncated: entries.length > MAX_LIST_ENTRIES,
    };
  },

  async read_file({ workspace }, { path: rel }) {
    const abs = resolveInside(workspace, rel);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) throw new Error(`${rel} is not a file`);
    const buf = await fs.readFile(abs);
    const truncated = buf.length > MAX_READ_BYTES;
    const text = buf.slice(0, MAX_READ_BYTES).toString('utf8');
    return {
      path: path.relative(workspace, abs),
      bytes: buf.length,
      truncated,
      content: text,
    };
  },

  async search_code({ workspace }, { pattern, globPrefix }) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new Error('pattern is required');
    }
    const root = resolveInside(workspace, globPrefix || '.');
    const hits = [];
    let filesScanned = 0;

    async function walk(dir) {
      if (hits.length >= MAX_SEARCH_HITS || filesScanned >= MAX_SEARCH_FILES) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (hits.length >= MAX_SEARCH_HITS || filesScanned >= MAX_SEARCH_FILES) return;
        if (e.name.startsWith('.') && e.name !== '.env.example') continue;
        if (IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full);
        } else if (e.isFile()) {
          filesScanned++;
          const stat = await fs.stat(full).catch(() => null);
          if (!stat || stat.size > 512 * 1024) continue; // skip >512 KB files
          const text = await fs.readFile(full, 'utf8').catch(() => null);
          if (text === null) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes(pattern)) {
              hits.push({ path: path.relative(workspace, full), line: i + 1, text: lines[i].slice(0, 240) });
              if (hits.length >= MAX_SEARCH_HITS) return;
            }
          }
        }
      }
    }

    await walk(root);
    return { pattern, hits, filesScanned, truncated: hits.length >= MAX_SEARCH_HITS };
  },

  async write_file({ workspace }, { path: rel, content }) {
    if (typeof content !== 'string') throw new Error('content must be a string');
    const abs = resolveInside(workspace, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
    return { path: path.relative(workspace, abs), bytesWritten: Buffer.byteLength(content, 'utf8') };
  },

  async run_shell({ workspace }, { command }) {
    if (typeof command !== 'string' || !command.trim()) throw new Error('command is required');
    return await new Promise((resolve) => {
      const child = spawn('bash', ['-lc', command], {
        cwd: workspace,
        env: { ...process.env, PAGER: 'cat' },
      });
      let stdout = '';
      let stderr = '';
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, MAX_SHELL_MS);

      child.stdout.on('data', (d) => {
        if (stdout.length < MAX_SHELL_OUTPUT) stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < MAX_SHELL_OUTPUT) stderr += d.toString('utf8');
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({
          command,
          exitCode: code,
          signal,
          killedByTimeout: killed,
          stdout: stdout.slice(0, MAX_SHELL_OUTPUT),
          stderr: stderr.slice(0, MAX_SHELL_OUTPUT),
          stdoutTruncated: stdout.length >= MAX_SHELL_OUTPUT,
        });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ command, error: String(err.message || err), exitCode: -1 });
      });
    });
  },
};

export async function runTool({ workspace, allowed }, name, args) {
  if (!HANDLERS[name]) {
    throw new Error(`unknown tool: ${name}`);
  }
  if (!allowed.includes(name)) {
    throw new Error(`tool '${name}' is not allowed for this run`);
  }
  await assertIsDirectory(workspace);
  return await HANDLERS[name]({ workspace }, args || {});
}

export function toolsForRun(allowed) {
  return allowed.filter((n) => TOOL_SCHEMAS[n]).map((n) => TOOL_SCHEMAS[n]);
}
