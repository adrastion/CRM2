import { prisma } from '../lib/prisma';
import { Response } from 'express';
import { AuthenticatedRequest, ApiResponse } from '../types';
import { asyncHandler } from '../middleware/errorHandler';

/**
 * Get tenant settings
 */
export const getSettings = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  let settings = await prisma.tenantSettings.findUnique({
    where: { tenantId }
  });

  // Если настроек нет, создаем с дефолтными значениями
  if (!settings) {
    settings = await prisma.tenantSettings.create({
      data: {
        tenantId,
        defaultTrainingDuration: 60
      }
    });
  }

  // Onboarding flags — per user (не tenant)
  let hasCompletedOnboarding = false;
  let onboardingDeclined = false;
  if (req.user?.id) {
    const u = await prisma.user.findFirst({
      where: { id: req.user.id, tenantId },
      select: { hasCompletedOnboarding: true, onboardingDeclined: true },
    });
    if (u) {
      hasCompletedOnboarding = u.hasCompletedOnboarding;
      onboardingDeclined = u.onboardingDeclined;
    }
  }

  res.json({
    success: true,
    data: {
      ...settings,
      hasCompletedOnboarding,
      onboardingDeclined,
    },
    message: 'Настройки успешно получены'
  });
});

/**
 * Update tenant settings
 */
