import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliOptions, EnvConfig } from './types.ts';

export const DEFAULT_MAX_FILE_SIZE_MB = 25;
export const DEFAULT_MAX_VIDEO_SIZE_MB = 25;
export const DEFAULT_MAX_PARENT_DEPTH = 3;
export const DEFAULT_TASKS_DIR = path.join(os.homedir(), '.gemini', 'tasks');

export function parseTaskId(input: string): number {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Task ID or URL is required.');
  }

  if (/^\d+$/.test(trimmed)) {
    const id = Number.parseInt(trimmed, 10);
    if (id > 0) {
      return id;
    }
    throw new Error(`Invalid task ID "${input}": must be a positive integer.`);
  }

  const patterns = [
    /\/tasks\/task\/view\/(\d+)/i,
    /[?&]taskId=(\d+)/i,
    /\/task\/(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match?.[1]) {
      const id = Number.parseInt(match[1], 10);
      if (id > 0) {
        return id;
      }
    }
  }

  throw new Error(
    `Could not extract numeric task ID from "${input}". Expected numeric ID or Bitrix24 URL (.../tasks/task/view/<ID>/).`,
  );
}

export function loadEnvFile(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) {
    return {};
  }

  const content = readFileSync(envPath, 'utf8');
  const result: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    result[key] = value;
  }

  return result;
}

function readNextFlagValue(argv: string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for flag ${flag}.`);
  }
  return next;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    targetInput: '',
    noParentChat: false,
    includeTaskIds: [],
    addTranscripts: [],
    offlineReindex: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    if (arg === '--no-parent-chat') {
      options.noParentChat = true;
      continue;
    }

    if (arg === '--offline-reindex') {
      options.offlineReindex = true;
      continue;
    }

    if (arg === '--depth' || arg.startsWith('--depth=')) {
      const rawValue = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : readNextFlagValue(argv, i++, '--depth');
      const parsed = Number.parseInt(rawValue, 10);
      if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== rawValue.trim()) {
        throw new Error(`Invalid --depth value "${rawValue}": expected non-negative integer.`);
      }
      options.depth = parsed;
      continue;
    }

    if (arg === '--include' || arg.startsWith('--include=')) {
      const rawValue = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : readNextFlagValue(argv, i++, '--include');
      const parts = rawValue
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      for (const part of parts) {
        options.includeTaskIds.push(parseTaskId(part));
      }
      continue;
    }

    if (arg === '--add-transcript' || arg.startsWith('--add-transcript=')) {
      const rawValue = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : readNextFlagValue(argv, i++, '--add-transcript');
      if (!rawValue.trim()) {
        throw new Error('Flag --add-transcript requires a non-empty file path.');
      }
      options.addTranscripts.push(rawValue);
      continue;
    }

    if (arg === '--out-dir' || arg.startsWith('--out-dir=')) {
      const rawValue = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : readNextFlagValue(argv, i++, '--out-dir');
      if (!rawValue.trim()) {
        throw new Error('Flag --out-dir requires a non-empty directory path.');
      }
      options.outDir = rawValue;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!options.targetInput) {
      options.targetInput = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
  }

  if (!options.help && !options.targetInput) {
    throw new Error('Missing <taskId|url> argument. Run with --help for usage.');
  }

  options.includeTaskIds = Array.from(new Set(options.includeTaskIds));
  return options;
}

export function resolveEnvConfig(
  cliOptions: CliOptions,
  toolRootDir: string,
  envOverrides: NodeJS.ProcessEnv = process.env,
): EnvConfig {
  const fileEnv = loadEnvFile(path.join(toolRootDir, '.env'));

  const getVar = (name: string): string | undefined => {
    const direct = envOverrides[name];
    if (direct !== undefined && direct !== '') {
      return direct;
    }
    const fromFile = fileEnv[name];
    if (fromFile !== undefined && fromFile !== '') {
      return fromFile;
    }
    return undefined;
  };

  const rawWebhook = (getVar('BITRIX_WEBHOOK_URL') ?? '').trim();
  const maxFileRaw = getVar('MAX_FILE_SIZE_MB');
  const maxVideoRaw = getVar('MAX_VIDEO_SIZE_MB');
  const maxDepthRaw = getVar('MAX_PARENT_DEPTH');
  const tasksDirRaw = cliOptions.outDir ?? getVar('B24_TASKS_DIR') ?? DEFAULT_TASKS_DIR;

  const parsedFileMb = maxFileRaw ? Number.parseFloat(maxFileRaw) : DEFAULT_MAX_FILE_SIZE_MB;
  const maxFileSizeMb = Number.isFinite(parsedFileMb) && parsedFileMb > 0 ? parsedFileMb : DEFAULT_MAX_FILE_SIZE_MB;

  const parsedVideoMb = maxVideoRaw ? Number.parseFloat(maxVideoRaw) : DEFAULT_MAX_VIDEO_SIZE_MB;
  const maxVideoSizeMb =
    Number.isFinite(parsedVideoMb) && parsedVideoMb > 0 ? parsedVideoMb : DEFAULT_MAX_VIDEO_SIZE_MB;

  const parsedEnvDepth = maxDepthRaw ? Number.parseInt(maxDepthRaw, 10) : DEFAULT_MAX_PARENT_DEPTH;
  const maxParentDepth =
    cliOptions.depth !== undefined
      ? cliOptions.depth
      : Number.isFinite(parsedEnvDepth) && parsedEnvDepth >= 0
        ? parsedEnvDepth
        : DEFAULT_MAX_PARENT_DEPTH;

  return {
    webhookUrl: rawWebhook,
    maxFileSizeMb,
    maxVideoSizeMb,
    maxParentDepth,
    tasksDir: path.resolve(tasksDirRaw),
  };
}

export function redactSecrets(text: string, webhookUrl?: string): string {
  let sanitized = text;

  if (webhookUrl) {
    const trimmed = webhookUrl.trim().replace(/\/+$/, '');
    if (trimmed) {
      sanitized = sanitized.split(trimmed).join('<REDACTED_WEBHOOK_URL>');
    }

    const restMatch = trimmed.match(/\/rest\/\d+\/([^/?#]+)/i);
    if (restMatch?.[1] && restMatch[1].length >= 4) {
      sanitized = sanitized.split(restMatch[1]).join('<REDACTED>');
    }
  }

  sanitized = sanitized.replace(/(\/rest\/\d+\/)([^/?#\s]+)/gi, '$1<REDACTED>');
  sanitized = sanitized.replace(/([?&]auth=)([^&\s]+)/gi, '$1<REDACTED>');

  return sanitized;
}

export function formatHelpText(): string {
  return [
    'Bitrix24 Task Context Extractor (Read-Only)',
    '',
    'Usage:',
    '  b24-extract <taskId|url> [options]',
    '',
    'Options:',
    '  --depth <n>             Max parent task depth to fetch (default: 3)',
    '  --no-parent-chat        Skip chat history on parent/root tasks',
    '  --include <id1,id2>     Comma-separated extra related task IDs to fetch',
    '  --add-transcript <path> Copy transcript file into transcripts/ (repeatable)',
    '  --out-dir <path>        Root tasks directory (default: ~/.gemini/tasks)',
    '  --offline-reindex       Update transcripts & context.md index without API calls',
    '  -h, --help              Show this help message',
  ].join('\n');
}
