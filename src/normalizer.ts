const SYSTEM_NOISE_PATTERNS: RegExp[] = [
  /крайний срок изменен/i,
  /крайній термін змінено/i,
  /deadline changed/i,
  /задача завершена/i,
  /task completed/i,
  /задача возобновлена/i,
  /задачу відновлено/i,
  /task reopened/i,
  /добавлен(?:а|ы)? (?:в )?(?:соисполнител|наблюдател)/i,
  /додано (?:до )?(?:співвиконавц|спостерігач)/i,
  /added (?:as )?(?:accomplice|auditor)/i,
  /удален(?:а|ы)? из (?:соисполнител|наблюдател)/i,
  /removed from (?:accomplices|auditors)/i,
  /изменен(?:а|ы)? ответственн/i,
  /змінено відповідальн/i,
  /responsible person changed/i,
  /стадия изменена/i,
  /стадію змінено/i,
  /stage changed/i,
  /задача перемещена в/i,
  /task moved to/i,
  /задача создана/i,
  /задачу створено/i,
  /task created/i,
  /вернул(?:а)? задачу в работу/i,
  /поверну(?:в|ла) задачу в роботу/i,
  /задача принята/i,
  /приостановлена/i,
  /поставлена на паузу/i,
];

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function convertListBlock(inner: string): string {
  const normalized = inner.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return '';
  }

  const parts = normalized.split(/\[\*\]/i);
  const lines: string[] = [];

  for (const part of parts) {
    const item = part.trim();
    if (!item) {
      continue;
    }
    const indented = item
      .split('\n')
      .map((line, idx) => (idx === 0 ? `- ${line.trim()}` : `  ${line.trim()}`))
      .join('\n');
    lines.push(indented);
  }

  if (lines.length === 0) {
    return normalized;
  }

  return `\n${lines.join('\n')}\n`;
}

export function bbCodeToMarkdown(
  rawText: string,
  fileLinkMap?: Map<string, string>,
  skippedFileMap?: Map<string, string>,
): string {
  if (!rawText) {
    return '';
  }

  let text = rawText.replace(/\r\n/g, '\n');

  // Protect [CODE] blocks first so inner brackets stay intact.
  const codePlaceholders: string[] = [];
  text = text.replace(/\[CODE\]([\s\S]*?)\[\/CODE\]/gi, (_match, codeBody: string) => {
    const idx = codePlaceholders.length;
    const cleanCode = decodeHtmlEntities(codeBody).replace(/^\n+|\n+$/g, '');
    codePlaceholders.push(`\n\`\`\`\n${cleanCode}\n\`\`\`\n`);
    return `__B24_CODE_BLOCK_${idx}__`;
  });

  text = decodeHtmlEntities(text);

  // User mentions: [USER=123]Name[/USER] -> @Name
  text = text.replace(/\[USER=[^\]]*\]([\s\S]*?)\[\/USER\]/gi, (_m, name: string) => {
    const cleanName = name.trim();
    return cleanName ? `@${cleanName}` : '';
  });

  // Disk file embeds: [DISK FILE ID=n123], [DISK FILE ID=n123 width=600 height=600], or [DISK FILE ID=123]
  text = text.replace(/\[DISK FILE ID=(n?\d+)[^\]]*\]/gi, (_m, rawId: string) => {
    const trimmedId = rawId.trim();
    const numericId = trimmedId.replace(/^n/i, '');
    const mapped =
      fileLinkMap?.get(trimmedId) ??
      fileLinkMap?.get(numericId) ??
      fileLinkMap?.get(`n${numericId}`);
    if (mapped) {
      const label = mapped.split('/').pop() ?? mapped;
      return `[${label}](${mapped})`;
    }
    const skippedLabel =
      skippedFileMap?.get(trimmedId) ??
      skippedFileMap?.get(numericId) ??
      skippedFileMap?.get(`n${numericId}`);
    if (skippedLabel) {
      return `[${skippedLabel}]`;
    }
    return `[Attachment #${trimmedId}]`;
  });

  // Inline formatting
  text = text.replace(/\[B\]([\s\S]*?)\[\/B\]/gi, '**$1**');
  text = text.replace(/\[I\]([\s\S]*?)\[\/I\]/gi, '*$1*');
  text = text.replace(/\[S\]([\s\S]*?)\[\/S\]/gi, '~~$1~~');
  text = text.replace(/\[U\]([\s\S]*?)\[\/U\]/gi, '$1');

  // URLs
  text = text.replace(/\[URL=([^\]]+)\]([\s\S]*?)\[\/URL\]/gi, (_m, href: string, label: string) => {
    const cleanHref = href.trim();
    const cleanLabel = label.trim() || cleanHref;
    return `[${cleanLabel}](${cleanHref})`;
  });
  text = text.replace(/\[URL\]([\s\S]*?)\[\/URL\]/gi, (_m, href: string) => href.trim());

  // Lists
  text = text.replace(/\[LIST(?:=[^\]]*)?\]([\s\S]*?)\[\/LIST\]/gi, (_m, inner: string) =>
    convertListBlock(inner),
  );
  text = text.replace(/\[\*\]/g, '- ');

  // Quotes
  text = text.replace(/\[QUOTE\]([\s\S]*?)\[\/QUOTE\]/gi, (_m, quoteBody: string) => {
    const lines = quoteBody
      .trim()
      .split('\n')
      .map((line) => `> ${line}`);
    return `\n${lines.join('\n')}\n`;
  });

  // Paragraphs & tables/layout tags
  text = text.replace(/\[P\]([\s\S]*?)\[\/P\]/gi, '$1\n\n');
  text = text.replace(/\[\/?(?:SIZE|COLOR|FONT|LEFT|CENTER|RIGHT|JUSTIFY|TABLE|TR|TH|TD|IMG)(?:=[^\]]*)?\]/gi, '');

  // Restore code blocks
  for (let i = 0; i < codePlaceholders.length; i += 1) {
    text = text.replace(`__B24_CODE_BLOCK_${i}__`, codePlaceholders[i]!);
  }

  return text
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isSystemNoiseMessage(
  rawText: string,
  authorId?: number | string,
): boolean {
  if (authorId !== undefined && authorId !== null) {
    const normalizedAuthor = String(authorId).trim();
    if (normalizedAuthor === '0') {
      return true;
    }
  }

  const normalized = bbCodeToMarkdown(rawText).trim();
  if (!normalized) {
    return false;
  }

  return SYSTEM_NOISE_PATTERNS.some((pattern) => pattern.test(normalized));
}