export const updateSettings = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId, user } = req;
  const {
    defaultTrainingDuration,
    membershipFeeResetDate,
    clientCanViewAllTrainers,
    clientCanViewAllBranches,
    salaryPayoutDay,
    chatMessageEditLimitMinutes,
    chatMessageDeleteLimitMinutes,
    staffTaskColor,
    scheduleConfig,
  } = req.body;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  const isOwner = user?.role === 'OWNER';
  const isOwnerOrAdmin = isOwner || user?.role === 'ADMIN';
  const wantsFinanceSettings =
    salaryPayoutDay !== undefined || membershipFeeResetDate !== undefined;
  const wantsChatEditLimit = chatMessageEditLimitMinutes !== undefined;
  const wantsChatDeleteLimit = chatMessageDeleteLimitMinutes !== undefined;
  const wantsStaffTaskColor = staffTaskColor !== undefined;
  const wantsScheduleConfig = scheduleConfig !== undefined;

  if (
    (wantsFinanceSettings || wantsChatEditLimit || wantsChatDeleteLimit || wantsStaffTaskColor) &&
    !isOwner
  ) {
    res.status(403).json({
      success: false,
      error: 'Только владелец может менять день выплаты зарплаты, дату сброса членских взносов, лимиты сообщений и цвет задач'
    });
    return;
  }

  if (wantsScheduleConfig && !isOwnerOrAdmin) {
    res.status(403).json({
      success: false,
      error: 'Только владелец или администратор может менять настройки расписания'
    });
    return;
  }

  let parsedScheduleConfig: object | undefined;
  if (wantsScheduleConfig) {
    if (scheduleConfig === null) {
      parsedScheduleConfig = undefined;
    } else if (typeof scheduleConfig !== 'object' || Array.isArray(scheduleConfig)) {
      res.status(400).json({
        success: false,
        error: 'Настройки расписания должны быть объектом'
      });
      return;
    } else {
      parsedScheduleConfig = scheduleConfig;
      // Синхронизация цвета задач из scheduleConfig → staffTaskColor (для OWNER)
      const taskColor = (scheduleConfig as any)?.eventColors?.task;
      if (
        isOwner &&
        typeof taskColor === 'string' &&
        /^#[0-9A-Fa-f]{6}$/.test(taskColor) &&
        staffTaskColor === undefined
      ) {
        // will apply via staffTaskColor below
      }
    }
  }

  // Если OWNER прислал scheduleConfig с цветом задачи — подтянуть staffTaskColor
  let syncedTaskColorFromConfig: string | undefined;
  if (
    isOwner &&
    wantsScheduleConfig &&
    scheduleConfig &&
    typeof (scheduleConfig as any)?.eventColors?.task === 'string' &&
    /^#[0-9A-Fa-f]{6}$/.test((scheduleConfig as any).eventColors.task) &&
    staffTaskColor === undefined
  ) {
    syncedTaskColorFromConfig = String((scheduleConfig as any).eventColors.task).toUpperCase();
  }

  let parsedStaffTaskColor: string | undefined;
  if (isOwner && wantsStaffTaskColor) {
    const raw = String(staffTaskColor || '').trim();
    if (raw === '') {
      parsedStaffTaskColor = '#6A1B9A';
    } else if (!/^#[0-9A-Fa-f]{6}$/.test(raw)) {
      res.status(400).json({
        success: false,
        error: 'Цвет задач должен быть в формате шестнадцатеричного кода, например #3B82F6'
      });
      return;
    } else {
      parsedStaffTaskColor = raw.toUpperCase();
    }
  } else if (syncedTaskColorFromConfig) {
    parsedStaffTaskColor = syncedTaskColorFromConfig;
  }

  // Валидация
  if (defaultTrainingDuration !== undefined) {
    if (typeof defaultTrainingDuration !== 'number' || defaultTrainingDuration < 15 || defaultTrainingDuration > 480) {
      res.status(400).json({
        success: false,
        error: 'Длительность тренировки по умолчанию должна быть от 15 до 480 минут'
      });
      return;
    }
  }

  if (isOwner && salaryPayoutDay !== undefined && salaryPayoutDay !== null) {
    const day = Number(salaryPayoutDay);
    if (!Number.isInteger(day) || day < 1 || day > 28) {
      res.status(400).json({
        success: false,
        error: 'День выплаты зарплаты должен быть целым числом от 1 до 28'
      });
      return;
    }
  }

  let parsedChatEditLimit: number | undefined;
  if (isOwner && wantsChatEditLimit) {
    const minutes = Number(chatMessageEditLimitMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
      res.status(400).json({
        success: false,
        error: 'Лимит редактирования: целое число от 0 (без ограничения) до 10080 минут (7 суток)'
      });
      return;
    }
    parsedChatEditLimit = minutes;
  }

  let parsedChatDeleteLimit: number | undefined;
  if (isOwner && wantsChatDeleteLimit) {
    const minutes = Number(chatMessageDeleteLimitMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
      res.status(400).json({
        success: false,
        error: 'Лимит удаления: целое число от 0 (без ограничения) до 10080 минут (7 суток)'
      });
      return;
    }
    parsedChatDeleteLimit = minutes;
  }

  // Валидация даты сброса (формат MM-DD)
  if (isOwner && membershipFeeResetDate !== undefined && membershipFeeResetDate !== null && membershipFeeResetDate !== '') {
    const dateRegex = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
    if (!dateRegex.test(membershipFeeResetDate)) {
      res.status(400).json({
        success: false,
        error: 'Дата сброса абонементов должна быть в формате ММ-ДД (например, 12-01)'
      });
      return;
    }
  }

  // Обновляем или создаем настройки
  const settings = await prisma.tenantSettings.upsert({
    where: { tenantId },
    update: {
      defaultTrainingDuration: defaultTrainingDuration !== undefined ? defaultTrainingDuration : undefined,
      membershipFeeResetDate: isOwner && membershipFeeResetDate !== undefined ? membershipFeeResetDate : undefined,
      clientCanViewAllTrainers: clientCanViewAllTrainers !== undefined ? clientCanViewAllTrainers : undefined,
      clientCanViewAllBranches: clientCanViewAllBranches !== undefined ? clientCanViewAllBranches : undefined,
      salaryPayoutDay: isOwner && salaryPayoutDay !== undefined ? Number(salaryPayoutDay) : undefined,
      chatMessageEditLimitMinutes:
        parsedChatEditLimit !== undefined ? parsedChatEditLimit : undefined,
      chatMessageDeleteLimitMinutes:
        parsedChatDeleteLimit !== undefined ? parsedChatDeleteLimit : undefined,
      staffTaskColor: parsedStaffTaskColor !== undefined ? parsedStaffTaskColor : undefined,
      scheduleConfig:
        parsedScheduleConfig !== undefined ? (parsedScheduleConfig as any) : undefined,
    },
    create: {
      tenantId,
      defaultTrainingDuration: defaultTrainingDuration || 60,
      membershipFeeResetDate: isOwner ? (membershipFeeResetDate || null) : null,
      clientCanViewAllTrainers: clientCanViewAllTrainers !== undefined ? clientCanViewAllTrainers : false,
      clientCanViewAllBranches: clientCanViewAllBranches !== undefined ? clientCanViewAllBranches : false,
      salaryPayoutDay: isOwner && salaryPayoutDay !== undefined ? Number(salaryPayoutDay) : 25,
      chatMessageEditLimitMinutes: parsedChatEditLimit !== undefined ? parsedChatEditLimit : 15,
      chatMessageDeleteLimitMinutes:
        parsedChatDeleteLimit !== undefined ? parsedChatDeleteLimit : 15,
      staffTaskColor: parsedStaffTaskColor !== undefined ? parsedStaffTaskColor : '#6A1B9A',
      scheduleConfig:
        parsedScheduleConfig !== undefined ? (parsedScheduleConfig as any) : undefined,
    }
  });

  res.json({
    success: true,
    data: settings,
    message: 'Настройки успешно обновлены'
  });
});

