import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './config.ts';
import { getNodeRoleLabel } from './delta.ts';
import { bbCodeToMarkdown } from './normalizer.ts';
import type {
  DeltaReport,
  ExtractedBundle,
  ExtractedTaskNode,
  SyncStateFile,
  TranscriptFileInfo,
} from './types.ts';

const TRANSCRIPTS_START_MARKER = '<!-- B24_TRANSCRIPTS_START -->';
const TRANSCRIPTS_END_MARKER = '<!-- B24_TRANSCRIPTS_END -->';

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) {
    return 'unknown size';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export async function readPreviousState(taskDir: string): Promise<SyncStateFile | null> {
  const statePath = path.join(taskDir, 'state.json');
  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw) as SyncStateFile;
    if (parsed && parsed.version === 1 && parsed.tasks) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function syncTranscripts(
  transcriptsDir: string,
  addPaths: string[],
): Promise<TranscriptFileInfo[]> {
  await mkdir(transcriptsDir, { recursive: true });

  for (const srcPath of addPaths) {
    const resolvedSrc = path.resolve(srcPath);
    const info = await stat(resolvedSrc).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(`Transcript file not found: ${srcPath}`);
    }

    const baseName = path.basename(resolvedSrc);
    const ext = path.extname(baseName);
    const stem = ext ? baseName.slice(0, -ext.length) : baseName;

    let destPath = path.join(transcriptsDir, baseName);
    if (path.resolve(destPath) !== resolvedSrc) {
      let counter = 2;
      while (true) {
        const exists = await stat(destPath)
          .then(() => true)
          .catch(() => false);
        if (!exists) {
          break;
        }
        destPath = path.join(transcriptsDir, `${stem}_${counter}${ext}`);
        counter += 1;
      }
      await copyFile(resolvedSrc, destPath);
    }
  }

  const entries = await readdir(transcriptsDir, { withFileTypes: true });
  const files: TranscriptFileInfo[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const fullPath = path.join(transcriptsDir, entry.name);
    const fileStat = await stat(fullPath);
    files.push({
      name: entry.name,
      sizeBytes: fileStat.size,
    });
  }

  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export function renderTranscriptsSection(transcripts: TranscriptFileInfo[]): string {
  const lines: string[] = [
    '## Транскрипції відео та додаткові нотатки',
    TRANSCRIPTS_START_MARKER,
  ];

  if (transcripts.length === 0) {
    lines.push('_Додаткових транскрипцій у `transcripts/` немає._');
  } else {
    for (const item of transcripts) {
      lines.push(`- [transcripts/${item.name}](transcripts/${item.name}) (${formatBytes(item.sizeBytes)})`);
    }
  }

  lines.push(TRANSCRIPTS_END_MARKER);
  return lines.join('\n');
}

function renderTaskNodeSection(
  node: ExtractedTaskNode,
  roleLabel: string,
  fileLinkMap: Map<string, string>,
  skippedFileMap?: Map<string, string>,
): string {
  const t = node.task;
  const lines: string[] = [];

  lines.push(`## [${roleLabel}] Задача #${t.id}: ${t.title}`);
  lines.push('');
  lines.push('### Метадані');
  lines.push(`- **Статус:** ${t.statusLabel} | **Дедлайн:** ${t.deadline ?? 'Не вказано'}`);
  lines.push(`- **Постановник:** ${t.creatorName} | **Відповідальний:** ${t.responsibleName}`);
  lines.push(
    `- **Співвиконавці:** ${t.accomplices.length > 0 ? t.accomplices.join(', ') : 'Немає'} | **Спостерігачі:** ${t.auditors.length > 0 ? t.auditors.join(', ') : 'Немає'}`,
  );
  lines.push(
    `- **Parent ID:** ${t.parentId > 0 ? `#${t.parentId}` : 'Коренева'} | **Chat ID:** ${t.chatId > 0 ? t.chatId : 'Немає'}`,
  );
  lines.push('');

  lines.push('### Опис задачі');
  const normalizedDesc = bbCodeToMarkdown(t.description, fileLinkMap, skippedFileMap);
  lines.push(normalizedDesc || '_Опис відсутній._');
  lines.push('');

  lines.push('### Чекліст');
  if (node.checklist.length === 0) {
    lines.push('_Чекліст порожній._');
  } else {
    for (const item of node.checklist) {
      const box = item.isComplete ? 'x' : ' ';
      lines.push(`- [${box}] ${bbCodeToMarkdown(item.title, fileLinkMap, skippedFileMap)}`);
    }
  }
  lines.push('');

  lines.push('### Коментарі в картці задачі');
  const humanComments = node.comments.filter((c) => !c.isSystemNoise);
  const systemComments = node.comments.filter((c) => c.isSystemNoise);

  if (humanComments.length === 0) {
    lines.push('_Коментарі учасників відсутні._');
  } else {
    for (const c of humanComments) {
      lines.push(`#### [${c.postDate || 'без дати'}] ${c.authorName} (comment #${c.id})`);
      const body = bbCodeToMarkdown(c.postMessage, fileLinkMap, skippedFileMap);
      lines.push(body || '_Порожній коментар_');
      if (c.attachedObjects.length > 0) {
        const links = c.attachedObjects
          .map((att) => {
            const rel = att.attachmentId ? fileLinkMap.get(att.attachmentId) : undefined;
            if (rel) {
              return `[${att.name ?? rel}](${rel})`;
            }
            const skipped = att.attachmentId ? skippedFileMap?.get(att.attachmentId) : undefined;
            return skipped
              ? `[${skipped}]`
              : `${att.name ?? `Attachment #${att.attachmentId ?? att.key}`}`;
          })
          .join(', ');
        lines.push(`> Вкладення: ${links}`);
      }
      lines.push('');
    }
  }

  if (systemComments.length > 0) {
    lines.push(`<details><summary>Системні повідомлення в коментарях (${systemComments.length})</summary>`);
    lines.push('');
    for (const sc of systemComments) {
      lines.push(
        `- [${sc.postDate}] ${sc.authorName}: ${bbCodeToMarkdown(sc.postMessage, fileLinkMap, skippedFileMap)}`,
      );
    }
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  lines.push('### Історія чату задачі');
  if (t.chatId <= 0) {
    lines.push('_Привʼязаний чат у задачі відсутній (`chatId = 0`)._');
  } else if (!node.chatFetched) {
    lines.push('_Історію чату цього рівня пропущено прапором `--no-parent-chat`._');
  } else {
    const humanChat = node.chatMessages.filter((m) => !m.isSystemNoise);
    const systemChat = node.chatMessages.filter((m) => m.isSystemNoise);

    if (humanChat.length === 0) {
      lines.push('_Повідомлення учасників у чаті відсутні._');
    } else {
      const chatFileNames = new Map<string, string>();
      for (const cf of node.chatFiles) {
        if (cf.fileId && cf.name) {
          chatFileNames.set(cf.fileId, cf.name);
        }
      }

      for (const m of humanChat) {
        lines.push(`#### [${m.date || 'без дати'}] ${m.authorName} (msg #${m.id})`);
        const body = bbCodeToMarkdown(m.text, fileLinkMap, skippedFileMap);
        const fileIds = m.fileIds ?? [];
        if (body) {
          lines.push(body);
        }
        if (fileIds.length > 0) {
          const links = fileIds
            .map((fid) => {
              const rel = fileLinkMap.get(fid);
              if (rel) {
                const label = rel.split('/').pop() ?? rel;
                return `[${label}](${rel})`;
              }
              const skipped = skippedFileMap?.get(fid);
              if (skipped) {
                return `[${skipped}]`;
              }
              const knownName = chatFileNames.get(fid);
              return knownName ? `${knownName} (пропущено)` : `File #${fid}`;
            })
            .join(', ');
          lines.push(`> Вкладення: ${links}`);
        }
        if (!body && fileIds.length === 0) {
          lines.push('_Порожнє повідомлення_');
        }
        lines.push('');
      }
    }

    if (systemChat.length > 0) {
      lines.push(`<details><summary>Системні повідомлення в чаті (${systemChat.length})</summary>`);
      lines.push('');
      for (const sm of systemChat) {
        lines.push(
          `- [${sm.date}] ${sm.authorName}: ${bbCodeToMarkdown(sm.text, fileLinkMap, skippedFileMap)}`,
        );
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function renderContextMarkdown(
  bundle: ExtractedBundle,
  transcripts: TranscriptFileInfo[],
  fileLinkMap: Map<string, string>,
  skippedFileMap?: Map<string, string>,
): string {
  const targetNode = bundle.chain[bundle.chain.length - 1];
  const targetTitle = targetNode?.task.title ?? `Задача #${bundle.targetTaskId}`;

  const lines: string[] = [
    `# Задача #${bundle.targetTaskId}: ${targetTitle}`,
    '',
    `- **Синхронізовано:** \`${bundle.syncedAt}\``,
    `- **Глибина ланцюжка:** ${bundle.chain.length} рівн.`,
    '',
    '> **Правило пріоритету джерел правди (Source of Truth):**',
    '> Пізніші явні рішення в коментарях, чатах задач та транскрипціях відео перекривають початковий опис.',
    '> За замовчуванням базовим ТЗ для беку є опис задачі на бек (або батьківської задачі), якщо пізніші обговорення не змінили вимоги.',
    '',
    '## Ієрархія контексту',
    '',
    '| Рівень | ID | Назва | Статус | Відповідальний | Коментарі | Повідомлень чату |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const node of [...bundle.chain, ...bundle.relatedNodes]) {
    const role = getNodeRoleLabel(node, bundle.chain);
    const chatCount = node.chatFetched
      ? String(node.chatMessages.filter((m) => !m.isSystemNoise).length)
      : node.task.chatId > 0
        ? 'пропущено'
        : '0';
    const commentCount = String(node.comments.filter((c) => !c.isSystemNoise).length);
    lines.push(
      `| ${escapeTableCell(role)} | #${node.task.id} | ${escapeTableCell(node.task.title)} | ${escapeTableCell(node.task.statusLabel)} | ${escapeTableCell(node.task.responsibleName)} | ${commentCount} | ${chatCount} |`,
    );
  }
  lines.push('');

  if (bundle.siblings.length > 0 || bundle.subtasks.length > 0) {
    lines.push('## Паралельні та дочірні задачі (метадані)');
    lines.push('');
    lines.push('| Звʼязок | ID | Назва | Статус | Відповідальний |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const s of bundle.siblings) {
      lines.push(
        `| Паралельна (sibling) | #${s.id} | ${escapeTableCell(s.title)} | ${escapeTableCell(s.statusLabel)} | ${escapeTableCell(s.responsibleName ?? (s.responsibleId ? `User #${s.responsibleId}` : 'Не вказано'))} |`,
      );
    }
    for (const sub of bundle.subtasks) {
      lines.push(
        `| Підзадача | #${sub.id} | ${escapeTableCell(sub.title)} | ${escapeTableCell(sub.statusLabel)} | ${escapeTableCell(sub.responsibleName ?? (sub.responsibleId ? `User #${sub.responsibleId}` : 'Не вказано'))} |`,
      );
    }
    lines.push('');
  }

  lines.push(renderTranscriptsSection(transcripts));
  lines.push('');

  lines.push('## Вкладені файли');
  lines.push('');
  if (bundle.downloadedFiles.length === 0 && bundle.skippedFiles.length === 0) {
    lines.push('_Вкладення відсутні._');
  } else {
    for (const f of bundle.downloadedFiles) {
      lines.push(
        `- [${f.localRelPath}](${f.localRelPath}) (${formatBytes(f.sizeBytes)}) — задача #${f.taskId}, ${f.contextRef ?? f.source}`,
      );
    }
    for (const s of bundle.skippedFiles) {
      lines.push(
        `- ~~${s.name}~~ (${formatBytes(s.sizeBytes)}) — **пропущено** (${s.reason}${s.detail ? `: ${s.detail}` : ''}), задача #${s.taskId}${s.contextRef ? `, ${s.contextRef}` : ''}`,
      );
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const node of bundle.chain) {
    const role = getNodeRoleLabel(node, bundle.chain);
    lines.push(renderTaskNodeSection(node, role, fileLinkMap, skippedFileMap));
    lines.push('---');
    lines.push('');
  }

  for (const relNode of bundle.relatedNodes) {
    lines.push(
      renderTaskNodeSection(
        relNode,
        'Додаткова повʼязана задача',
        fileLinkMap,
        skippedFileMap,
      ),
    );
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export function renderDeltaMarkdown(
  delta: DeltaReport,
  fileLinkMap: Map<string, string>,
  skippedFileMap?: Map<string, string>,
): string {
  const lines: string[] = [
    '# Звіт змін (Delta)',
    '',
    `- **Попередня синхронізація:** \`${delta.previousSyncedAt ?? 'відсутня'}\``,
    `- **Поточна синхронізація:** \`${delta.currentSyncedAt}\``,
    `- **Наявність змін:** \`${delta.hasChanges}\``,
    '',
  ];

  if (!delta.hasChanges) {
    lines.push('Змін з моменту останньої синхронізації не виявлено.');
    lines.push('');
    return lines.join('\n');
  }

  if (delta.newTranscriptFiles.length > 0) {
    lines.push('## Нові транскрипції відео / нотатки');
    for (const name of delta.newTranscriptFiles) {
      lines.push(`- [transcripts/${name}](transcripts/${name})`);
    }
    lines.push('');
  }

  for (const td of delta.taskDeltas) {
    lines.push(`## [${td.roleLabel}] Задача #${td.taskId}: ${td.title}`);
    lines.push('');

    if (td.isNewTaskInContext) {
      lines.push('- Додана нова задача у ланцюжок або повʼязаний контекст.');
    }

    for (const mc of td.metadataChanges) {
      lines.push(`- **${mc.field}:** \`${mc.before}\` -> \`${mc.after}\``);
    }

    if (td.descriptionChanged) {
      lines.push('- **Опис задачі змінено:**');
      lines.push(`  - Було (превʼю): ${td.previousDescriptionPreview ?? ''}`);
      lines.push(`  - Стало (превʼю): ${td.currentDescriptionPreview ?? ''}`);
    }

    if (td.checklistChanged) {
      lines.push('- **Чекліст оновлено** (перевір актуальний список у `context.md`).');
    }

    if (td.newComments.length > 0) {
      lines.push('');
      lines.push(`### Нові коментарі (${td.newComments.length})`);
      for (const c of td.newComments) {
        lines.push(`#### [${c.postDate}] ${c.authorName} (comment #${c.id})`);
        lines.push(bbCodeToMarkdown(c.postMessage, fileLinkMap, skippedFileMap));
        lines.push('');
      }
    }

    if (td.newChatMessages.length > 0) {
      lines.push('');
      lines.push(`### Нові повідомлення в чаті (${td.newChatMessages.length})`);
      for (const m of td.newChatMessages) {
        lines.push(`#### [${m.date}] ${m.authorName} (msg #${m.id})`);
        const body = bbCodeToMarkdown(m.text, fileLinkMap, skippedFileMap);
        const fileIds = m.fileIds ?? [];
        if (body) {
          lines.push(body);
        }
        if (fileIds.length > 0) {
          const links = fileIds
            .map((fid) => {
              const rel = fileLinkMap.get(fid);
              if (rel) {
                return `[${rel.split('/').pop() ?? rel}](${rel})`;
              }
              const skipped = skippedFileMap?.get(fid);
              return skipped ? `[${skipped}]` : `File #${fid}`;
            })
            .join(', ');
          lines.push(`> Вкладення: ${links}`);
        }
        if (!body && fileIds.length === 0) {
          lines.push('_Порожнє повідомлення_');
        }
        lines.push('');
      }
    }

    if (td.newDownloadedFiles.length > 0 || td.newSkippedFiles.length > 0) {
      lines.push('');
      lines.push('### Нові файли');
      for (const f of td.newDownloadedFiles) {
        lines.push(`- [${f.localRelPath}](${f.localRelPath}) (${formatBytes(f.sizeBytes)})`);
      }
      for (const s of td.newSkippedFiles) {
        lines.push(`- ~~${s.name}~~ — пропущено (${s.reason})`);
      }
    }

    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export async function writeBundleOutputs(
  taskDir: string,
  bundle: ExtractedBundle,
  delta: DeltaReport,
  nextState: SyncStateFile,
  transcripts: TranscriptFileInfo[],
  fileLinkMap: Map<string, string>,
  webhookUrl?: string,
  skippedFileMap?: Map<string, string>,
): Promise<void> {
  await mkdir(taskDir, { recursive: true });

  const contextMd = renderContextMarkdown(bundle, transcripts, fileLinkMap, skippedFileMap);
  await writeFile(path.join(taskDir, 'context.md'), contextMd, 'utf8');

  const stateJson = `${JSON.stringify(nextState, null, 2)}\n`;
  await writeFile(path.join(taskDir, 'state.json'), stateJson, 'utf8');

  const rawDump = {
    targetTaskId: bundle.targetTaskId,
    syncedAt: bundle.syncedAt,
    chain: bundle.chain.map((n) => n.rawPayload),
    relatedNodes: bundle.relatedNodes.map((n) => n.rawPayload),
    siblings: bundle.siblings,
    subtasks: bundle.subtasks,
    downloadedFiles: bundle.downloadedFiles,
    skippedFiles: bundle.skippedFiles,
  };
  const sanitizedRaw = `${redactSecrets(JSON.stringify(rawDump, null, 2), webhookUrl)}\n`;
  await writeFile(path.join(taskDir, 'raw.json'), sanitizedRaw, 'utf8');

  if (!delta.isFirstSync) {
    const deltaMd = renderDeltaMarkdown(delta, fileLinkMap, skippedFileMap);
    await writeFile(path.join(taskDir, 'delta.md'), deltaMd, 'utf8');
  }
}

export async function offlineReindexTranscripts(
  taskDir: string,
  addTranscripts: string[],
): Promise<{
  transcripts: TranscriptFileInfo[];
  contextUpdated: boolean;
  stateUpdated: boolean;
}> {
  await mkdir(taskDir, { recursive: true });
  const transcriptsDir = path.join(taskDir, 'transcripts');
  const transcripts = await syncTranscripts(transcriptsDir, addTranscripts);
  const newSection = renderTranscriptsSection(transcripts);

  let contextUpdated = false;
  const contextPath = path.join(taskDir, 'context.md');
  try {
    const existingContext = await readFile(contextPath, 'utf8');
    const startIdx = existingContext.indexOf(TRANSCRIPTS_START_MARKER);
    const endIdx = existingContext.indexOf(TRANSCRIPTS_END_MARKER);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const headingIdx = existingContext.lastIndexOf('## Транскрипції', startIdx);
      const replaceStart = headingIdx !== -1 ? headingIdx : startIdx;
      const replaceEnd = endIdx + TRANSCRIPTS_END_MARKER.length;
      const updated =
        existingContext.slice(0, replaceStart) +
        newSection +
        existingContext.slice(replaceEnd);
      await writeFile(contextPath, updated, 'utf8');
      contextUpdated = true;
    }
  } catch {
    contextUpdated = false;
  }

  let stateUpdated = false;
  const statePath = path.join(taskDir, 'state.json');
  const prevState = await readPreviousState(taskDir);
  if (prevState) {
    prevState.transcriptFiles = transcripts.map((t) => t.name).sort();
    await writeFile(statePath, `${JSON.stringify(prevState, null, 2)}\n`, 'utf8');
    stateUpdated = true;
  }

  return {
    transcripts,
    contextUpdated,
    stateUpdated,
  };
}
