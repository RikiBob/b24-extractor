export interface CliOptions {
  targetInput: string;
  depth?: number;
  noParentChat: boolean;
  includeTaskIds: number[];
  addTranscripts: string[];
  outDir?: string;
  offlineReindex: boolean;
  help: boolean;
}

export interface EnvConfig {
  webhookUrl: string;
  maxFileSizeMb: number;
  maxVideoSizeMb: number;
  maxParentDepth: number;
  tasksDir: string;
}

export interface BitrixTask {
  id: number;
  parentId: number;
  title: string;
  description: string;
  status: string;
  statusLabel: string;
  deadline: string | null;
  creatorId: string;
  creatorName: string;
  responsibleId: string;
  responsibleName: string;
  accomplices: string[];
  auditors: string[];
  chatId: number;
  ufTaskWebdavFiles: string[];
  raw: Record<string, unknown>;
}

export interface BitrixChecklistItem {
  id: string;
  title: string;
  isComplete: boolean;
  sortIndex: number;
  parentId?: string;
}

export type AttachmentSource = 'description' | 'comment' | 'chat';

export interface BitrixAttachmentRef {
  key: string;
  attachmentId?: string;
  fileId?: string;
  taskId: number;
  source: AttachmentSource;
  contextRef?: string;
  name?: string;
  sizeBytes?: number;
  downloadUrl?: string;
}

export interface BitrixComment {
  id: number;
  authorId: string;
  authorName: string;
  postDate: string;
  postMessage: string;
  isSystemNoise: boolean;
  attachedObjects: BitrixAttachmentRef[];
}

export interface BitrixChatMessage {
  id: number;
  authorId: string;
  authorName: string;
  date: string;
  text: string;
  isSystemNoise: boolean;
  fileIds: string[];
}

export type SkipReason =
  | 'blocked_binary_or_archive'
  | 'exceeds_max_size'
  | 'exceeds_max_video_size'
  | 'missing_download_url'
  | 'download_error';

export interface DownloadedFileRecord {
  key: string;
  attachmentId?: string;
  fileId?: string;
  taskId: number;
  source: AttachmentSource;
  contextRef?: string;
  originalName: string;
  localRelPath: string;
  sizeBytes: number;
}

export interface SkippedFileRecord {
  key: string;
  attachmentId?: string;
  fileId?: string;
  taskId: number;
  source: AttachmentSource;
  contextRef?: string;
  name: string;
  sizeBytes?: number;
  reason: SkipReason;
  detail?: string;
}

export interface RelatedTaskMeta {
  id: number;
  parentId: number;
  title: string;
  status: string;
  statusLabel: string;
  responsibleId: string;
  responsibleName?: string;
}

export interface ExtractedTaskNode {
  task: BitrixTask;
  checklist: BitrixChecklistItem[];
  comments: BitrixComment[];
  chatMessages: BitrixChatMessage[];
  chatFiles: BitrixAttachmentRef[];
  chatUsers: Record<string, string>;
  chatFetched: boolean;
  rawPayload: Record<string, unknown>;
}

export interface ExtractedBundle {
  targetTaskId: number;
  syncedAt: string;
  chain: ExtractedTaskNode[];
  relatedNodes: ExtractedTaskNode[];
  siblings: RelatedTaskMeta[];
  subtasks: RelatedTaskMeta[];
  downloadedFiles: DownloadedFileRecord[];
  skippedFiles: SkippedFileRecord[];
}

export interface TaskSnapshotState {
  taskId: number;
  title: string;
  status: string;
  deadline: string | null;
  descriptionHash: string;
  descriptionPreview: string;
  checklistHash: string;
  lastCommentId: number;
  lastChatMessageId: number;
  fileKeys: string[];
}

export interface SyncStateFile {
  version: 1;
  targetTaskId: number;
  syncedAt: string;
  tasks: Record<string, TaskSnapshotState>;
  transcriptFiles: string[];
}

export interface MetadataChange {
  field: string;
  before: string;
  after: string;
}

export interface TaskDeltaItem {
  taskId: number;
  title: string;
  roleLabel: string;
  isNewTaskInContext: boolean;
  metadataChanges: MetadataChange[];
  descriptionChanged: boolean;
  previousDescriptionPreview?: string;
  currentDescriptionPreview?: string;
  checklistChanged: boolean;
  newComments: BitrixComment[];
  newChatMessages: BitrixChatMessage[];
  newDownloadedFiles: DownloadedFileRecord[];
  newSkippedFiles: SkippedFileRecord[];
}

export interface DeltaReport {
  isFirstSync: boolean;
  hasChanges: boolean;
  previousSyncedAt: string | null;
  currentSyncedAt: string;
  taskDeltas: TaskDeltaItem[];
  newTranscriptFiles: string[];
}

export interface TranscriptFileInfo {
  name: string;
  sizeBytes: number;
}
