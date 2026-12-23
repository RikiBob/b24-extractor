import type { BitrixClient } from '../bitrix-client.ts';
import { isSystemNoiseMessage } from '../normalizer.ts';
import type { BitrixAttachmentRef, BitrixChatMessage } from '../types.ts';

interface ChatFetchResult {
  messages: BitrixChatMessage[];
  files: BitrixAttachmentRef[];
  users: Record<string, string>;
  rawPages: unknown[];
}

const MAX_CHAT_PAGES = 100;
const CHAT_PAGE_LIMIT = 50;

function extractUserNames(rawUsers: unknown): Record<string, string> {
  const map: Record<string, string> = {};
  if (!rawUsers) {
    return map;
  }

  const list = Array.isArray(rawUsers)
    ? rawUsers
    : typeof rawUsers === 'object'
      ? Object.values(rawUsers as Record<string, unknown>)
      : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = rec['id'] ?? rec['ID'];
    if (id === undefined || id === null) {
      continue;
    }
    const name =
      (typeof rec['name'] === 'string' && rec['name'].trim()) ||
      (typeof rec['NAME'] === 'string' && rec['NAME'].trim()) ||
      [rec['first_name'], rec['last_name']]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ')
        .trim() ||
      `User #${String(id)}`;
    map[String(id)] = name;
  }

  return map;
}

function extractChatFiles(
  rawFiles: unknown,
  taskId: number,
  targetMap: Map<string, BitrixAttachmentRef>,
): void {
  if (!rawFiles) {
    return;
  }

  const list = Array.isArray(rawFiles)
    ? rawFiles
    : typeof rawFiles === 'object'
      ? Object.values(rawFiles as Record<string, unknown>)
      : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawId = rec['id'] ?? rec['ID'];
    const fileId = rawId !== undefined && rawId !== null ? String(rawId) : undefined;
    const name =
      (typeof rec['name'] === 'string' && rec['name'].trim()) ||
      (typeof rec['NAME'] === 'string' && rec['NAME'].trim()) ||
      (fileId ? `chat_file_${fileId}` : 'chat_file');
    const rawSize = rec['size'] ?? rec['SIZE'];
    const sizeBytes =
      rawSize !== undefined && rawSize !== null && Number.isFinite(Number(rawSize))
        ? Number(rawSize)
        : undefined;
    const downloadUrl =
      (typeof rec['urlDownload'] === 'string' && rec['urlDownload']) ||
      (typeof rec['url_download'] === 'string' && rec['url_download']) ||
      (typeof rec['downloadUrl'] === 'string' && rec['downloadUrl']) ||
      undefined;

    const key = fileId ? `chat_${taskId}_${fileId}` : `chat_${taskId}_${name}_${downloadUrl ?? ''}`;
    if (!targetMap.has(key)) {
      targetMap.set(key, {
        key,
        fileId,
        taskId,
        source: 'chat',
        name,
        sizeBytes,
        downloadUrl,
      });
    }
  }
}

export async function fetchTaskChat(
  client: BitrixClient,
  chatId: number,
  taskId: number,
): Promise<ChatFetchResult> {
  if (!Number.isFinite(chatId) || chatId <= 0) {
    return {
      messages: [],
      files: [],
      users: {},
      rawPages: [],
    };
  }

  const dialogId = `chat${chatId}`;
  const users: Record<string, string> = {};
  const fileMap = new Map<string, BitrixAttachmentRef>();
  const messageMap = new Map<number, {
    id: number;
    authorId: string;
    date: string;
    text: string;
    fileIds: string[];
  }>();
  const rawPages: unknown[] = [];

  let lastId: number | undefined;

  for (let page = 0; page < MAX_CHAT_PAGES; page += 1) {
    const params: Record<string, unknown> = {
      DIALOG_ID: dialogId,
      LIMIT: CHAT_PAGE_LIMIT,
    };
    if (lastId !== undefined) {
      params['LAST_ID'] = lastId;
    }

    const result = await client.call<Record<string, unknown>>('im.dialog.messages.get', params);
    rawPages.push(result ?? {});

    if (!result || typeof result !== 'object') {
      break;
    }

    Object.assign(users, extractUserNames(result['users']));
    extractChatFiles(result['files'], taskId, fileMap);

    const rawMessages = Array.isArray(result['messages']) ? result['messages'] : [];
    if (rawMessages.length === 0) {
      break;
    }

    let minIdInPage = Number.POSITIVE_INFINITY;
    for (const rawMsg of rawMessages) {
      if (!rawMsg || typeof rawMsg !== 'object') {
        continue;
      }
      const rec = rawMsg as Record<string, unknown>;
      const id = Number(rec['id'] ?? rec['ID']);
      if (!Number.isFinite(id) || id <= 0) {
        continue;
      }
      if (id < minIdInPage) {
        minIdInPage = id;
      }
      if (!messageMap.has(id)) {
        const authorRaw = rec['author_id'] ?? rec['AUTHOR_ID'] ?? 0;
        const authorId = String(authorRaw);
        const date = String(rec['date'] ?? rec['DATE'] ?? '');
        const text = String(rec['text'] ?? rec['TEXT'] ?? '');
        const msgParams =
          rec['params'] && typeof rec['params'] === 'object'
            ? (rec['params'] as Record<string, unknown>)
            : null;
        const rawFileIds = msgParams?.['FILE_ID'] ?? msgParams?.['file_id'];
        const fileIds = Array.isArray(rawFileIds)
          ? rawFileIds
              .map((fid) => (fid !== null && fid !== undefined ? String(fid).trim() : ''))
              .filter(Boolean)
          : [];
        messageMap.set(id, { id, authorId, date, text, fileIds });
      }
    }

    if (rawMessages.length < CHAT_PAGE_LIMIT || !Number.isFinite(minIdInPage)) {
      break;
    }

    if (lastId !== undefined && minIdInPage >= lastId) {
      break;
    }
    lastId = minIdInPage;
  }

  const messages: BitrixChatMessage[] = Array.from(messageMap.values())
    .sort((a, b) => a.id - b.id)
    .map((msg) => {
      const authorName =
        msg.authorId === '0'
          ? 'System'
          : (users[msg.authorId] ?? `User #${msg.authorId}`);
      return {
        id: msg.id,
        authorId: msg.authorId,
        authorName,
        date: msg.date,
        text: msg.text,
        isSystemNoise: isSystemNoiseMessage(msg.text, msg.authorId),
        fileIds: msg.fileIds,
      };
    });

  return {
    messages,
    files: Array.from(fileMap.values()),
    users,
    rawPages,
  };
}
