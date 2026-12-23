import { createHash } from 'node:crypto';
import type {
  DeltaReport,
  ExtractedBundle,
  ExtractedTaskNode,
  MetadataChange,
  SyncStateFile,
  TaskDeltaItem,
  TaskSnapshotState,
} from './types.ts';

export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function hashChecklist(node: ExtractedTaskNode): string {
  const canonical = node.checklist.map((item) => ({
    id: item.id,
    title: item.title,
    isComplete: item.isComplete,
  }));
  return sha256(JSON.stringify(canonical));
}

function buildDescriptionPreview(description: string): string {
  const compact = description.replace(/\s+/g, ' ').trim();
  if (compact.length <= 240) {
    return compact;
  }
  return `${compact.slice(0, 237)}...`;
}

export function getNodeRoleLabel(
  node: ExtractedTaskNode,
  chain: ExtractedTaskNode[],
): string {
  const idx = chain.findIndex((item) => item.task.id === node.task.id);
  if (idx === -1) {
    return 'Додаткова повʼязана задача';
  }
  if (chain.length === 1) {
    return 'Цільова задача';
  }
  if (idx === chain.length - 1) {
    return 'Цільова задача';
  }
  if (idx === 0) {
    return 'Коренева задача';
  }
  return `Батьківська задача (рівень ${idx})`;
}

export function buildSyncState(
  bundle: ExtractedBundle,
  transcriptFiles: string[],
): SyncStateFile {
  const tasks: Record<string, TaskSnapshotState> = {};
  const allNodes = [...bundle.chain, ...bundle.relatedNodes];

  for (const node of allNodes) {
    const taskId = node.task.id;
    const maxCommentId = node.comments.reduce((max, item) => (item.id > max ? item.id : max), 0);
    const maxChatMessageId = node.chatMessages.reduce(
      (max, item) => (item.id > max ? item.id : max),
      0,
    );

    const fileKeys = Array.from(
      new Set([
        ...bundle.downloadedFiles.filter((f) => f.taskId === taskId).map((f) => f.key),
        ...bundle.skippedFiles.filter((f) => f.taskId === taskId).map((f) => f.key),
      ]),
    ).sort();

    tasks[String(taskId)] = {
      taskId,
      title: node.task.title,
      status: node.task.statusLabel,
      deadline: node.task.deadline,
      descriptionHash: sha256(node.task.description),
      descriptionPreview: buildDescriptionPreview(node.task.description),
      checklistHash: hashChecklist(node),
      lastCommentId: maxCommentId,
      lastChatMessageId: maxChatMessageId,
      fileKeys,
    };
  }

  return {
    version: 1,
    targetTaskId: bundle.targetTaskId,
    syncedAt: bundle.syncedAt,
    tasks,
    transcriptFiles: [...transcriptFiles].sort(),
  };
}

export function computeDelta(
  prevState: SyncStateFile | null,
  bundle: ExtractedBundle,
  transcriptFiles: string[],
): DeltaReport {
  if (!prevState) {
    return {
      isFirstSync: true,
      hasChanges: false,
      previousSyncedAt: null,
      currentSyncedAt: bundle.syncedAt,
      taskDeltas: [],
      newTranscriptFiles: [],
    };
  }

  const allNodes = [...bundle.chain, ...bundle.relatedNodes];
  const taskDeltas: TaskDeltaItem[] = [];

  for (const node of allNodes) {
    const taskId = node.task.id;
    const prev = prevState.tasks[String(taskId)];
    const roleLabel = getNodeRoleLabel(node, bundle.chain);

    const taskDownloaded = bundle.downloadedFiles.filter((f) => f.taskId === taskId);
    const taskSkipped = bundle.skippedFiles.filter((f) => f.taskId === taskId);

    if (!prev) {
      taskDeltas.push({
        taskId,
        title: node.task.title,
        roleLabel,
        isNewTaskInContext: true,
        metadataChanges: [],
        descriptionChanged: false,
        checklistChanged: false,
        newComments: node.comments.filter((c) => !c.isSystemNoise),
        newChatMessages: node.chatMessages.filter((m) => !m.isSystemNoise),
        newDownloadedFiles: taskDownloaded,
        newSkippedFiles: taskSkipped,
      });
      continue;
    }

    const metadataChanges: MetadataChange[] = [];
    if (prev.title !== node.task.title) {
      metadataChanges.push({ field: 'Назва', before: prev.title, after: node.task.title });
    }
    if (prev.status !== node.task.statusLabel) {
      metadataChanges.push({
        field: 'Статус',
        before: prev.status,
        after: node.task.statusLabel,
      });
    }
    const prevDeadline = prev.deadline ?? 'Не вказано';
    const nextDeadline = node.task.deadline ?? 'Не вказано';
    if (prevDeadline !== nextDeadline) {
      metadataChanges.push({ field: 'Дедлайн', before: prevDeadline, after: nextDeadline });
    }

    const currentDescHash = sha256(node.task.description);
    const descriptionChanged = prev.descriptionHash !== currentDescHash;
    const checklistChanged = prev.checklistHash !== hashChecklist(node);

    const newComments = node.comments.filter(
      (c) => c.id > prev.lastCommentId && !c.isSystemNoise,
    );
    const newChatMessages = node.chatMessages.filter(
      (m) => m.id > prev.lastChatMessageId && !m.isSystemNoise,
    );

    const prevKeys = new Set(prev.fileKeys);
    const newDownloadedFiles = taskDownloaded.filter((f) => !prevKeys.has(f.key));
    const newSkippedFiles = taskSkipped.filter((f) => !prevKeys.has(f.key));

    const hasTaskDelta =
      metadataChanges.length > 0 ||
      descriptionChanged ||
      checklistChanged ||
      newComments.length > 0 ||
      newChatMessages.length > 0 ||
      newDownloadedFiles.length > 0 ||
      newSkippedFiles.length > 0;

    if (hasTaskDelta) {
      taskDeltas.push({
        taskId,
        title: node.task.title,
        roleLabel,
        isNewTaskInContext: false,
        metadataChanges,
        descriptionChanged,
        previousDescriptionPreview: descriptionChanged ? prev.descriptionPreview : undefined,
        currentDescriptionPreview: descriptionChanged
          ? buildDescriptionPreview(node.task.description)
          : undefined,
        checklistChanged,
        newComments,
        newChatMessages,
        newDownloadedFiles,
        newSkippedFiles,
      });
    }
  }

  const prevTranscripts = new Set(prevState.transcriptFiles ?? []);
  const newTranscriptFiles = transcriptFiles
    .filter((name) => !prevTranscripts.has(name))
    .sort();

  const hasChanges = taskDeltas.length > 0 || newTranscriptFiles.length > 0;

  return {
    isFirstSync: false,
    hasChanges,
    previousSyncedAt: prevState.syncedAt,
    currentSyncedAt: bundle.syncedAt,
    taskDeltas,
    newTranscriptFiles,
  };
}
