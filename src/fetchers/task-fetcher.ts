import type { BitrixClient } from '../bitrix-client.ts';
import { isSystemNoiseMessage } from '../normalizer.ts';
import type {
  BitrixAttachmentRef,
  BitrixChecklistItem,
  BitrixComment,
  BitrixTask,
  ExtractedTaskNode,
  RelatedTaskMeta,
} from '../types.ts';
import { fetchTaskChat } from './chat-fetcher.ts';

const STATUS_LABELS: Record<string, string> = {
  '1': 'Нова',
  '2': 'Чекає виконання',
  '3': 'Виконується',
  '4': 'Очікує контролю',
  '5': 'Завершена',
  '6': 'Відкладена',
  '7': 'Відхилена',
};

const MAX_COMMENT_PAGES = 100;
const COMMENT_PAGE_SIZE = 50;

export function formatBitrixStatus(rawStatus: unknown): { code: string; label: string } {
  const code = rawStatus !== undefined && rawStatus !== null ? String(rawStatus) : '';
  const label = STATUS_LABELS[code] ?? (code || 'Невідомо');
  return { code, label: code && STATUS_LABELS[code] ? `${STATUS_LABELS[code]} (${code})` : label };
}

function extractUserFromField(
  rawTask: Record<string, unknown>,
  objectKey: string,
  idKeyCamel: string,
  idKeyUpper: string,
): { id: string; name: string } {
  const nested = rawTask[objectKey];
  if (nested && typeof nested === 'object') {
    const obj = nested as Record<string, unknown>;
    const id = String(obj['id'] ?? obj['ID'] ?? rawTask[idKeyCamel] ?? rawTask[idKeyUpper] ?? '');
    const name =
      (typeof obj['name'] === 'string' && obj['name'].trim()) ||
      (typeof obj['NAME'] === 'string' && obj['NAME'].trim()) ||
      (id ? `User #${id}` : 'Не вказано');
    return { id, name };
  }

  const fallbackId = String(rawTask[idKeyCamel] ?? rawTask[idKeyUpper] ?? '');
  return {
    id: fallbackId,
    name: fallbackId ? `User #${fallbackId}` : 'Не вказано',
  };
}

function extractUserGroupNames(
  rawTask: Record<string, unknown>,
  idsKey: string,
  dataKey: string,
): string[] {
  const data = rawTask[dataKey];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const names = Object.values(data as Record<string, unknown>)
      .map((item) => {
        if (!item || typeof item !== 'object') {
          return '';
        }
        const rec = item as Record<string, unknown>;
        const name = rec['name'] ?? rec['NAME'];
        const id = rec['id'] ?? rec['ID'];
        return typeof name === 'string' && name.trim() ? name.trim() : id ? `User #${String(id)}` : '';
      })
      .filter(Boolean);
    if (names.length > 0) {
      return names;
    }
  }

  const rawIds = rawTask[idsKey];
  if (!Array.isArray(rawIds)) {
    return [];
  }
  return rawIds
    .map((entry) => {
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const name = rec['name'] ?? rec['NAME'];
        const id = rec['id'] ?? rec['ID'];
        return typeof name === 'string' && name.trim() ? name.trim() : id ? `User #${String(id)}` : '';
      }
      return entry !== null && entry !== undefined ? `User #${String(entry)}` : '';
    })
    .filter(Boolean);
}

function normalizeWebdavFiles(rawValue: unknown): string[] {
  if (!Array.isArray(rawValue)) {
    return [];
  }
  const result: string[] = [];
  for (const item of rawValue) {
    if (typeof item === 'string' || typeof item === 'number') {
      const s = String(item).trim();
      if (s) {
        result.push(s);
      }
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = rec['ATTACHMENT_ID'] ?? rec['attachmentId'] ?? rec['ID'] ?? rec['id'];
      if (id !== undefined && id !== null) {
        result.push(String(id));
      }
    }
  }
  return result;
}

