import { prisma } from '../lib/prisma';

const TZ = process.env.TZ || 'Europe/Moscow';

type SeriesKey = string;

type ExistingTraining = {
  id: string;
  title: string;
  description: string | null;
  startTime: Date;
  endTime: Date;
  isRecurring: boolean;
  recurrence: string | null;
  tenantId: string;
  branchId: string;
  groupId: string | null;
  trainerId: string;
  hallId: string | null;
  substituteTrainerId: string | null;
  originalTrainerId: string | null;
};

export type RepairRecurringResult = {
  tenantsProcessed: number;
  seriesProcessed: number;
  createdCount: number;
  skippedSeries: number;
};

/** День недели 0–6 в таймзоне школы (как JS getDay). */
export function weekdayInTz(date: Date, timeZone = TZ): number {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date);
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return map[wd] ?? date.getDay();
}

/** YYYY-MM-DD в таймзоне школы. */
export function dateKeyInTz(date: Date, timeZone = TZ): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** HH:mm в таймзоне школы. */
export function timeHmInTz(date: Date, timeZone = TZ): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  ) as Record<string, string>;
  return `${String(parts.hour || '00').padStart(2, '0')}:${String(parts.minute || '00').padStart(2, '0')}`;
}

/** Ключ занятости слота: дата + время начала (без зависимости от точного UTC Instant). */
export function slotKeyInTz(date: Date, timeZone = TZ): string {
  return `${dateKeyInTz(date, timeZone)}@${timeHmInTz(date, timeZone)}`;
}

/** Парсит `weekly` / `weekly:1,3,5` → дни или null. */
export function parseRecurrenceDays(recurrence: string | null | undefined): number[] | null {
  if (!recurrence) return null;
  const m = String(recurrence).match(/^weekly(?::([\d,]+))?$/i);
  if (!m) return null;
  if (!m[1]) return null;
  const days = m[1]
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return days.length ? Array.from(new Set(days)).sort((a, b) => a - b) : null;
}

/** Кодирует дни в recurrence: `weekly:1,3,5`. */
export function encodeWeeklyRecurrence(daysOfWeek?: unknown): string {
  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0) return 'weekly';
  const days = Array.from(
    new Set(
      daysOfWeek
        .map((d) => Number(d))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    )
  ).sort((a, b) => a - b);
  return days.length ? `weekly:${days.join(',')}` : 'weekly';
}

export function parseGroupScheduleDays(schedule: string | null | undefined): Map<
  number,
  { startHm: string; endHm: string }
> {
  const out = new Map<number, { startHm: string; endHm: string }>();
  if (!schedule) return out;
  try {
    const raw = typeof schedule === 'string' ? JSON.parse(schedule) : schedule;
    if (!Array.isArray(raw)) return out;
    for (const item of raw) {
      const day = Number(item?.dayOfWeek);
      if (!Number.isInteger(day) || day < 0 || day > 6) continue;
      const startHm = String(item.startTime || '18:00');
      const endHm = String(item.endTime || '19:30');
      if (!out.has(day)) out.set(day, { startHm, endHm });
    }
  } catch {
    /* ignore */
  }
  return out;
}

function hmParts(hm: string): { h: number; m: number } {
  const [h, m] = hm.split(':').map(Number);
  return { h: Number.isFinite(h) ? h : 18, m: Number.isFinite(m) ? m : 0 };
}

/** Локальная дата YYYY-MM-DD + часы/минуты → Date в TZ школы (через Intl offset). */
export function zonedDateTime(dateKey: string, hours: number, minutes: number, timeZone = TZ): Date {
  const [y, mo, d] = dateKey.split('-').map(Number);
  const utcGuess = new Date(Date.UTC(y, mo - 1, d, hours, minutes, 0, 0));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(utcGuess).map((p) => [p.type, p.value])
  ) as Record<string, string>;
  const asLocal = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    0,
    0
  );
  const offset = asLocal - utcGuess.getTime();
  return new Date(utcGuess.getTime() - offset);
}

function seriesKeyOf(t: ExistingTraining): SeriesKey {
  return `${t.title}|${t.groupId || ''}|${t.trainerId}|${t.branchId}`;
}

