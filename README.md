# Bitrix24 Task Context Extractor (`b24-extractor`)

Read-only CLI tool for extracting Bitrix24 task hierarchies, chats, checklists, attachments, and sync deltas into `~/.gemini/tasks/<ID>/`.

## Setup

1. Copy `.env.example` to `.env` in the repository root.
2. Set `BITRIX_WEBHOOK_URL` to a Bitrix24 incoming webhook with `task`, `im`, and `disk` read permissions.
3. Optional limits in `.env`: `MAX_FILE_SIZE_MB` (default `25`), `MAX_VIDEO_SIZE_MB` (default `25` MB for `.mp4`, `.mov`, `.webm` screencasts).
4. Keep `.env` untracked.

## Usage

```bash
./bin/b24-extract <taskId|url> [options]
```

### Options

- `--depth <n>`: Maximum ancestor levels to fetch (default: `3`).
- `--no-parent-chat`: Skip chat history on parent and root tasks.
- `--include <id1,id2>`: Fetch extra related task IDs alongside the parent chain.
- `--add-transcript <path>`: Copy a transcript file into `transcripts/` (repeatable).
- `--out-dir <path>`: Override the root output directory (default: `~/.gemini/tasks`).
- `--offline-reindex`: Copy new transcripts and rebuild the transcript index in `context.md` offline.
- `--help`, `-h`: Show usage help.

## Read-Only Guarantee

This tool uses a strict REST method allowlist (`tasks.task.get`, `tasks.task.list`, `task.checklistitem.getlist`, `task.commentitem.getlist`, `im.dialog.messages.get`, `disk.attachedObject.get`, `user.get`, `batch`). It blocks all state-changing calls at runtime.

## Tests

```bash
/usr/bin/node --test test/*.test.ts
```