function normalizeTask(rawResult: unknown, fallbackId: number): BitrixTask {
  const container =
    rawResult && typeof rawResult === 'object'
      ? (rawResult as Record<string, unknown>)
      : {};
  const taskObj =
    container['task'] && typeof container['task'] === 'object'
      ? (container['task'] as Record<string, unknown>)
      : container;

  const id = Number(taskObj['id'] ?? taskObj['ID'] ?? fallbackId);
  const parentIdRaw = taskObj['parentId'] ?? taskObj['PARENT_ID'] ?? 0;
  const parentId = Number.isFinite(Number(parentIdRaw)) ? Number(parentIdRaw) : 0;
  const chatIdRaw = taskObj['chatId'] ?? taskObj['CHAT_ID'] ?? 0;
  const chatId = Number.isFinite(Number(chatIdRaw)) ? Number(chatIdRaw) : 0;
  const title = String(taskObj['title'] ?? taskObj['TITLE'] ?? `Задача #${id}`);
  const description = String(taskObj['description'] ?? taskObj['DESCRIPTION'] ?? '');
  const { code: status, label: statusLabel } = formatBitrixStatus(
    taskObj['status'] ?? taskObj['STATUS'],
  );
  const rawDeadline = taskObj['deadline'] ?? taskObj['DEADLINE'];
  const deadline =
    typeof rawDeadline === 'string' && rawDeadline.trim().length > 0 ? rawDeadline.trim() : null;

  const creator = extractUserFromField(taskObj, 'creator', 'createdBy', 'CREATED_BY');
  const responsible = extractUserFromField(
    taskObj,
    'responsible',
    'responsibleId',
    'RESPONSIBLE_ID',
  );
  const accomplices = extractUserGroupNames(taskObj, 'accomplices', 'accomplicesData');
  const auditors = extractUserGroupNames(taskObj, 'auditors', 'auditorsData');
  const ufTaskWebdavFiles = normalizeWebdavFiles(
    taskObj['ufTaskWebdavFiles'] ?? taskObj['UF_TASK_WEBDAV_FILES'],
  );

  return {
    id,
    parentId,
    title,
    description,
    status,
    statusLabel,
    deadline,
    creatorId: creator.id,
    creatorName: creator.name,
    responsibleId: responsible.id,
    responsibleName: responsible.name,
    accomplices,
    auditors,
    chatId,
    ufTaskWebdavFiles,
    raw: taskObj,
  };
}

function normalizeChecklist(rawChecklist: unknown): BitrixChecklistItem[] {
  const list = Array.isArray(rawChecklist)
    ? rawChecklist
    : rawChecklist && typeof rawChecklist === 'object' && Array.isArray((rawChecklist as Record<string, unknown>)['items'])
      ? ((rawChecklist as Record<string, unknown>)['items'] as unknown[])
      : [];

  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => {
      const completeVal = item['IS_COMPLETE'] ?? item['isComplete'] ?? 'N';
      const isComplete =
        completeVal === true ||
        completeVal === 'Y' ||
        completeVal === 'y' ||
        completeVal === 1 ||
        completeVal === '1';
      const sortRaw = Number(item['SORT_INDEX'] ?? item['sortIndex'] ?? idx);
      return {
        id: String(item['ID'] ?? item['id'] ?? idx),
        title: String(item['TITLE'] ?? item['title'] ?? ''),
        isComplete,
        sortIndex: Number.isFinite(sortRaw) ? sortRaw : idx,
        parentId:
          item['PARENT_ID'] !== undefined && item['PARENT_ID'] !== null
            ? String(item['PARENT_ID'])
            : undefined,
      };
    })
    .sort((a, b) => a.sortIndex - b.sortIndex);
}

