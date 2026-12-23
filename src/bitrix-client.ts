import { redactSecrets } from './config.ts';

export const ALLOWED_READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'tasks.task.get',
  'tasks.task.list',
  'task.checklistitem.getlist',
  'task.commentitem.getlist',
  'im.dialog.messages.get',
  'disk.attachedObject.get',
  'disk.file.get',
  'user.get',
  'batch',
]);

export class ReadOnlyViolationError extends Error {
  readonly method: string;

  constructor(method: string) {
    super(
      `Read-only policy violation: Bitrix24 method "${method}" is not in the read-only allowlist.`,
    );
    this.name = 'ReadOnlyViolationError';
    this.method = method;
  }
}

export function normalizeBitrixMethod(rawMethod: string): string {
  const withoutQuery = rawMethod.split('?')[0] ?? '';
  const trimmed = withoutQuery.trim().replace(/^\/+/, '');
  return trimmed.replace(/\.json$/i, '');
}

export function assertReadOnlyMethod(rawMethod: string): string {
  const method = normalizeBitrixMethod(rawMethod);
  if (!ALLOWED_READ_ONLY_METHODS.has(method)) {
    throw new ReadOnlyViolationError(method || rawMethod);
  }
  return method;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface BitrixClientOptions {
  webhookUrl: string;
  minIntervalMs?: number;
  baseRetryDelayMs?: number;
  maxRetries?: number;
  fetchImpl?: FetchLike;
}

export interface BatchCallResult {
  results: Record<string, unknown>;
  errors: Record<string, unknown>;
}

interface BitrixApiEnvelope<T = unknown> {
  result?: T;
  error?: string;
  error_description?: string;
  next?: number;
  total?: number;
}

interface BatchEnvelopeResult {
  result?: Record<string, unknown>;
  result_error?: Record<string, { error?: string; error_description?: string } | string>;
}

const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const MAX_BATCH_COMMANDS = 50;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isQueryLimitErrorPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  const code = typeof obj['error'] === 'string' ? obj['error'].toUpperCase() : '';
  return code === 'QUERY_LIMIT_EXCEEDED';
}

export class BitrixClient {
  private readonly webhookBase: string;
  private readonly webhookOrigin: string;
  private readonly minIntervalMs: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: FetchLike;
  private queueTail: Promise<void> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(options: BitrixClientOptions) {
    const trimmed = options.webhookUrl.trim().replace(/\/+$/, '');
    if (!trimmed) {
      throw new Error('BITRIX_WEBHOOK_URL cannot be empty.');
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('BITRIX_WEBHOOK_URL is not a valid URL.');
    }

    this.webhookBase = trimmed;
    this.webhookOrigin = parsed.origin;
    this.minIntervalMs = options.minIntervalMs ?? 550;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 1000;
    this.maxRetries = options.maxRetries ?? 4;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private enqueueRateLimited<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(async () => {
      const elapsed = Date.now() - this.lastRequestAt;
      const waitMs = this.minIntervalMs - elapsed;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      this.lastRequestAt = Date.now();
      return task();
    });

    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private async executeWithRetry<T>(operationName: string, fn: () => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await this.enqueueRateLimited(fn);
      } catch (err) {
        const retryable = err instanceof RetryableBitrixError || isTransientNetworkError(err);
        if (!retryable || attempt >= this.maxRetries) {
          if (err instanceof Error) {
            err.message = redactSecrets(err.message, this.webhookBase);
          }
          throw err;
        }
        const delayMs = this.baseRetryDelayMs * Math.pow(2, attempt);
        attempt += 1;
        await sleep(delayMs);
      }
    }
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const normalized = assertReadOnlyMethod(method);
    const endpoint = `${this.webhookBase}/${normalized}.json`;

    return this.executeWithRetry(normalized, async () => {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(params),
      });

      const bodyText = await response.text();
      let json: BitrixApiEnvelope<T> | null = null;
      if (bodyText) {
        try {
          json = JSON.parse(bodyText) as BitrixApiEnvelope<T>;
        } catch {
          json = null;
        }
      }

      if (RETRYABLE_HTTP_STATUS.has(response.status) || isQueryLimitErrorPayload(json)) {
        throw new RetryableBitrixError(
          `Bitrix API rate limit or temporary error on ${normalized} (HTTP ${response.status}).`,
        );
      }

