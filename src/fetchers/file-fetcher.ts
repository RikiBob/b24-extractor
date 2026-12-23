import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BitrixClient } from '../bitrix-client.ts';
import type {
  BitrixAttachmentRef,
  DownloadedFileRecord,
  ExtractedTaskNode,
  SkipReason,
  SkippedFileRecord,
} from '../types.ts';

export const ALLOWED_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp4',
  '.mov',
  '.webm',
]);

export const BLOCKED_BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.avi',
  '.mkv',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.exe',
  '.msi',
  '.dmg',
  '.deb',
  '.rpm',
  '.bin',
  '.iso',
  '.apk',
]);

function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName.trim() || 'attachment');
  const cleaned = base.replace(/[^A-Za-z0-9._\-\u0400-\u04FF]+/g, '_').replace(/^_+/, '');
  return cleaned || 'attachment';
}

function getUniqueFilePath(
  filesDir: string,
  taskId: number,
  originalName: string,
  usedNames: Set<string>,
): { absPath: string; relPath: string } {
  const safeBase = sanitizeFilename(originalName);
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;

  let candidateName = `t${taskId}_${stem}${ext}`;
  let counter = 2;
  while (usedNames.has(candidateName.toLowerCase())) {
    candidateName = `t${taskId}_${stem}_${counter}${ext}`;
    counter += 1;
  }

  usedNames.add(candidateName.toLowerCase());
  return {
    absPath: path.join(filesDir, candidateName),
    relPath: `files/${candidateName}`,
  };
}

function registerLinkIds(
  fileLinkMap: Map<string, string>,
  ref: BitrixAttachmentRef,
  relPath: string,
): void {
  if (ref.attachmentId) {
    const cleanId = ref.attachmentId.replace(/^n/i, '');
    fileLinkMap.set(cleanId, relPath);
    fileLinkMap.set(`n${cleanId}`, relPath);
  }
  if (ref.fileId) {
    const cleanFileId = ref.fileId.replace(/^n/i, '');
    fileLinkMap.set(cleanFileId, relPath);
    fileLinkMap.set(`n${cleanFileId}`, relPath);
  }
}

function registerSkippedIds(
  skippedFileMap: Map<string, string>,
  ref: BitrixAttachmentRef,
  label: string,
): void {
  if (ref.attachmentId) {
    const cleanId = ref.attachmentId.replace(/^n/i, '');
    skippedFileMap.set(cleanId, label);
    skippedFileMap.set(`n${cleanId}`, label);
  }
  if (ref.fileId) {
    const cleanFileId = ref.fileId.replace(/^n/i, '');
    skippedFileMap.set(cleanFileId, label);
    skippedFileMap.set(`n${cleanFileId}`, label);
  }
}

function mergeContextRefs(existing?: string, incoming?: string): string | undefined {
  if (!incoming) {
    return existing;
  }
  if (!existing) {
    return incoming;
  }
  const parts = new Set([
    ...existing.split(', ').map((p) => p.trim()).filter(Boolean),
    ...incoming.split(', ').map((p) => p.trim()).filter(Boolean),
  ]);
  return Array.from(parts).join(', ');
}

function isBrowserSessionDownloadUrl(url?: string): boolean {
  if (!url) {
    return false;
  }
  return /\/bitrix\/services\/main\/ajax\.php/i.test(url);
}