function normalizeCommentAttachments(rawAttached: unknown, taskId: number): BitrixAttachmentRef[] {
  if (!rawAttached) {
    return [];
  }

  const items: unknown[] = Array.isArray(rawAttached)
    ? rawAttached
    : typeof rawAttached === 'object'
      ? Object.entries(rawAttached as Record<string, unknown>).map(([k, v]) => {
          if (v && typeof v === 'object') {
            return { _key: k, ...(v as Record<string, unknown>) };
          }
          return v ?? k;
        })
      : [];

  const refs: BitrixAttachmentRef[] = [];
  for (const item of items) {
    if (typeof item === 'string' || typeof item === 'number') {
      const attId = String(item).replace(/^n/i, '');
      if (attId) {
        refs.push({
          key: `att_${attId}`,
          attachmentId: attId,
          taskId,
          source: 'comment',
        });
      }
      continue;
    }

    if (!item || typeof item !== 'object') {
      continue;
    }

    const rec = item as Record<string, unknown>;
    const rawAttId =
      rec['ATTACHMENT_ID'] ?? rec['attachmentId'] ?? rec['ID'] ?? rec['id'] ?? rec['_key'];
    const attId =
      rawAttId !== undefined && rawAttId !== null ? String(rawAttId).replace(/^n/i, '') : undefined;
    const fileId =
      rec['FILE_ID'] !== undefined && rec['FILE_ID'] !== null ? String(rec['FILE_ID']) : undefined;
    const name =
      (typeof rec['NAME'] === 'string' && rec['NAME'].trim()) ||
      (typeof rec['name'] === 'string' && rec['name'].trim()) ||
      undefined;
    const rawSize = rec['SIZE'] ?? rec['size'];
    const sizeBytes =
      rawSize !== undefined && rawSize !== null && Number.isFinite(Number(rawSize))
        ? Number(rawSize)
        : undefined;
    const downloadUrl =
      (typeof rec['DOWNLOAD_URL'] === 'string' && rec['DOWNLOAD_URL']) ||
      (typeof rec['downloadUrl'] === 'string' && rec['downloadUrl']) ||
      undefined;

    if (!attId && !downloadUrl) {
      continue;
    }

    refs.push({
      key: attId ? `att_${attId}` : `comment_${taskId}_${name ?? ''}_${downloadUrl ?? ''}`,
      attachmentId: attId,
      fileId,
      taskId,
      source: 'comment',
      name,
      sizeBytes,
      downloadUrl,
    });
  }

  return refs;
}

function normalizeCommentsList(rawList: unknown, taskId: number): BitrixComment[] {
  if (!Array.isArray(rawList)) {
    return [];
  }

  const results: BitrixComment[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = Number(rec['ID'] ?? rec['id']);
    if (!Number.isFinite(id) || id <= 0) {
      continue;
    }
    const authorId = String(rec['AUTHOR_ID'] ?? rec['authorId'] ?? '0');
    const authorName = String(
      rec['AUTHOR_NAME'] ?? rec['authorName'] ?? (authorId === '0' ? 'System' : `User #${authorId}`),
    );
    const postDate = String(rec['POST_DATE'] ?? rec['postDate'] ?? '');
    const postMessage = String(rec['POST_MESSAGE'] ?? rec['postMessage'] ?? '');
    const attachedObjects = normalizeCommentAttachments(
      rec['ATTACHED_OBJECTS'] ?? rec['attachedObjects'],
      taskId,
    );

    results.push({
      id,
      authorId,
      authorName,
      postDate,
      postMessage,
      isSystemNoise: isSystemNoiseMessage(postMessage, authorId),
      attachedObjects,
    });
  }

  return results;
}

