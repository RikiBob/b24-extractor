import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSyncState, computeDelta } from '../src/delta.ts';
import type { ExtractedBundle, ExtractedTaskNode } from '../src/types.ts';

function makeNode(overrides: {
  id?: number;
  title?: string;
  description?: string;
  statusLabel?: string;
  comments?: ExtractedTaskNode['comments'];
  chatMessages?: ExtractedTaskNode['chatMessages'];
  checklist?: ExtractedTaskNode['checklist'];
}): ExtractedTaskNode {
  const id = overrides.id ?? 300;
  return {
    task: {
      id,
      parentId: 200,
      title: overrides.title ?? 'Implement billing webhook',
      description: overrides.description ?? 'Initial spec',
      status: '3',
      statusLabel: overrides.statusLabel ?? 'Виконується (3)',
      deadline: '2026-12-20T18:00:00+02:00',
      creatorId: '1',
      creatorName: 'PM',
      responsibleId: '2',
      responsibleName: 'Riky',
      accomplices: [],
      auditors: [],
      chatId: 55,
      ufTaskWebdavFiles: [],
      raw: {},
    },
    checklist: overrides.checklist ?? [
      { id: '1', title: 'Add DTO', isComplete: false, sortIndex: 1 },
    ],
    comments: overrides.comments ?? [
      {
        id: 10,
        authorId: '1',
        authorName: 'PM',
        postDate: '2026-12-16 10:00',
        postMessage: 'Start work',
        isSystemNoise: false,
        attachedObjects: [],
      },
    ],
    chatMessages: overrides.chatMessages ?? [
      {
        id: 100,
        authorId: '1',
        authorName: 'PM',
        date: '2026-12-16 11:00',
        text: 'Initial chat note',
        isSystemNoise: false,
        fileIds: [],
      },
    ],
    chatFiles: [],
    chatUsers: {},
    chatFetched: true,
    rawPayload: {},
  };
}

function makeBundle(node: ExtractedTaskNode, syncedAt: string): ExtractedBundle {
  return {
    targetTaskId: node.task.id,
    syncedAt,
    chain: [node],
    relatedNodes: [],
    siblings: [],
    subtasks: [],
    downloadedFiles: [],
    skippedFiles: [],
  };
}

test('computeDelta handles first sync, no-op sync, and multi-field updates accurately', () => {
  const initialBundle = makeBundle(makeNode({}), '2026-12-16T12:00:00.000Z');

  const firstDelta = computeDelta(null, initialBundle, ['call_1.md']);
  assert.equal(firstDelta.isFirstSync, true);
  assert.equal(firstDelta.hasChanges, false);

  const savedState = buildSyncState(initialBundle, ['call_1.md']);

  const unchangedBundle = makeBundle(makeNode({}), '2026-12-16T13:00:00.000Z');
  const noopDelta = computeDelta(savedState, unchangedBundle, ['call_1.md']);
  assert.equal(noopDelta.isFirstSync, false);
  assert.equal(noopDelta.hasChanges, false);
  assert.equal(noopDelta.taskDeltas.length, 0);

  const updatedNode = makeNode({
    description: 'Updated spec with idempotency key requirement',
    comments: [
      ...initialBundle.chain[0]!.comments,
      {
        id: 11,
        authorId: '1',
        authorName: 'PM',
        postDate: '2026-12-16 14:00',
        postMessage: 'Крайний срок изменен',
        isSystemNoise: true,
        attachedObjects: [],
      },
      {
        id: 12,
        authorId: '1',
        authorName: 'PM',
        postDate: '2026-12-16 14:05',
        postMessage: 'Please return 202 Accepted instead of 200',
        isSystemNoise: false,
        attachedObjects: [],
      },
    ],
    chatMessages: [
      ...initialBundle.chain[0]!.chatMessages,
      {
        id: 101,
        authorId: '3',
        authorName: 'Frontend',
        date: '2026-12-16 14:10',
        text: 'We also need retryAfterSeconds in response',
        isSystemNoise: false,
        fileIds: [],
      },
    ],
  });

  const updatedBundle = makeBundle(updatedNode, '2026-12-16T14:15:00.000Z');
  const delta = computeDelta(savedState, updatedBundle, ['call_1.md', 'call_2.md']);

  assert.equal(delta.isFirstSync, false);
  assert.equal(delta.hasChanges, true);
  assert.deepEqual(delta.newTranscriptFiles, ['call_2.md']);
  assert.equal(delta.taskDeltas.length, 1);

  const td = delta.taskDeltas[0]!;
  assert.equal(td.descriptionChanged, true);
  assert.equal(td.newComments.length, 1);
  assert.equal(td.newComments[0]!.id, 12);
  assert.equal(td.newChatMessages.length, 1);
  assert.equal(td.newChatMessages[0]!.id, 101);
});
