/**
 * Единый разбор ошибок для UI: только понятный русский текст.
 * Не показывает сырые англ. сообщения Axios/браузера.
 */

function looksMostlyEnglish(text: string): boolean {
  const hasLatin = /[A-Za-z]{4,}/.test(text);
  const hasCyrillic = /[А-Яа-яЁё]/.test(text);
  return hasLatin && !hasCyrillic;
}

/** Подчищает оставшиеся тех. вкрапления в уже русских сообщениях API. */
function sanitizeTechnicalRussian(text: string): string {
  return text
    .replace(/\bclientId\b/gi, 'клиент')
    .replace(/\btrainerId\b/gi, 'тренер')
    .replace(/\bgroupId\b/gi, 'группа')
    .replace(/\bbranchId\b/gi, 'филиал')
    .replace(/\bhallId\b/gi, 'зал')
    .replace(/\bmembershipId\b/gi, 'абонемент')
    .replace(/\bpaymentId\b/gi, 'платёж')
    .replace(/\btenantId\b/gi, 'организация')
    .replace(/\buserId\b/gi, 'пользователь')
    .replace(/\bplanType\b/gi, 'тариф')
    .replace(/\biconKey\b/gi, 'иконка')
    .replace(/\bsocialLinks\b/gi, 'ссылки на соцсети')
    .replace(/\ballocation\b/gi, 'распределение суммы')
    .replace(/\bemail2faEnabled\b/gi, 'двухфакторная аутентификация по почте')
    .replace(/\bschoolEventId\b/gi, 'событие школы')
    .replace(/\bcompetitionId\b/gi, 'соревнование')
    .replace(/\btrainingId\b/gi, 'тренировка')
    .replace(/\bstaffTaskId\b/gi, 'задача')
    .replace(/\btemplateId\b/gi, 'шаблон')
    .replace(/\bfrom\/to\b/gi, '«с» / «по»')
    .replace(/\bunlimited\b/gi, 'без ограничений')
    .replace(/\bincome\b/gi, 'доход')
    .replace(/\bexpense\b/gi, 'расход');
}

function fromAxiosStatus(status?: number): string | null {
  if (!status) return null;
  if (status === 401) return 'Требуется повторный вход';
  if (status === 403) return 'Недостаточно прав для этого действия';
  if (status === 404) return 'Данные не найдены';
  if (status === 409) return 'Конфликт данных. Возможно, запись уже существует';
  if (status === 429) return 'Слишком много запросов. Подождите немного';
  if (status >= 500) return 'Внутренняя ошибка сервера. Попробуйте позже';
  return null;
}

function pickApiText(raw: string | undefined, fallback: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = sanitizeTechnicalRussian(raw.trim());
  if (looksMostlyEnglish(text)) return null;
  return text || fallback;
}

export function getUserErrorMessage(
  err: unknown,
  fallback = 'Не удалось выполнить действие'
): string {
  const e = err as {
    message?: string;
    userMessage?: string;
    code?: string;
    response?: {
      status?: number;
      data?: {
        error?: string;
        message?: string;
        data?: Array<{ message?: string; field?: string }>;
      };
    };
  } | null;

  if (!e) return fallback;

  if (typeof e.userMessage === 'string' && e.userMessage.trim()) {
    const cleaned = sanitizeTechnicalRussian(e.userMessage.trim());
    if (!looksMostlyEnglish(cleaned)) return cleaned;
  }

  const apiError = pickApiText(e.response?.data?.error, fallback);
  if (apiError) return apiError;

  const apiMessage = pickApiText(e.response?.data?.message, fallback);
  if (apiMessage) return apiMessage;

  const details = e.response?.data?.data;
  if (Array.isArray(details) && details.length) {
    const parts = details
      .map((d) => (typeof d?.message === 'string' ? sanitizeTechnicalRussian(d.message.trim()) : ''))
      .filter((m) => m && !looksMostlyEnglish(m));
    if (parts.length) return parts.join('; ');
  }

  const byStatus = fromAxiosStatus(e.response?.status);
  if (byStatus) return byStatus;

  const raw = typeof e.message === 'string' ? e.message.trim() : '';
  if (!raw) return fallback;

  if (e.code === 'ECONNABORTED' || /timeout/i.test(raw)) {
    return 'Превышено время ожидания ответа сервера';
  }
  if (/network error/i.test(raw) || e.code === 'ERR_NETWORK') {
    return 'Нет связи с сервером. Проверьте интернет.';
  }
  if (/canceled|cancelled|ERR_CANCELED/i.test(raw)) {
    return fallback;
  }
  if (/request failed with status code/i.test(raw)) {
    return fromAxiosStatus(e.response?.status) || fallback;
  }
  if (looksMostlyEnglish(raw)) {
    return fallback;
  }

  return sanitizeTechnicalRussian(raw) || fallback;
}
