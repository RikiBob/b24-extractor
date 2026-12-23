import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BitrixClient } from './bitrix-client.ts';
import {
  offlineReindexTranscripts,
  readPreviousState,
  syncTranscripts,
  writeBundleOutputs,
} from './builder.ts';
import {
  formatHelpText,
  parseCliArgs,
  parseTaskId,
  redactSecrets,
  resolveEnvConfig,
} from './config.ts';
import { buildSyncState, computeDelta } from './delta.ts';
import { resolveAndDownloadFiles } from './fetchers/file-fetcher.ts';
import { fetchTaskHierarchy } from './fetchers/task-fetcher.ts';
import type { ExtractedBundle } from './types.ts';

function getToolRootDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), '..');
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${formatHelpText()}\n`);
    return;
  }

  const targetTaskId = parseTaskId(options.targetInput);
  const toolRootDir = getToolRootDir();
  const envConfig = resolveEnvConfig(options, toolRootDir);
  const taskDir = path.join(envConfig.tasksDir, String(targetTaskId));

  if (options.offlineReindex) {
    const reindexResult = await offlineReindexTranscripts(taskDir, options.addTranscripts);
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: 'offline-reindex',
          taskId: targetTaskId,
          taskDir,
          contextUpdated: reindexResult.contextUpdated,
          stateUpdated: reindexResult.stateUpdated,
          transcripts: reindexResult.transcripts.map((t) => t.name),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (!envConfig.webhookUrl) {
    process.stderr.write(
      `Error: BITRIX_WEBHOOK_URL is not configured.\n` +
        `Copy ${path.join(toolRootDir, '.env.example')} to ${path.join(toolRootDir, '.env')} and set BITRIX_WEBHOOK_URL.\n`,
    );
    process.exitCode = 2;
    return;
  }

  const client = new BitrixClient({
    webhookUrl: envConfig.webhookUrl,
  });

  const hierarchy = await fetchTaskHierarchy(client, targetTaskId, {
    maxParentDepth: envConfig.maxParentDepth,
    includeParentChats: !options.noParentChat,
    extraTaskIds: options.includeTaskIds,
  });

  const allNodes = [...hierarchy.chain, ...hierarchy.relatedNodes];
  const filesDir = path.join(taskDir, 'files');
  const fileResults = await resolveAndDownloadFiles(
    client,
    allNodes,
    filesDir,
    envConfig.maxFileSizeMb,
    envConfig.maxVideoSizeMb,
  );

  const transcriptsDir = path.join(taskDir, 'transcripts');
  const transcripts = await syncTranscripts(transcriptsDir, options.addTranscripts);
  const transcriptNames = transcripts.map((t) => t.name);

  const syncedAt = new Date().toISOString();
  const bundle: ExtractedBundle = {
    targetTaskId,
    syncedAt,
    chain: hierarchy.chain,
    relatedNodes: hierarchy.relatedNodes,
    siblings: hierarchy.siblings,
    subtasks: hierarchy.subtasks,
    downloadedFiles: fileResults.downloaded,
    skippedFiles: fileResults.skipped,
  };

  const prevState = await readPreviousState(taskDir);
  const delta = computeDelta(prevState, bundle, transcriptNames);
  const nextState = buildSyncState(bundle, transcriptNames);

  await writeBundleOutputs(
    taskDir,
    bundle,
    delta,
    nextState,
    transcripts,
    fileResults.fileLinkMap,
    envConfig.webhookUrl,
    fileResults.skippedFileMap,
  );

  const newComments = delta.taskDeltas.reduce((acc, item) => acc + item.newComments.length, 0);
  const newChatMessages = delta.taskDeltas.reduce(
    (acc, item) => acc + item.newChatMessages.length,
    0,
  );

  process.stdout.write(
    `${JSON.stringify(
      {
        taskId: targetTaskId,
        chain: hierarchy.chain.map((n) => n.task.id),
        relatedTaskIds: hierarchy.relatedNodes.map((n) => n.task.id),
        taskDir,
        isFirstSync: delta.isFirstSync,
        hasChanges: delta.hasChanges,
        newComments,
        newChatMessages,
        downloadedFiles: fileResults.downloaded.length,
        skippedFiles: fileResults.skipped.length,
        transcripts: transcriptNames,
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${redactSecrets(message, process.env['BITRIX_WEBHOOK_URL'])}\n`);
  process.exitCode = 1;
});