function addDaysKey(dateKey: string, delta: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function weekdayOfDateKey(dateKey: string, timeZone = TZ): number {
  const [y, m, d] = dateKey.split('-').map(Number);
  const noon = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return weekdayInTz(noon, timeZone);
}

function extractTimeParts(date: Date): { startH: number; startM: number } {
  return {
    startH: Number(timeHmInTz(date).slice(0, 2)),
    startM: Number(timeHmInTz(date).slice(3, 5)),
  };
}

/** Ищет не-отменённую тренировку в том же слоте (дата+HH:mm в TZ школы). */
export async function findExistingSlot(params: {
  tenantId: string;
  groupId: string | null;
  title: string;
  trainerId: string;
  branchId: string;
  startTime: Date;
}): Promise<{ id: string } | null> {
  const dayKey = dateKeyInTz(params.startTime);
  const hm = timeHmInTz(params.startTime);
  const dayStart = zonedDateTime(dayKey, 0, 0);
  const dayEnd = zonedDateTime(dayKey, 23, 59);

  const candidates = await prisma.training.findMany({
    where: {
      tenantId: params.tenantId,
      title: params.title,
      groupId: params.groupId,
      trainerId: params.trainerId,
      branchId: params.branchId,
      isCancelled: false,
      startTime: { gte: dayStart, lte: dayEnd },
    },
    select: { id: true, startTime: true },
  });

  const match = candidates.find((c) => timeHmInTz(c.startTime) === hm);
  return match ? { id: match.id } : null;
}

let repairLock: Promise<void> = Promise.resolve();

/**
 * Дозаполняет пропущенные дни регулярных серий.
 * Если у группы есть schedule — опираемся на него (не раздуваем intended observed-днями).
 */
export async function repairIncompleteRecurringSeries(options?: {
  tenantId?: string;
}): Promise<RepairRecurringResult> {
  let release!: () => void;
  const prev = repairLock;
  repairLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;

  try {
    return await repairIncompleteRecurringSeriesUnlocked(options);
  } finally {
    release();
  }
}

async function repairIncompleteRecurringSeriesUnlocked(options?: {
  tenantId?: string;
}): Promise<RepairRecurringResult> {
  const result: RepairRecurringResult = {
    tenantsProcessed: 0,
    seriesProcessed: 0,
    createdCount: 0,
    skippedSeries: 0,
  };

  const tenants = options?.tenantId
    ? [{ id: options.tenantId }]
    : await prisma.tenant.findMany({ select: { id: true } });

  for (const tenant of tenants) {
    result.tenantsProcessed += 1;

    const groups = await prisma.group.findMany({
      where: { tenantId: tenant.id, isActive: true },
      select: { id: true, schedule: true },
    });
    const scheduleByGroup = new Map(
      groups.map((g) => [g.id, parseGroupScheduleDays(g.schedule)])
    );

    const trainings = (await prisma.training.findMany({
      where: {
        tenantId: tenant.id,
        isCancelled: false,
        isRecurring: true,
        groupId: { not: null },
      },
      orderBy: { startTime: 'asc' },
    })) as ExistingTraining[];

    const bySeries = new Map<SeriesKey, ExistingTraining[]>();
    for (const t of trainings) {
      const key = seriesKeyOf(t);
      if (!bySeries.has(key)) bySeries.set(key, []);
      bySeries.get(key)!.push(t);
    }

    for (const [, series] of bySeries) {
      if (series.length === 0) continue;
      result.seriesProcessed += 1;

      const template = series[0];
      const groupId = template.groupId!;
      const scheduleDays = scheduleByGroup.get(groupId) || new Map();

      const fromRecurrence = parseRecurrenceDays(template.recurrence);
      const observedDays = new Set(series.map((t) => weekdayInTz(t.startTime)));
      const intended = new Set<number>();

      // При наличии актуального group.schedule — только он (не раздуваем observed).
      if (scheduleDays.size > 0) {
        for (const d of scheduleDays.keys()) intended.add(d);
      } else {
        if (fromRecurrence) fromRecurrence.forEach((d) => intended.add(d));
        for (const d of observedDays) intended.add(d);
      }

      if (intended.size === 0) {
        result.skippedSeries += 1;
        continue;
      }

      const timeByDay = new Map<
        number,
        { startH: number; startM: number; endH: number; endM: number }
      >();
      for (const t of series) {
        const day = weekdayInTz(t.startTime);
        if (timeByDay.has(day)) continue;
        const s = extractTimeParts(t.startTime);
        const e = extractTimeParts(t.endTime);
        timeByDay.set(day, {
          startH: s.startH,
          startM: s.startM,
          endH: e.startH,
          endM: e.startM,
        });
      }

      const fallback = timeByDay.values().next().value || {
        startH: 18,
        startM: 0,
        endH: 19,
        endM: 30,
      };

      for (const [day, hm] of scheduleDays.entries()) {
        const s = hmParts(hm.startHm);
        const e = hmParts(hm.endHm);
        // Schedule имеет приоритет над временем из существующих слотов
        timeByDay.set(day, { startH: s.h, startM: s.m, endH: e.h, endM: e.m });
      }

      for (const day of intended) {
        if (!timeByDay.has(day)) timeByDay.set(day, { ...fallback });
      }

      const occupied = new Set(series.map((t) => slotKeyInTz(t.startTime)));
      const startKey = dateKeyInTz(series[0].startTime);
      const endKey = dateKeyInTz(series[series.length - 1].startTime);

      const encoded = encodeWeeklyRecurrence(Array.from(intended));
      const toCreate: Array<{
        title: string;
        description: string | null;
        trainerId: string;
        branchId: string;
        hallId: string | null;
        groupId: string;
        isRecurring: boolean;
        recurrence: string;
        tenantId: string;
        startTime: Date;
        endTime: Date;
        substituteTrainerId: string | null;
        originalTrainerId: string | null;
      }> = [];

      let cursor = startKey;
      while (cursor <= endKey) {
        const day = weekdayOfDateKey(cursor);
        if (intended.has(day)) {
          const tm = timeByDay.get(day) || fallback;
          const startTime = zonedDateTime(cursor, tm.startH, tm.startM);
          const endTime = zonedDateTime(cursor, tm.endH, tm.endM);
          const key = slotKeyInTz(startTime);
          if (!occupied.has(key) && endTime.getTime() > startTime.getTime()) {
            toCreate.push({
              title: template.title,
              description: template.description,
              trainerId: template.trainerId,
              branchId: template.branchId,
              hallId: template.hallId,
              groupId,
              isRecurring: true,
              recurrence: encoded,
              tenantId: template.tenantId,
              startTime,
              endTime,
              substituteTrainerId: template.substituteTrainerId,
              originalTrainerId: template.originalTrainerId,
            });
            occupied.add(key);
          }
        }
        cursor = addDaysKey(cursor, 1);
      }

      if (toCreate.length === 0) {
        result.skippedSeries += 1;
        continue;
      }

      if (encoded !== 'weekly') {
        await prisma.training.updateMany({
          where: { id: { in: series.map((t) => t.id) } },
          data: { recurrence: encoded },
        });
      }

      for (const row of toCreate) {
        const existing = await findExistingSlot({
          tenantId: row.tenantId,
          groupId: row.groupId,
          title: row.title,
          trainerId: row.trainerId,
          branchId: row.branchId,
          startTime: row.startTime,
        });
        if (existing) continue;
        await prisma.training.create({ data: row });
        result.createdCount += 1;
      }
    }
  }

  return result;
}

export type SyncGroupTrainingsResult = {
  updatedTrainerBranch: number;
  cancelled: number;
  created: number;
};

/**
 * Синхронизирует будущие регулярные тренировки группы после изменения schedule/trainer/branch.
 * Не трогает прошлые занятия и занятия с отметками посещаемости.
 */
export async function syncFutureGroupTrainings(params: {
  tenantId: string;
  groupId: string;
  trainerId: string;
  branchId: string;
  schedule: string | null;
  titleHint?: string;
  weeksAhead?: number;
}): Promise<SyncGroupTrainingsResult> {
  const result: SyncGroupTrainingsResult = {
    updatedTrainerBranch: 0,
    cancelled: 0,
    created: 0,
  };
  const now = new Date();
  const scheduleDays = parseGroupScheduleDays(params.schedule);
  const weeksAhead = params.weeksAhead ?? 12;

  const future = await prisma.training.findMany({
    where: {
      tenantId: params.tenantId,
      groupId: params.groupId,
      isRecurring: true,
      isCancelled: false,
      startTime: { gte: now },
      attendances: { none: {} },
    },
    select: {
      id: true,
      title: true,
      description: true,
      startTime: true,
      endTime: true,
      trainerId: true,
      branchId: true,
      hallId: true,
      recurrence: true,
      substituteTrainerId: true,
      originalTrainerId: true,
    },
    orderBy: { startTime: 'asc' },
  });

  // Обновляем trainer/branch на месте
  const mismatched = future.filter(
    (t) => t.trainerId !== params.trainerId || t.branchId !== params.branchId
  );
  if (mismatched.length) {
    const upd = await prisma.training.updateMany({
      where: { id: { in: mismatched.map((t) => t.id) } },
      data: { trainerId: params.trainerId, branchId: params.branchId },
    });
    result.updatedTrainerBranch = upd.count;
  }

  if (scheduleDays.size === 0) {
    return result;
  }

  const intended = new Set(scheduleDays.keys());
  const encoded = encodeWeeklyRecurrence(Array.from(intended));

  // Мягко отменяем будущие слоты на днях, которых больше нет в schedule
  const toCancel = future.filter((t) => !intended.has(weekdayInTz(t.startTime)));
  if (toCancel.length) {
    const cancel = await prisma.training.updateMany({
      where: { id: { in: toCancel.map((t) => t.id) } },
      data: { isCancelled: true },
    });
    result.cancelled = cancel.count;
  }

  // Обновляем recurrence и время для оставшихся дней по schedule
  const remaining = future.filter((t) => intended.has(weekdayInTz(t.startTime)));
  for (const t of remaining) {
    const day = weekdayInTz(t.startTime);
    const hm = scheduleDays.get(day);
    if (!hm) continue;
    const dayKey = dateKeyInTz(t.startTime);
    const s = hmParts(hm.startHm);
    const e = hmParts(hm.endHm);
    const startTime = zonedDateTime(dayKey, s.h, s.m);
    const endTime = zonedDateTime(dayKey, e.h, e.m);
    await prisma.training.update({
      where: { id: t.id },
      data: {
        trainerId: params.trainerId,
        branchId: params.branchId,
        recurrence: encoded,
        startTime,
        endTime,
      },
    });
  }

  // Дозаполняем недостающие слоты на горизонте weeksAhead
  const title =
    params.titleHint ||
    remaining[0]?.title ||
    future[0]?.title ||
    'Тренировка';
  const description = remaining[0]?.description ?? future[0]?.description ?? null;
  const hallId = remaining[0]?.hallId ?? future[0]?.hallId ?? null;

  const horizonEnd = new Date(now);
  horizonEnd.setDate(horizonEnd.getDate() + weeksAhead * 7);

  const existingAfter = await prisma.training.findMany({
    where: {
      tenantId: params.tenantId,
      groupId: params.groupId,
      isCancelled: false,
      isRecurring: true,
      startTime: { gte: now, lte: horizonEnd },
    },
    select: { startTime: true, trainerId: true, branchId: true, title: true },
  });
  const occupied = new Set(
    existingAfter
      .filter((t) => t.trainerId === params.trainerId && t.branchId === params.branchId)
      .map((t) => slotKeyInTz(t.startTime))
  );

  let cursor = dateKeyInTz(now);
  const endKey = dateKeyInTz(horizonEnd);
  while (cursor <= endKey) {
    const day = weekdayOfDateKey(cursor);
    if (intended.has(day)) {
      const hm = scheduleDays.get(day)!;
      const s = hmParts(hm.startHm);
      const e = hmParts(hm.endHm);
      const startTime = zonedDateTime(cursor, s.h, s.m);
      const endTime = zonedDateTime(cursor, e.h, e.m);
      if (startTime.getTime() >= now.getTime() && endTime.getTime() > startTime.getTime()) {
        const key = slotKeyInTz(startTime);
        if (!occupied.has(key)) {
          const existing = await findExistingSlot({
            tenantId: params.tenantId,
            groupId: params.groupId,
            title,
            trainerId: params.trainerId,
            branchId: params.branchId,
            startTime,
          });
          if (!existing) {
            await prisma.training.create({
              data: {
                title,
                description,
                trainerId: params.trainerId,
                branchId: params.branchId,
                hallId,
                groupId: params.groupId,
                isRecurring: true,
                recurrence: encoded,
                tenantId: params.tenantId,
                startTime,
                endTime,
              },
            });
            result.created += 1;
          }
          occupied.add(key);
        }
      }
    }
    cursor = addDaysKey(cursor, 1);
  }

  return result;
}
