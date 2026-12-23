import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BitrixClient } from '../src/bitrix-client.ts';
import {
  offlineReindexTranscripts,
  readPreviousState,
  syncTranscripts,
  writeBundleOutputs,
} from '../src/builder.ts';
import { buildSyncState, computeDelta } from '../src/delta.ts';
import { resolveAndDownloadFiles } from '../src/fetchers/file-fetcher.ts';
import { fetchTaskHierarchy } from '../src/fetchers/task-fetcher.ts';
import type { ExtractedBundle } from '../src/types.ts';

function createMockBitrixFetch(options: { includeExtraCommentOn300?: boolean } = {}) {
  const rootChatPage1 = Array.from({ length: 50 }, (_, idx) => ({
    id: 1000 - idx,
    author_id: idx % 2 === 0 ? 1 : 2,
    date: '2026-12-15T10:00:00+02:00',
    text: `Root chat message #${1000 - idx}`,
  }));

  const rootChatPage2 = [
    {
      id: 949,
      author_id: 1,
      date: '2026-12-15T09:00:00+02:00',
      text: '[B]Earliest Root Requirement[/B]: support multi-currency.',
    },
    {
      id: 950,
      author_id: 2,
      date: '2026-12-15T09:05:00+02:00',
      text: 'Confirmed by [USER=1]PM[/USER].',
    },
    {
      id: 948,
      author_id: 1,
      date: '2026-12-15T09:06:00+02:00',
      text: '',
      params: { FILE_ID: [88] },
    },
  ];

  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = String(input);

    if (urlStr.includes('/download/spec.pdf')) {
      return new Response(Buffer.from('%PDF-1.4 fake pdf'), { status: 200 });
    }
    if (urlStr.includes('/download/diagram.png')) {
      return new Response(Buffer.from('PNG_BYTES'), { status: 200 });
    }
    if (urlStr.includes('/download/clip.mp4')) {
      return new Response(Buffer.from('MP4_BYTES_SHORT'), { status: 200 });
    }

    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (urlStr.endsWith('/batch.json')) {
      const cmd = body['cmd'] as Record<string, string>;
      const result: Record<string, unknown> = {};
      const result_error: Record<string, unknown> = {};

      for (const [key, query] of Object.entries(cmd)) {
        if (query.startsWith('tasks.task.get?taskId=300')) {
          result[key] = {
            task: {
              id: '300',
              parentId: '200',
              title: 'My Backend Subtask',
              description: '[B]Subtask[/B] details with [DISK FILE ID=n7010 width=600 height=600]',
              status: '3',
              deadline: '2026-12-22',
              creator: { id: '2', name: 'Lead Dev' },
              responsible: { id: '3', name: 'Riky' },
              accomplices: [],
              auditors: [],
              chatId: '0',
              ufTaskWebdavFiles: ['n701'],
            },
          };
        } else if (query.startsWith('tasks.task.get?taskId=200')) {
          result[key] = {
            task: {
              id: '200',
              parentId: '100',
              title: 'Backend Parent Spec',
              description: 'Backend [URL=https://api.test]API[/URL] contract',
              status: '3',
              deadline: null,
              creator: { id: '1', name: 'PM' },
              responsible: { id: '2', name: 'Lead Dev' },
              accomplicesData: { '3': { id: '3', name: 'Riky' } },
              auditors: [],
              chatId: '20',
              ufTaskWebdavFiles: [],
            },
          };
        } else if (query.startsWith('tasks.task.get?taskId=100')) {
          result[key] = {
            task: {
              id: '100',
              parentId: '0',
              title: 'Root Epic',
              description: 'Epic level vision [DISK FILE ID=n999 width=565 height=600]',
              status: '2',
              deadline: null,
              creator: { id: '1', name: 'PM' },
              responsible: { id: '1', name: 'PM' },
              accomplices: [],
              auditors: [],
              chatId: '10',
              ufTaskWebdavFiles: ['999'],
            },
          };
        } else if (query.startsWith('task.checklistitem.getlist?TASKID=300')) {
          result[key] = [
            { ID: '1', TITLE: 'Create migration', IS_COMPLETE: 'Y', SORT_INDEX: '1' },
            { ID: '2', TITLE: 'Expose endpoint', IS_COMPLETE: 'N', SORT_INDEX: '2' },
          ];
        } else if (query.startsWith('task.checklistitem.getlist')) {
          result[key] = [];
        } else if (query.startsWith('task.commentitem.getlist?TASKID=300')) {
          const comments = [
            {
              ID: '50',
              AUTHOR_ID: '2',
              AUTHOR_NAME: 'Lead Dev',
              POST_DATE: '2026-12-16 10:00',
              POST_MESSAGE: 'Check [B]permissions[/B]',
              ATTACHED_OBJECTS: {
                '702': {
                  ATTACHMENT_ID: '702',
                  NAME: 'archive.zip',
                  SIZE: '500',
                  DOWNLOAD_URL: '/download/archive.zip',
                },
                '703': {
                  ATTACHMENT_ID: '703',
                  NAME: 'huge.json',
                  SIZE: String(10 * 1024 * 1024),
                  DOWNLOAD_URL: '/download/huge.json',
                },
              },
            },
          ];
          if (options.includeExtraCommentOn300) {
            comments.push({
              ID: '51',
              AUTHOR_ID: '1',
              AUTHOR_NAME: 'PM',
              POST_DATE: '2026-12-16 18:00',
              POST_MESSAGE: 'New comment: also log audit event',
              ATTACHED_OBJECTS: {} as any,
            });
          }
          result[key] = comments;
        } else if (query.startsWith('task.commentitem.getlist')) {
          result[key] = [];
        } else if (query.startsWith('tasks.task.list?filter[PARENT_ID]=200')) {
          result[key] = {
            tasks: [
              { id: '300', parentId: '200', title: 'My Backend Subtask', status: '3', responsibleId: '3' },
              { id: '201', parentId: '200', title: 'Frontend Integration', status: '2', responsibleId: '4' },
            ],
          };
        } else if (query.startsWith('tasks.task.list?filter[PARENT_ID]=300')) {
          result[key] = {
            tasks: [
              { id: '301', parentId: '300', title: 'QA Subtask', status: '1', responsibleId: '5' },
            ],
          };
        } else if (query.startsWith('user.get?ID=4')) {
          result[key] = [{ ID: '4', NAME: 'Anna', LAST_NAME: 'Front' }];
        } else if (query.startsWith('user.get?ID=5')) {
          result[key] = [{ ID: '5', NAME: 'Oleh', LAST_NAME: 'QA' }];
        } else if (query.startsWith('disk.attachedObject.get?id=701')) {
          result[key] = {
            ID: '701',
            OBJECT_ID: '7010',
            NAME: 'spec.pdf',
            SIZE: '15',
            DOWNLOAD_URL: '/download/spec.pdf',
          };
        } else if (query.startsWith('disk.attachedObject.get?id=999')) {
          result[key] = {
            ID: '999',
            OBJECT_ID: '9990',
            NAME: 'demo.mp4',
            SIZE: String(5 * 1024 * 1024),
            DOWNLOAD_URL: '/download/demo.mp4',
          };
        } else if (query.startsWith('disk.file.get?id=88')) {
          result[key] = {
            ID: '88',
            NAME: 'diagram.png',
            SIZE: '9',
            DOWNLOAD_URL: '/download/diagram.png',
          };
        } else if (query.startsWith('disk.file.get?id=89')) {
          result[key] = {
            ID: '89',
            NAME: 'clip.mp4',
            SIZE: '15',
            DOWNLOAD_URL: '/download/clip.mp4',
          };
        }
      }

      return new Response(
        JSON.stringify({
          result: { result, result_error },
        }),
        { status: 200 },
      );
    }

    if (urlStr.endsWith('/im.dialog.messages.get.json')) {
      const dialogId = String(body['DIALOG_ID']);
      const lastId = body['LAST_ID'] as number | undefined;

      if (dialogId === 'chat10') {
        const messages = lastId === undefined ? rootChatPage1 : rootChatPage2;
        return new Response(
          JSON.stringify({
            result: {
              messages,
              users: [
                { id: 1, name: 'PM' },
                { id: 2, name: 'Lead Dev' },
              ],
              files: [
                {
                  id: 88,
                  name: 'diagram.png',
                  size: 9,
                  urlDownload:
                    'https://mock.bitrix24.com/bitrix/services/main/ajax.php?action=disk.api.file.download&fileId=88',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (dialogId === 'chat20') {
        return new Response(
          JSON.stringify({
            result: {
              messages: [
                {
                  id: 200,
                  author_id: 2,
                  date: '2026-12-16T09:30:00+02:00',
                  text: 'Use idempotent consumer',
                },
                {
                  id: 201,
                  author_id: 2,
                  date: '2026-12-16T09:35:00+02:00',
                  text: 'Short bug screencast',
                  params: { FILE_ID: [89] },
                },
              ],
              users: { '2': { id: 2, name: 'Lead Dev' } },
              files: [
                {
                  id: 89,
                  name: 'clip.mp4',
                  size: 15,
                  urlDownload:
                    'https://mock.bitrix24.com/bitrix/services/main/ajax.php?action=disk.api.file.download&fileId=89',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
    }

    return new Response(JSON.stringify({ error: 'NOT_HANDLED', urlStr }), { status: 404 });
  };
}

test('extracts 3-level hierarchy, paginates chat, filters files, preserves manual files on re-sync', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'b24-test-'));
  const taskDir = path.join(tmpDir, '300');
  const transcriptsDir = path.join(taskDir, 'transcripts');
  const webhookUrl = 'https://mock.bitrix24.com/rest/1/secret_token/';

  try {
    // Pre-create manual transcript and existing spec-summary.md / plan.md
    await mkdir(transcriptsDir, { recursive: true });
    await writeFile(path.join(transcriptsDir, 'call.md'), '# Meeting notes\nKeep existing behavior.\n');
    await writeFile(path.join(taskDir, 'spec-summary.md'), '# Existing Spec Summary\n');
    await writeFile(path.join(taskDir, 'plan.md'), '# Existing Plan\n');

    const runSync = async (includeExtraComment: boolean): Promise<void> => {
      const client = new BitrixClient({
        webhookUrl,
        minIntervalMs: 0,
        baseRetryDelayMs: 0,
        fetchImpl: createMockBitrixFetch({ includeExtraCommentOn300: includeExtraComment }),
      });

      const hierarchy = await fetchTaskHierarchy(client, 300, {
        maxParentDepth: 3,
        includeParentChats: true,
        extraTaskIds: [],
      });

      const allNodes = [...hierarchy.chain, ...hierarchy.relatedNodes];
      const files = await resolveAndDownloadFiles(client, allNodes, path.join(taskDir, 'files'), 1, 2);
      const transcripts = await syncTranscripts(transcriptsDir, []);
      const bundle: ExtractedBundle = {
        targetTaskId: 300,
        syncedAt: includeExtraComment ? '2026-12-16T18:05:00.000Z' : '2026-12-16T12:00:00.000Z',
        chain: hierarchy.chain,
        relatedNodes: hierarchy.relatedNodes,
        siblings: hierarchy.siblings,
        subtasks: hierarchy.subtasks,
        downloadedFiles: files.downloaded,
        skippedFiles: files.skipped,
      };

      const prevState = await readPreviousState(taskDir);
      const delta = computeDelta(
        prevState,
        bundle,
        transcripts.map((t) => t.name),
      );
      const nextState = buildSyncState(
        bundle,
        transcripts.map((t) => t.name),
      );
      await writeBundleOutputs(
        taskDir,
        bundle,
        delta,
        nextState,
        transcripts,
        files.fileLinkMap,
        webhookUrl,
        files.skippedFileMap,
      );
    };

    // First sync
    await runSync(false);

    const context1 = await readFile(path.join(taskDir, 'context.md'), 'utf8');
    const raw1 = await readFile(path.join(taskDir, 'raw.json'), 'utf8');

    // Chain order: Root (100) -> Backend Parent (200) -> Current (300)
    const idx100 = context1.indexOf('## [Коренева задача] Задача #100: Root Epic');
    const idx200 = context1.indexOf('## [Батьківська задача (рівень 1)] Задача #200: Backend Parent Spec');
    const idx300 = context1.indexOf('## [Цільова задача] Задача #300: My Backend Subtask');
    assert.ok(idx100 !== -1 && idx200 !== -1 && idx300 !== -1);
    assert.ok(idx100 < idx200 && idx200 < idx300);

    // Siblings & subtasks
    assert.match(context1, /#201 \| Frontend Integration .* Anna Front/);
    assert.match(context1, /#301 \| QA Subtask .* Oleh QA/);

    // Paginated root chat (52 messages) + chatId=0 handled cleanly
    assert.match(context1, /Earliest Root Requirement/);
    assert.match(context1, /Confirmed by @PM/);
    assert.match(context1, /chatId = 0/);

    // Files downloaded & skipped + short/large video handling + context attribution rendered
    assert.match(context1, /\[t300_spec\.pdf\]\(files\/t300_spec\.pdf\)/);
    assert.match(context1, /files\/t300_spec\.pdf.*задача #300, Опис задачі/);
    assert.match(context1, /files\/t100_diagram\.png.*задача #100, msg #948 \(PM\)/);
    assert.match(context1, /files\/t200_clip\.mp4.*задача #200, msg #201 \(Lead Dev\)/);
    assert.match(context1, /> Вкладення: \[t100_diagram\.png\]\(files\/t100_diagram\.png\)/);
    assert.match(context1, /> Вкладення: \[t200_clip\.mp4\]\(files\/t200_clip\.mp4\)/);
    assert.equal(context1.includes('_Порожнє повідомлення_'), false);
    assert.match(context1, /~~archive\.zip~~.*blocked_binary_or_archive.*задача #300, comment #50 \(Lead Dev\)/);
    assert.match(context1, /~~huge\.json~~.*exceeds_max_size/);
    assert.match(context1, /~~demo\.mp4~~.*exceeds_max_video_size.*задача #100, Опис задачі/);
    assert.match(context1, /\[demo\.mp4 — пропущено: exceeds_max_video_size\]/);

    // Transcripts indexed & NO raw BBCode
    assert.match(context1, /transcripts\/call\.md/);
    assert.equal(/\[\/?(?:B|URL|USER|DISK FILE)/i.test(context1), false);
    assert.equal(raw1.includes('secret_token'), false);

    // Second sync with new comment
    await runSync(true);

    const deltaMd = await readFile(path.join(taskDir, 'delta.md'), 'utf8');
    assert.match(deltaMd, /New comment: also log audit event/);

    // Pre-existing manual files survived untouched
    assert.equal(
      await readFile(path.join(transcriptsDir, 'call.md'), 'utf8'),
      '# Meeting notes\nKeep existing behavior.\n',
    );
    assert.equal(
      await readFile(path.join(taskDir, 'spec-summary.md'), 'utf8'),
      '# Existing Spec Summary\n',
    );
    assert.equal(
      await readFile(path.join(taskDir, 'plan.md'), 'utf8'),
      '# Existing Plan\n',
    );

    // Offline reindex with extra transcript file
    const extraTranscript = path.join(tmpDir, 'video_part2.txt');
    await writeFile(extraTranscript, 'Video transcript part 2');
    const reindex = await offlineReindexTranscripts(taskDir, [extraTranscript]);
    assert.equal(reindex.contextUpdated, true);
    assert.equal(reindex.stateUpdated, true);

    const contextAfterReindex = await readFile(path.join(taskDir, 'context.md'), 'utf8');
    assert.match(contextAfterReindex, /transcripts\/video_part2\.txt/);
    const stateAfterReindex = await readPreviousState(taskDir);
    assert.deepEqual(stateAfterReindex?.transcriptFiles, ['call.md', 'video_part2.txt']);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