/**
 * Update onboarding status (per authenticated school user)
 */
export const updateOnboardingStatus = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId, user } = req;
  const { hasCompletedOnboarding, onboardingDeclined } = req.body;

  if (!tenantId || !user?.id) {
    res.status(400).json({
      success: false,
      error: 'Требуется авторизация сотрудника школы'
    });
    return;
  }

  const role = user.role;
  if (!['OWNER', 'ADMIN', 'TRAINER', 'PROMOTER'].includes(role)) {
    res.status(403).json({
      success: false,
      error: 'Обучение доступно только сотрудникам школы'
    });
    return;
  }

  const data: { hasCompletedOnboarding?: boolean; onboardingDeclined?: boolean } = {};
  if (hasCompletedOnboarding !== undefined) data.hasCompletedOnboarding = Boolean(hasCompletedOnboarding);
  if (onboardingDeclined !== undefined) data.onboardingDeclined = Boolean(onboardingDeclined);

  const updated = await prisma.user.update({
    where: { id: user.id },
    data,
    select: {
      id: true,
      hasCompletedOnboarding: true,
      onboardingDeclined: true,
    },
  });

  res.json({
    success: true,
    data: updated,
    message: 'Статус онбординга успешно обновлён'
  });
});

/**
 * Reset membership fee status for all clients (automatic reset based on date)
 */
export const resetMembershipFees = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  // Получаем настройки
  const settings = await prisma.tenantSettings.findUnique({
    where: { tenantId }
  });

  if (!settings || !settings.membershipFeeResetDate) {
    res.json({
      success: true,
      data: { resetCount: 0 },
      message: 'Дата сброса абонементов не настроена'
    });
    return;
  }

  // Парсим дату сброса (формат MM-DD)
  const [resetMonth, resetDay] = settings.membershipFeeResetDate.split('-').map(Number);
  const today = new Date();
  const currentMonth = today.getMonth() + 1; // getMonth() возвращает 0-11
  const currentDay = today.getDate();

  // Проверяем, нужно ли сбрасывать сегодня
  if (currentMonth !== resetMonth || currentDay !== resetDay) {
    res.json({
      success: true,
      data: { resetCount: 0 },
      message: `Дата сброса: ${settings.membershipFeeResetDate}, сегодня: ${String(currentMonth).padStart(2, '0')}-${String(currentDay).padStart(2, '0')}`
    });
    return;
  }

  // Сбрасываем все отметки членского взноса
  const result = await prisma.client.updateMany({
    where: {
      tenantId,
      membershipFeePaid: true
    },
    data: {
      membershipFeePaid: false,
      membershipFeePaidAt: null,
      membershipFeePaidBy: null
    }
  });

  res.json({
    success: true,
    data: { resetCount: result.count },
    message: `Сброшено ${result.count} отметок о членском взносе`
  });
});