export async function resolveAndDownloadFiles(
  client: BitrixClient,
  nodes: ExtractedTaskNode[],
  filesDir: string,
  maxFileSizeMb: number,
  maxVideoSizeMb: number = maxFileSizeMb,
): Promise<{
  downloaded: DownloadedFileRecord[];
  skipped: SkippedFileRecord[];
  fileLinkMap: Map<string, string>;
  skippedFileMap: Map<string, string>;
}> {
  const refMap = new Map<string, BitrixAttachmentRef>();

  const upsertRef = (ref: BitrixAttachmentRef): void => {
    const canonicalKey = ref.attachmentId
      ? `att_${ref.attachmentId.replace(/^n/i, '')}`
      : ref.fileId
        ? `chat_${ref.taskId}_${ref.fileId}`
        : ref.key;

    const existing = refMap.get(canonicalKey);
    if (!existing) {
      refMap.set(canonicalKey, {
        ...ref,
        key: canonicalKey,
        attachmentId: ref.attachmentId ? ref.attachmentId.replace(/^n/i, '') : undefined,
      });
      return;
    }

    if (!existing.downloadUrl && ref.downloadUrl) {
      existing.downloadUrl = ref.downloadUrl;
    }
    if (!existing.name && ref.name) {
      existing.name = ref.name;
    }
    if (existing.sizeBytes === undefined && ref.sizeBytes !== undefined) {
      existing.sizeBytes = ref.sizeBytes;
    }
    existing.contextRef = mergeContextRefs(existing.contextRef, ref.contextRef);
  };

  for (const node of nodes) {
    for (const rawFileId of node.task.ufTaskWebdavFiles) {
      const cleanId = rawFileId.replace(/^n/i, '').trim();
      if (!cleanId) {
        continue;
      }
      upsertRef({
        key: `att_${cleanId}`,
        attachmentId: cleanId,
        taskId: node.task.id,
        source: 'description',
        contextRef: 'Опис задачі',
      });
    }

    for (const comment of node.comments) {
      const commentContext = `comment #${comment.id} (${comment.authorName})`;
      for (const attRef of comment.attachedObjects) {
        upsertRef({
          ...attRef,
          contextRef: commentContext,
        });
      }
    }

    const chatFileMsgMap = new Map<string, string[]>();
    for (const msg of node.chatMessages) {
      for (const fid of msg.fileIds ?? []) {
        const cleanFid = fid.replace(/^n/i, '').trim();
        if (!cleanFid) {
          continue;
        }
        const list = chatFileMsgMap.get(cleanFid) ?? [];
        list.push(`msg #${msg.id} (${msg.authorName})`);
        chatFileMsgMap.set(cleanFid, list);
      }
    }

    for (const chatFile of node.chatFiles) {
      const cleanFid = chatFile.fileId ? chatFile.fileId.replace(/^n/i, '').trim() : '';
      const msgRefs = cleanFid ? chatFileMsgMap.get(cleanFid) : undefined;
      const contextRef =
        msgRefs && msgRefs.length > 0 ? msgRefs.join(', ') : 'Чат задачі';
      upsertRef({
        ...chatFile,
        contextRef,
      });
    }
  }

  const refsToResolve = Array.from(refMap.values()).filter(
    (ref) => ref.attachmentId && (!ref.downloadUrl || !ref.name),
  );

  if (refsToResolve.length > 0) {
    const commands: Record<string, string> = {};
    for (const ref of refsToResolve) {
      commands[ref.key] = `disk.attachedObject.get?id=${encodeURIComponent(ref.attachmentId!)}`;
    }

    const { results } = await client.callBatchDetailed(commands);
    for (const ref of refsToResolve) {
      const rawObj = results[ref.key];
      if (!rawObj || typeof rawObj !== 'object') {
        continue;
      }
      const rec = rawObj as Record<string, unknown>;
      const resolvedObjectId = rec['OBJECT_ID'] ?? rec['objectId'];
      const resolvedName =
        (typeof rec['NAME'] === 'string' && rec['NAME'].trim()) ||
        (typeof rec['name'] === 'string' && rec['name'].trim()) ||
        undefined;
      const rawSize = rec['SIZE'] ?? rec['size'];
      const resolvedSize =
        rawSize !== undefined && rawSize !== null && Number.isFinite(Number(rawSize))
          ? Number(rawSize)
          : undefined;
      const resolvedUrl =
        (typeof rec['DOWNLOAD_URL'] === 'string' && rec['DOWNLOAD_URL']) ||
        (typeof rec['downloadUrl'] === 'string' && rec['downloadUrl']) ||
        undefined;

      if (resolvedObjectId !== undefined && resolvedObjectId !== null) {
        ref.fileId = String(resolvedObjectId).replace(/^n/i, '');
      }
      if (resolvedName) {
        ref.name = resolvedName;
      }
      if (resolvedSize !== undefined) {
        ref.sizeBytes = resolvedSize;
      }
      if (resolvedUrl) {
        ref.downloadUrl = resolvedUrl;
      }
    }
  }

  // Resolve webhook-authenticated DOWNLOAD_URL for chat disk files (im.dialog.messages.get returns cookie-gated ajax.php URLs).
  const maxBytes = maxFileSizeMb * 1024 * 1024;
  const maxVideoBytes = maxVideoSizeMb * 1024 * 1024;
  const diskFilesToResolve = Array.from(refMap.values()).filter((ref) => {
    if (!ref.fileId || ref.attachmentId) {
      return false;
    }
    const ext = path.extname(ref.name ?? '').toLowerCase();
    if (ext && BLOCKED_BINARY_EXTENSIONS.has(ext)) {
      return false;
    }
    const isVideo = ALLOWED_VIDEO_EXTENSIONS.has(ext);
    const effectiveLimit = isVideo ? maxVideoBytes : maxBytes;
    if (ref.sizeBytes !== undefined && ref.sizeBytes > effectiveLimit) {
      return false;
    }
    return !ref.downloadUrl || isBrowserSessionDownloadUrl(ref.downloadUrl);
  });

  if (diskFilesToResolve.length > 0) {
    const fileCommands: Record<string, string> = {};
    for (const ref of diskFilesToResolve) {
      fileCommands[ref.key] = `disk.file.get?id=${encodeURIComponent(ref.fileId!)}`;
    }
    try {
      const { results } = await client.callBatchDetailed(fileCommands);
      for (const ref of diskFilesToResolve) {
        const rawObj = results[ref.key];
        if (!rawObj || typeof rawObj !== 'object') {
          continue;
        }
        const rec = rawObj as Record<string, unknown>;
        const resolvedUrl =
          (typeof rec['DOWNLOAD_URL'] === 'string' && rec['DOWNLOAD_URL']) ||
          (typeof rec['downloadUrl'] === 'string' && rec['downloadUrl']) ||
          undefined;
        const resolvedName =
          (typeof rec['NAME'] === 'string' && rec['NAME'].trim()) ||
          (typeof rec['name'] === 'string' && rec['name'].trim()) ||
          undefined;
        const rawSize = rec['SIZE'] ?? rec['size'];
        const resolvedSize =
          rawSize !== undefined && rawSize !== null && Number.isFinite(Number(rawSize))
            ? Number(rawSize)
            : undefined;

        if (resolvedUrl) {
          ref.downloadUrl = resolvedUrl;
        }
        if (resolvedName && !ref.name) {
          ref.name = resolvedName;
        }
        if (resolvedSize !== undefined && ref.sizeBytes === undefined) {
          ref.sizeBytes = resolvedSize;
        }
      }
    } catch {
      // Non-fatal fallback: keep original URL if disk.file.get is unavailable.
    }
  }

  await mkdir(filesDir, { recursive: true });

  const usedNames = new Set<string>();
  const downloaded: DownloadedFileRecord[] = [];
  const skipped: SkippedFileRecord[] = [];
  const fileLinkMap = new Map<string, string>();
  const skippedFileMap = new Map<string, string>();

  const recordSkip = (
    ref: BitrixAttachmentRef,
    displayName: string,
    reason: SkipReason,
    sizeBytes?: number,
    detail?: string,
  ): void => {
    skipped.push({
      key: ref.key,
      attachmentId: ref.attachmentId,
      fileId: ref.fileId,
      taskId: ref.taskId,
      source: ref.source,
      contextRef: ref.contextRef,
      name: displayName,
      sizeBytes,
      reason,
      detail,
    });
    registerSkippedIds(skippedFileMap, ref, `${displayName} — пропущено: ${reason}`);
  };

  for (const ref of refMap.values()) {
    const displayName =
      ref.name ??
      (ref.attachmentId ? `attachment_${ref.attachmentId}` : `file_${ref.fileId ?? ref.key}`);
    const ext = path.extname(displayName).toLowerCase();

    if (ext && BLOCKED_BINARY_EXTENSIONS.has(ext)) {
      recordSkip(
        ref,
        displayName,
        'blocked_binary_or_archive',
        ref.sizeBytes,
        `Extension ${ext} is excluded`,
      );
      continue;
    }

    const isVideo = ALLOWED_VIDEO_EXTENSIONS.has(ext);
    const effectiveLimit = isVideo ? maxVideoBytes : maxBytes;
    const sizeLimitReason: SkipReason = isVideo ? 'exceeds_max_video_size' : 'exceeds_max_size';
    const sizeLimitDetail = isVideo
      ? `Exceeds MAX_VIDEO_SIZE_MB (${maxVideoSizeMb} MB)`
      : `Exceeds MAX_FILE_SIZE_MB (${maxFileSizeMb} MB)`;

    if (ref.sizeBytes !== undefined && ref.sizeBytes > effectiveLimit) {
      recordSkip(ref, displayName, sizeLimitReason, ref.sizeBytes, sizeLimitDetail);
      continue;
    }

    if (!ref.downloadUrl) {
      recordSkip(ref, displayName, 'missing_download_url', ref.sizeBytes);
      continue;
    }

    try {
      const content = await client.downloadBinary(ref.downloadUrl);
      if (content.length > effectiveLimit) {
        recordSkip(
          ref,
          displayName,
          sizeLimitReason,
          content.length,
          `Downloaded size ${sizeLimitDetail.toLowerCase()}`,
        );
        continue;
      }

      const { absPath, relPath } = getUniqueFilePath(filesDir, ref.taskId, displayName, usedNames);
      await writeFile(absPath, content);

      downloaded.push({
        key: ref.key,
        attachmentId: ref.attachmentId,
        fileId: ref.fileId,
        taskId: ref.taskId,
        source: ref.source,
        contextRef: ref.contextRef,
        originalName: displayName,
        localRelPath: relPath,
        sizeBytes: content.length,
      });

      registerLinkIds(fileLinkMap, ref, relPath);
    } catch (err) {
      recordSkip(
        ref,
        displayName,
        'download_error',
        ref.sizeBytes,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return {
    downloaded,
    skipped,
    fileLinkMap,
    skippedFileMap,
  };
}
