/**
 * Текст ошибки для HTTP-ответа: только понятный русский.
 * Не отдаёт сырые английские сообщения Prisma/Node/библиотек.
 */
export function toUserFacingError(error: unknown, fallback: string): string {
  const msg =
    error && typeof error === 'object' && 'message' in error && typeof (error as any).message === 'string'
      ? String((error as any).message).trim()
      : '';
  if (!msg) return fallback;
  const hasCyrillic = /[А-Яа-яЁё]/.test(msg);
  const mostlyEnglish = /[A-Za-z]{4,}/.test(msg) && !hasCyrillic;
  if (mostlyEnglish) return fallback;
  // Prisma / internal codes
  if (/^P\d{4}\b/.test(msg) || /^SENIOR_|^ERR_|^ECONN/.test(msg)) return fallback;
  return msg;
}