export async function fetchSingleTaskNode(
  client: BitrixClient,
  taskId: number,
  options: { includeChat: boolean },
): Promise<ExtractedTaskNode> {
  const { results, errors } = await client.callBatchDetailed({
    task: `tasks.task.get?taskId=${taskId}&select[0]=*&select[1]=UF_*`,
    checklist: `task.checklistitem.getlist?TASKID=${taskId}`,
    comments: `task.commentitem.getlist?TASKID=${taskId}&ORDER[ID]=asc`,
  });

  if (!results['task'] && errors['task']) {
    throw new Error(`Failed to fetch Bitrix task #${taskId}: ${JSON.stringify(errors['task'])}`);
  }

  const task = normalizeTask(results['task'], taskId);
  const checklist = normalizeChecklist(results['checklist']);

  const commentMap = new Map<number, BitrixComment>();
  const firstPageRaw = Array.isArray(results['comments']) ? results['comments'] : [];
  for (const comment of normalizeCommentsList(firstPageRaw, task.id)) {
    commentMap.set(comment.id, comment);
  }

  const rawCommentPages: unknown[] = [firstPageRaw];
  let lastBatchLength = firstPageRaw.length;
  let maxCommentId = Array.from(commentMap.keys()).reduce((m, id) => (id > m ? id : m), 0);

  for (let page = 1; page < MAX_COMMENT_PAGES && lastBatchLength >= COMMENT_PAGE_SIZE; page += 1) {
    const nextPage = await client.call<unknown[]>('task.commentitem.getlist', {
      TASKID: task.id,
      ORDER: { ID: 'asc' },
      FILTER: { '>ID': maxCommentId },
    });

    const pageItems = Array.isArray(nextPage) ? nextPage : [];
    rawCommentPages.push(pageItems);
    lastBatchLength = pageItems.length;
    if (pageItems.length === 0) {
      break;
    }

    let nextMax = maxCommentId;
    for (const comment of normalizeCommentsList(pageItems, task.id)) {
      commentMap.set(comment.id, comment);
      if (comment.id > nextMax) {
        nextMax = comment.id;
      }
    }

    if (nextMax <= maxCommentId) {
      break;
    }
    maxCommentId = nextMax;
  }

  const comments = Array.from(commentMap.values()).sort((a, b) => a.id - b.id);

  let chatMessages: ExtractedTaskNode['chatMessages'] = [];
  let chatFiles: ExtractedTaskNode['chatFiles'] = [];
  let chatUsers: Record<string, string> = {};
  let chatPages: unknown[] = [];
  let chatFetched = false;

  if (options.includeChat && task.chatId > 0) {
    const chat = await fetchTaskChat(client, task.chatId, task.id);
    chatMessages = chat.messages;
    chatFiles = chat.files;
    chatUsers = chat.users;
    chatPages = chat.rawPages;
    chatFetched = true;
  }

  return {
    task,
    checklist,
    comments,
    chatMessages,
    chatFiles,
    chatUsers,
    chatFetched,
    rawPayload: {
      task: results['task'] ?? null,
      checklist: results['checklist'] ?? [],
      comments: rawCommentPages,
      chat: chatPages,
      batchErrors: Object.keys(errors).length > 0 ? errors : undefined,
    },
  };
}

function normalizeRelatedTaskList(rawListResult: unknown): RelatedTaskMeta[] {
  const container =
    rawListResult && typeof rawListResult === 'object'
      ? (rawListResult as Record<string, unknown>)
      : {};
  const list = Array.isArray(rawListResult)
    ? rawListResult
    : Array.isArray(container['tasks'])
      ? (container['tasks'] as unknown[])
      : [];

  const items: RelatedTaskMeta[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const id = Number(rec['id'] ?? rec['ID']);
    if (!Number.isFinite(id) || id <= 0) {
      continue;
    }
    const parentId = Number(rec['parentId'] ?? rec['PARENT_ID'] ?? 0) || 0;
    const title = String(rec['title'] ?? rec['TITLE'] ?? `Задача #${id}`);
    const { code: status, label: statusLabel } = formatBitrixStatus(rec['status'] ?? rec['STATUS']);
    const responsibleObj =
      rec['responsible'] && typeof rec['responsible'] === 'object'
        ? (rec['responsible'] as Record<string, unknown>)
        : null;
    const responsibleId = String(
      responsibleObj?.['id'] ?? rec['responsibleId'] ?? rec['RESPONSIBLE_ID'] ?? '',
    );
    const responsibleName =
      typeof responsibleObj?.['name'] === 'string' && responsibleObj['name'].trim()
        ? responsibleObj['name'].trim()
        : undefined;

    items.push({
      id,
      parentId,
      title,
      status,
      statusLabel,
      responsibleId,
      responsibleName,
    });
  }

  return items;
}

async function resolveMissingResponsibleNames(
  client: BitrixClient,
  items: RelatedTaskMeta[],
  knownUsers: Record<string, string>,
): Promise<void> {
  const missingIds = Array.from(
    new Set(
      items
        .filter((item) => !item.responsibleName && item.responsibleId && item.responsibleId !== '0')
        .map((item) => item.responsibleId),
    ),
  ).filter((id) => !knownUsers[id]);

  if (missingIds.length === 0) {
    for (const item of items) {
      if (!item.responsibleName && item.responsibleId && knownUsers[item.responsibleId]) {
        item.responsibleName = knownUsers[item.responsibleId];
      }
    }
    return;
  }

  try {
    const batchCommands: Record<string, string> = {};
    for (const id of missingIds) {
      batchCommands[`u_${id}`] = `user.get?ID=${encodeURIComponent(id)}`;
    }
    const { results } = await client.callBatchDetailed(batchCommands);
    for (const id of missingIds) {
      const rawUsers = results[`u_${id}`];
      const userObj = Array.isArray(rawUsers) ? rawUsers[0] : null;
      if (userObj && typeof userObj === 'object') {
        const rec = userObj as Record<string, unknown>;
        const fullName = [rec['NAME'], rec['LAST_NAME']]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(' ')
          .trim();
        if (fullName) {
          knownUsers[id] = fullName;
        }
      }
    }
  } catch {
    // Non-fatal: fallback to User #<ID> if user.get scope is absent.
  }

  for (const item of items) {
    if (!item.responsibleName && item.responsibleId && knownUsers[item.responsibleId]) {
      item.responsibleName = knownUsers[item.responsibleId];
    }
  }
}

