import assert from 'node:assert/strict';
import test from 'node:test';
import { bbCodeToMarkdown, isSystemNoiseMessage } from '../src/normalizer.ts';

test('converts Bitrix24 BBCode tags, mentions, and file embeds into clean Markdown', () => {
  const fileLinkMap = new Map<string, string>([
    ['99', 'files/t10_spec.pdf'],
    ['n99', 'files/t10_spec.pdf'],
  ]);

  const skippedFileMap = new Map<string, string>([
    ['216452', '0810.mp4 — пропущено: exceeds_max_video_size'],
    ['n216452', '0810.mp4 — пропущено: exceeds_max_video_size'],
  ]);

  const raw = [
    '[B]Важливо[/B] перевірити [I]контракт[/I] та [S]старий[/S] запит.',
    'Посилання: [URL=https://example.com/docs]Документація[/URL]',
    'Автор: [USER=42]Іван[/USER]',
    'Файл: [DISK FILE ID=n99 width=600 height=400]',
    'Відео: [DISK FILE ID=n216452 width=565 height=600]',
    '[LIST][*]Перший пункт[*]Другий пункт[/LIST]',
    '[QUOTE]Цитата з обговорення[/QUOTE]',
    '[CODE]const ok = [B]literal[/B];[/CODE]',
  ].join('\n');

  const md = bbCodeToMarkdown(raw, fileLinkMap, skippedFileMap);
  const mdWithoutCode = md.replace(/```[\s\S]*?```/g, '');

  assert.match(md, /\*\*Важливо\*\*/);
  assert.match(md, /\*контракт\*/);
  assert.match(md, /~~старий~~/);
  assert.match(md, /\[Документація\]\(https:\/\/example\.com\/docs\)/);
  assert.match(md, /@Іван/);
  assert.match(md, /\[t10_spec\.pdf\]\(files\/t10_spec\.pdf\)/);
  assert.match(md, /\[0810\.mp4 — пропущено: exceeds_max_video_size\]/);
  assert.match(md, /- Перший пункт/);
  assert.match(md, /- Другий пункт/);
  assert.match(md, /> Цитата з обговорення/);
  assert.match(md, /```\nconst ok = \[B\]literal\[\/B\];\n```/);
  assert.equal(/\[\/?(?:B|I|S|URL|USER|LIST|QUOTE|CODE|DISK FILE)/i.test(mdWithoutCode), false);
});

test('distinguishes Bitrix24 system noise messages from human discussion', () => {
  assert.equal(isSystemNoiseMessage('Крайний срок изменен на 20.12.2026', '5'), true);
  assert.equal(isSystemNoiseMessage('Крайній термін змінено на 20.12.2026', '5'), true);
  assert.equal(isSystemNoiseMessage('Добавлена в наблюдатели: [USER=8]Марія[/USER]', '1'), true);
  assert.equal(isSystemNoiseMessage('Стадия изменена на: В работе', '2'), true);
  assert.equal(isSystemNoiseMessage('Будь-яке системне сповіщення', '0'), true);

  assert.equal(
    isSystemNoiseMessage('Потрібно додати валідацію payload у webhook handler', '12'),
    false,
  );
  assert.equal(
    isSystemNoiseMessage('Дедлайн лишається старим, але перевірте edge case для порожнього масиву', '12'),
    false,
  );
});