      if (!response.ok) {
        const detail = json?.error_description ?? json?.error ?? bodyText.slice(0, 300);
        throw new Error(
          redactSecrets(
            `Bitrix API error on ${normalized} (HTTP ${response.status}): ${detail}`,
            this.webhookBase,
          ),
        );
      }

      if (json && json.error) {
        throw new Error(
          redactSecrets(
            `Bitrix API error on ${normalized}: ${json.error} ${json.error_description ?? ''}`.trim(),
            this.webhookBase,
          ),
        );
      }

      if (!json || !('result' in json)) {
        throw new Error(`Unexpected response format from Bitrix method ${normalized}.`);
      }

      return json.result as T;
    });
  }

  async callBatchDetailed(commands: Record<string, string>): Promise<BatchCallResult> {
    assertReadOnlyMethod('batch');

    const entries = Object.entries(commands);
    for (const [key, command] of entries) {
      if (!command || typeof command !== 'string') {
        throw new Error(`Invalid batch command for key "${key}".`);
      }
      assertReadOnlyMethod(command);
    }

    const mergedResults: Record<string, unknown> = {};
    const mergedErrors: Record<string, unknown> = {};

    for (let offset = 0; offset < entries.length; offset += MAX_BATCH_COMMANDS) {
      let pendingEntries = entries.slice(offset, offset + MAX_BATCH_COMMANDS);
      let attempt = 0;

      while (pendingEntries.length > 0) {
        const cmdObj: Record<string, string> = {};
        for (const [k, v] of pendingEntries) {
          cmdObj[k] = v;
        }

        const batchResult = await this.call<BatchEnvelopeResult>('batch', {
          halt: 0,
          cmd: cmdObj,
        });

        const subResults = batchResult?.result ?? {};
        const subErrors = batchResult?.result_error ?? {};

        for (const [k, val] of Object.entries(subResults)) {
          mergedResults[k] = val;
        }

        const rateLimitedKeys: Array<[string, string]> = [];
        for (const [k, cmdStr] of pendingEntries) {
          const errVal = subErrors[k];
          if (!errVal) {
            continue;
          }
          const isRateLimit =
            (typeof errVal === 'object' && isQueryLimitErrorPayload(errVal)) ||
            (typeof errVal === 'string' && errVal.toUpperCase().includes('QUERY_LIMIT_EXCEEDED'));

          if (isRateLimit) {
            rateLimitedKeys.push([k, cmdStr]);
          } else {
            mergedErrors[k] = errVal;
          }
        }

        if (rateLimitedKeys.length === 0) {
          break;
        }

        if (attempt >= this.maxRetries) {
          for (const [k] of rateLimitedKeys) {
            mergedErrors[k] = subErrors[k];
          }
          break;
        }

        const delayMs = this.baseRetryDelayMs * Math.pow(2, attempt);
        attempt += 1;
        await sleep(delayMs);
        pendingEntries = rateLimitedKeys;
      }
    }

    return {
      results: mergedResults,
      errors: mergedErrors,
    };
  }

  async callBatch(commands: Record<string, string>): Promise<Record<string, unknown>> {
    const { results } = await this.callBatchDetailed(commands);
    return results;
  }

  async downloadBinary(rawUrl: string): Promise<Buffer> {
    const resolvedUrl = resolveDownloadUrl(rawUrl, this.webhookOrigin);

    return this.executeWithRetry('downloadBinary', async () => {
      const response = await this.fetchImpl(resolvedUrl, {
        method: 'GET',
      });

      if (RETRYABLE_HTTP_STATUS.has(response.status)) {
        throw new RetryableBitrixError(`Temporary download error (HTTP ${response.status}).`);
      }

      if (!response.ok) {
        throw new Error(
          redactSecrets(
            `Failed to download file (HTTP ${response.status}) from ${resolvedUrl}`,
            this.webhookBase,
          ),
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    });
  }
}

class RetryableBitrixError extends Error {}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (err instanceof ReadOnlyViolationError) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return (
    err.name === 'TypeError' ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket') ||
    msg.includes('network')
  );
}

export function resolveDownloadUrl(rawUrl: string, webhookOrigin: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Download URL is empty.');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return new URL(trimmed, webhookOrigin).toString();
}