export async function fetchTaskHierarchy(
  client: BitrixClient,
  targetTaskId: number,
  options: {
    maxParentDepth: number;
    includeParentChats: boolean;
    extraTaskIds: number[];
  },
): Promise<{
  chain: ExtractedTaskNode[];
  relatedNodes: ExtractedTaskNode[];
  siblings: RelatedTaskMeta[];
  subtasks: RelatedTaskMeta[];
}> {
  const visited = new Set<number>();
  const reversedChain: ExtractedTaskNode[] = [];

  const targetNode = await fetchSingleTaskNode(client, targetTaskId, { includeChat: true });
  visited.add(targetNode.task.id);
  reversedChain.push(targetNode);

  let currentParentId = targetNode.task.parentId;
  for (let depth = 0; depth < options.maxParentDepth && currentParentId > 0; depth += 1) {
    if (visited.has(currentParentId)) {
      break;
    }
    const parentNode = await fetchSingleTaskNode(client, currentParentId, {
      includeChat: options.includeParentChats,
    });
    visited.add(parentNode.task.id);
    reversedChain.push(parentNode);
    currentParentId = parentNode.task.parentId;
  }

  const chain = reversedChain.reverse();

  const relatedNodes: ExtractedTaskNode[] = [];
  for (const extraId of options.extraTaskIds) {
    if (visited.has(extraId)) {
      continue;
    }
    visited.add(extraId);
    const extraNode = await fetchSingleTaskNode(client, extraId, {
      includeChat: options.includeParentChats,
    });
    relatedNodes.push(extraNode);
  }

  const metadataCommands: Record<string, string> = {
    subtasks:
      `tasks.task.list?filter[PARENT_ID]=${targetNode.task.id}` +
      '&select[0]=ID&select[1]=TITLE&select[2]=STATUS&select[3]=RESPONSIBLE_ID&select[4]=PARENT_ID',
  };

  if (targetNode.task.parentId > 0) {
    metadataCommands['siblings'] =
      `tasks.task.list?filter[PARENT_ID]=${targetNode.task.parentId}` +
      '&select[0]=ID&select[1]=TITLE&select[2]=STATUS&select[3]=RESPONSIBLE_ID&select[4]=PARENT_ID';
  }

  let siblings: RelatedTaskMeta[] = [];
  let subtasks: RelatedTaskMeta[] = [];

  try {
    const metaResults = await client.callBatch(metadataCommands);
    subtasks = normalizeRelatedTaskList(metaResults['subtasks']).filter(
      (item) => item.id !== targetNode.task.id,
    );
    if (metaResults['siblings']) {
      siblings = normalizeRelatedTaskList(metaResults['siblings']).filter(
        (item) => item.id !== targetNode.task.id,
      );
    }

    const knownUsers: Record<string, string> = {};
    for (const node of [...chain, ...relatedNodes]) {
      if (node.task.creatorId && node.task.creatorName) {
        knownUsers[node.task.creatorId] = node.task.creatorName;
      }
      if (node.task.responsibleId && node.task.responsibleName) {
        knownUsers[node.task.responsibleId] = node.task.responsibleName;
      }
      Object.assign(knownUsers, node.chatUsers);
    }

    await resolveMissingResponsibleNames(client, [...siblings, ...subtasks], knownUsers);
  } catch {
    // Sibling/subtask listing is supplemental; keep extracted hierarchy intact on error.
  }

  return {
    chain,
    relatedNodes,
    siblings,
    subtasks,
  };
}
