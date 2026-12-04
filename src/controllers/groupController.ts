import { prisma } from '../lib/prisma';
import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../types';

export const getGroups = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { page = 1, limit = 10, search } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {
      tenantId: req.tenant?.id,
      isActive: true
    };

    // Тренер: свои группы ИЛИ группы филиалов, где он старший
    if (req.user?.role === 'TRAINER') {
      const { buildTrainerScheduleScope } = await import('../utils/branchAccess');
      const scope = await buildTrainerScheduleScope(req.user.id, req.tenant?.id);
      if (scope.orFilter) {
        // У групп нет substituteTrainerId — оставляем trainerId + senior branches
        const groupOr = scope.orFilter
          .map((clause) => {
            if ('substituteTrainerId' in clause) return null;
            return clause;
          })
          .filter(Boolean) as Array<Record<string, unknown>>;
        if (groupOr.length > 0) {
          where.AND = [...(where.AND || []), { OR: groupOr }];
        }
      }
    }

    if (search) {
      // PostgreSQL supports case-insensitive search
      where.OR = [
        { name: { contains: search as string, mode: 'insensitive' } },
        { description: { contains: search as string, mode: 'insensitive' } }
      ];
    }

    const [groups, total] = await Promise.all([
      prisma.group.findMany({
        where,
        include: {
          branch: true,
          trainer: {
            include: {
              user: true
            }
          },
          memberships: {
            where: { isActive: true },
            include: {
              client: true
            }
          },
          membershipPlans: {
            include: {
              membership: {
                select: {
                  id: true,
                  name: true,
                  category: true,
                  price: true,
                  isActive: true,
                  paymentWindowStartDay: true,
                  paymentWindowEndDay: true,
                },
              },
            },
          },
        },
        skip,
        take: Number(limit),
        orderBy: { name: 'asc' }
      }),
      prisma.group.count({ where })
    ]);

    // Парсим schedule для каждой группы
    const groupsWithParsedSchedule = groups.map(group => {
      const hasGroupPlan = (group.membershipPlans || []).some(
        (p) => p.membership?.category === 'GROUP' && p.membership?.isActive !== false
      );
      const base = hasGroupPlan ? { ...group, isMonthlyPayment: true } : group;
      if (base.schedule) {
        try {
          return { ...base, schedule: JSON.parse(base.schedule as string) };
        } catch (e) {
          return base;
        }
      }
      return base;
    });

    res.json({
      success: true,
      data: groupsWithParsedSchedule,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit))
      },
      message: 'Группы успешно получены'
    });
  } catch (error) {
    console.error('Get groups error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось получить список групп'
    });
  }
};

export const getGroupById = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;

    const group = await prisma.group.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id
      },
      include: {
        branch: true,
        trainer: {
          include: {
            user: true
          }
        },
        memberships: {
          where: { isActive: true },
          include: {
            client: true
          }
        }
      }
    });

    if (!group) {
      res.status(404).json({
        success: false,
        error: 'Группа не найдена'
      });
      return;
    }

    // Парсим schedule обратно в массив для ответа
    if (group.schedule) {
      try {
        (group as any).schedule = JSON.parse(group.schedule);
      } catch (e) {
        // Если не удалось распарсить, оставляем как есть
      }
    }

    res.json({
      success: true,
      data: group,
      message: 'Группа успешно получена'
    });
  } catch (error) {
    console.error('Get group error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось получить группу'
    });
  }
};

export const createGroup = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { canManageBranch, isOwnerOrAdminRole, getSeniorBranchIds } = await import('../utils/branchAccess');
    const branchId = req.body.branchId as string | undefined;
    if (req.user?.role === 'TRAINER') {
      const seniorIds = await getSeniorBranchIds(req.user.id, req.tenant?.id);
      if (seniorIds.length > 0) {
        if (!branchId || !(await canManageBranch(req.user, branchId, req.tenant?.id))) {
          res.status(403).json({
            success: false,
            error: 'Можно создавать группы только в своём филиале',
          });
          return;
        }
      }
    } else if (req.user && !isOwnerOrAdminRole(req.user.role) && branchId) {
      // no-op for other roles
    }

    const groupData: any = {
      ...req.body,
      tenantId: req.tenant?.id
    };

    // Преобразуем schedule в JSON строку, если это массив
    if (groupData.schedule && Array.isArray(groupData.schedule)) {
      groupData.schedule = JSON.stringify(groupData.schedule);
    } else if (groupData.schedule === undefined || groupData.schedule === null) {
      groupData.schedule = null;
    }

    // Преобразуем trainingPrice: пустые строки в null/undefined
    if (groupData.trainingPrice === '' || groupData.trainingPrice === null || groupData.trainingPrice === undefined) {
      delete groupData.trainingPrice;
    } else if (typeof groupData.trainingPrice === 'string') {
      const price = parseFloat(groupData.trainingPrice);
      if (isNaN(price)) {
        delete groupData.trainingPrice;
      } else {
        groupData.trainingPrice = price;
      }
    }

    // Обработка полей ежемесячной оплаты
    if (groupData.isMonthlyPayment === undefined || groupData.isMonthlyPayment === null) {
      groupData.isMonthlyPayment = false;
    }
    if (groupData.monthlyPaymentAmount === '' || groupData.monthlyPaymentAmount === null || groupData.monthlyPaymentAmount === undefined) {
      delete groupData.monthlyPaymentAmount;
    } else if (typeof groupData.monthlyPaymentAmount === 'string') {
      const amount = parseFloat(groupData.monthlyPaymentAmount);
      if (isNaN(amount)) {
        delete groupData.monthlyPaymentAmount;
      } else {
        groupData.monthlyPaymentAmount = amount;
      }
    }
    if (groupData.paymentDueDay === '' || groupData.paymentDueDay === null || groupData.paymentDueDay === undefined) {
      delete groupData.paymentDueDay;
    } else if (typeof groupData.paymentDueDay === 'string') {
      const day = parseInt(groupData.paymentDueDay);
      if (isNaN(day) || day < 1 || day > 31) {
        delete groupData.paymentDueDay;
      } else {
        groupData.paymentDueDay = day;
      }
    }

    // Обработка полей зарплаты тренера
    if (groupData.trainerSalaryType === '' || groupData.trainerSalaryType === null || groupData.trainerSalaryType === undefined) {
      delete groupData.trainerSalaryType;
    }
    if (groupData.trainerMonthlyPercentage === '' || groupData.trainerMonthlyPercentage === null || groupData.trainerMonthlyPercentage === undefined) {
      delete groupData.trainerMonthlyPercentage;
    } else if (typeof groupData.trainerMonthlyPercentage === 'string') {
      const percentage = parseFloat(groupData.trainerMonthlyPercentage);
      if (isNaN(percentage)) {
        delete groupData.trainerMonthlyPercentage;
      } else {
        groupData.trainerMonthlyPercentage = percentage;
      }
    }
    if (groupData.trainerPerVisitPercentage === '' || groupData.trainerPerVisitPercentage === null || groupData.trainerPerVisitPercentage === undefined) {
      delete groupData.trainerPerVisitPercentage;
    } else if (typeof groupData.trainerPerVisitPercentage === 'string') {
      const percentage = parseFloat(groupData.trainerPerVisitPercentage);
      if (isNaN(percentage)) {
        delete groupData.trainerPerVisitPercentage;
      } else {
        groupData.trainerPerVisitPercentage = percentage;
      }
    }
    if (groupData.trainerPerVisitAmount === '' || groupData.trainerPerVisitAmount === null || groupData.trainerPerVisitAmount === undefined) {
      delete groupData.trainerPerVisitAmount;
    } else if (typeof groupData.trainerPerVisitAmount === 'string') {
      const amount = parseFloat(groupData.trainerPerVisitAmount);
      if (isNaN(amount)) {
        delete groupData.trainerPerVisitAmount;
      } else {
        groupData.trainerPerVisitAmount = amount;
      }
    }

    if (groupData.salaryScheme === '' || groupData.salaryScheme === undefined) {
      groupData.salaryScheme = 'per_training_person';
    }
    if (groupData.salaryRate === '' || groupData.salaryRate === undefined) {
      groupData.salaryRate = null;
    } else if (typeof groupData.salaryRate === 'string') {
      const rate = parseFloat(groupData.salaryRate);
      groupData.salaryRate = Number.isFinite(rate) ? rate : null;
    }

    // Удаляем поля только для фронтенда / не из модели Group
    delete groupData.createPaymentsImmediately;
    delete groupData.selectedClientIds;
    delete groupData.members;

    if (groupData.description != null) {
      groupData.description = String(groupData.description).slice(0, 500);
    }
    if (groupData.ageCategory !== undefined) {
      groupData.ageCategory = groupData.ageCategory
        ? String(groupData.ageCategory).trim()
        : null;
    }
    if (groupData.skillLevel !== undefined) {
      groupData.skillLevel = groupData.skillLevel ? String(groupData.skillLevel).trim() : null;
    }
    if (groupData.groupType !== undefined) {
      groupData.groupType = groupData.groupType ? String(groupData.groupType).trim() : null;
    }
    if (groupData.stream !== undefined) {
      groupData.stream = groupData.stream ? String(groupData.stream).trim() : null;
    }
    if (groupData.onlineBooking !== undefined) {
      groupData.onlineBooking = Boolean(groupData.onlineBooking);
    }
    if (groupData.isActive !== undefined) {
      groupData.isActive = Boolean(groupData.isActive);
    }

    const group = await prisma.group.create({
      data: groupData,
      include: {
        branch: true,
        trainer: {
          include: {
            user: true
          }
        }
      }
    });

    // Парсим schedule обратно в массив для ответа
    if (group.schedule) {
      try {
        (group as any).schedule = JSON.parse(group.schedule);
      } catch (e) {
        // Если не удалось распарсить, оставляем как есть
      }
    }

    res.status(201).json({
      success: true,
      data: group,
      message: 'Группа успешно создана'
    });
  } catch (error) {
    console.error('Create group error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось создать группу'
    });
  }
};

export const updateGroup = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;

    const group = await prisma.group.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id
      }
    });

    if (!group) {
      res.status(404).json({
        success: false,
        error: 'Группа не найдена'
      });
      return;
    }

    const { canManageBranch, getSeniorBranchIds } = await import('../utils/branchAccess');
    if (req.user?.role === 'TRAINER') {
      const seniorIds = await getSeniorBranchIds(req.user.id, req.tenant?.id);
      if (seniorIds.length > 0) {
        if (!(await canManageBranch(req.user, group.branchId, req.tenant?.id))) {
          res.status(403).json({ success: false, error: 'Нет доступа к группе этого филиала' });
          return;
        }
        const nextBranchId = req.body.branchId as string | undefined;
        if (nextBranchId && !(await canManageBranch(req.user, nextBranchId, req.tenant?.id))) {
          res.status(403).json({ success: false, error: 'Нельзя перенести группу в чужой филиал' });
          return;
        }
      }
    }

    const updateData: any = { ...req.body };
    delete updateData.tenantId;
    delete updateData.id;
    delete updateData.createdAt;
    delete updateData.updatedAt;
    
    // Преобразуем schedule в JSON строку, если это массив
    if (updateData.schedule !== undefined) {
      if (Array.isArray(updateData.schedule)) {
        updateData.schedule = JSON.stringify(updateData.schedule);
      } else if (updateData.schedule === null) {
        updateData.schedule = null;
      }
    }

    // Преобразуем trainingPrice: пустые строки в null/undefined
    if (updateData.trainingPrice !== undefined) {
      if (updateData.trainingPrice === '' || updateData.trainingPrice === null) {
        delete updateData.trainingPrice;
      } else if (typeof updateData.trainingPrice === 'string') {
        const price = parseFloat(updateData.trainingPrice);
        if (isNaN(price)) {
          delete updateData.trainingPrice;
        } else {
          updateData.trainingPrice = price;
        }
      }
    }

    // Обработка полей ежемесячной оплаты
    if (updateData.isMonthlyPayment !== undefined) {
      if (updateData.isMonthlyPayment === null) {
        updateData.isMonthlyPayment = false;
      }
    }
    if (updateData.monthlyPaymentAmount !== undefined) {
      if (updateData.monthlyPaymentAmount === '' || updateData.monthlyPaymentAmount === null) {
        delete updateData.monthlyPaymentAmount;
      } else if (typeof updateData.monthlyPaymentAmount === 'string') {
        const amount = parseFloat(updateData.monthlyPaymentAmount);
        if (isNaN(amount)) {
          delete updateData.monthlyPaymentAmount;
        } else {
          updateData.monthlyPaymentAmount = amount;
        }
      }
    }
    if (updateData.paymentDueDay !== undefined) {
      if (updateData.paymentDueDay === '' || updateData.paymentDueDay === null) {
        delete updateData.paymentDueDay;
      } else if (typeof updateData.paymentDueDay === 'string') {
        const day = parseInt(updateData.paymentDueDay);
        if (isNaN(day) || day < 1 || day > 31) {
          delete updateData.paymentDueDay;
        } else {
          updateData.paymentDueDay = day;
        }
      }
    }

    // Обработка полей зарплаты тренера — null явно обнуляет (схема берётся из карточки сотрудника)
    if (updateData.trainerSalaryType !== undefined) {
      if (updateData.trainerSalaryType === '' || updateData.trainerSalaryType === null) {
        updateData.trainerSalaryType = null;
      }
    }
    if (updateData.trainerMonthlyPercentage !== undefined) {
      if (updateData.trainerMonthlyPercentage === '' || updateData.trainerMonthlyPercentage === null) {
        updateData.trainerMonthlyPercentage = null;
      } else if (typeof updateData.trainerMonthlyPercentage === 'string') {
        const percentage = parseFloat(updateData.trainerMonthlyPercentage);
        if (isNaN(percentage)) {
          updateData.trainerMonthlyPercentage = null;
        } else {
          updateData.trainerMonthlyPercentage = percentage;
        }
      }
    }
    if (updateData.trainerPerVisitPercentage !== undefined) {
      if (updateData.trainerPerVisitPercentage === '' || updateData.trainerPerVisitPercentage === null) {
        updateData.trainerPerVisitPercentage = null;
      } else if (typeof updateData.trainerPerVisitPercentage === 'string') {
        const percentage = parseFloat(updateData.trainerPerVisitPercentage);
        if (isNaN(percentage)) {
          updateData.trainerPerVisitPercentage = null;
        } else {
          updateData.trainerPerVisitPercentage = percentage;
        }
      }
    }
    if (updateData.trainerPerVisitAmount !== undefined) {
      if (updateData.trainerPerVisitAmount === '' || updateData.trainerPerVisitAmount === null) {
        updateData.trainerPerVisitAmount = null;
      } else if (typeof updateData.trainerPerVisitAmount === 'string') {
        const amount = parseFloat(updateData.trainerPerVisitAmount);
        if (isNaN(amount)) {
          updateData.trainerPerVisitAmount = null;
        } else {
          updateData.trainerPerVisitAmount = amount;
        }
      }
    }

    if (updateData.salaryScheme !== undefined) {
      if (updateData.salaryScheme === '' || updateData.salaryScheme === null) {
        updateData.salaryScheme = null;
      }
    }
    if (updateData.salaryRate !== undefined) {
      if (updateData.salaryRate === '' || updateData.salaryRate === null) {
        updateData.salaryRate = null;
      } else if (typeof updateData.salaryRate === 'string') {
        const rate = parseFloat(updateData.salaryRate);
        updateData.salaryRate = Number.isFinite(rate) ? rate : null;
      }
    }

    // Удаляем поле createPaymentsImmediately, так как оно используется только на фронтенде
    delete updateData.createPaymentsImmediately;

    const scheduleChanged = updateData.schedule !== undefined;
    const trainerChanged =
      updateData.trainerId !== undefined && updateData.trainerId !== group.trainerId;
    const branchChanged =
      updateData.branchId !== undefined && updateData.branchId !== group.branchId;

    const updatedGroup = await prisma.group.update({
      where: { id },
      data: updateData,
      include: {
        branch: true,
        trainer: {
          include: {
            user: true
          }
        }
      }
    });

    // Синхронизация будущих регулярных тренировок при смене расписания / тренера / филиала
    if (
      req.tenant?.id &&
      (scheduleChanged || trainerChanged || branchChanged) &&
      updatedGroup.trainerId &&
      updatedGroup.branchId
    ) {
      try {
        const { syncFutureGroupTrainings } = await import(
          '../services/repairRecurringTrainingsService'
        );
        await syncFutureGroupTrainings({
          tenantId: req.tenant.id,
          groupId: id,
          trainerId: updatedGroup.trainerId,
          branchId: updatedGroup.branchId,
          schedule: updatedGroup.schedule,
          titleHint: updatedGroup.name,
        });
      } catch (syncErr) {
        console.error('Group trainings sync after update failed:', syncErr);
      }
    }

    // Парсим schedule обратно в массив для ответа
    if (updatedGroup.schedule) {
      try {
        (updatedGroup as any).schedule = JSON.parse(updatedGroup.schedule);
      } catch (e) {
        // Если не удалось распарсить, оставляем как есть
      }
    }

    res.json({
      success: true,
      data: updatedGroup,
      message: 'Группа успешно обновлена'
    });
  } catch (error) {
    console.error('Update group error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось обновить группу'
    });
  }
};

export const getGroupDeletionImpact = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const tenantId = req.tenant?.id;
    const group = await prisma.group.findFirst({
      where: { id, tenantId },
      select: { id: true },
    });
    if (!group || !tenantId) {
      res.status(404).json({ success: false, error: 'Группа не найдена' });
      return;
    }
    const { getGroupDeletionImpact: impact } = await import('../services/deletionPurgeService');
    const data = await impact(tenantId, id);
    res.json({ success: true, data });
  } catch (error) {
    console.error('Group deletion impact error:', error);
    res.status(500).json({ success: false, error: 'Не удалось загрузить последствия удаления' });
  }
};

export const deleteGroup = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const tenantId = req.tenant?.id;

    const group = await prisma.group.findFirst({
      where: {
        id,
        tenantId
      }
    });

    if (!group || !tenantId) {
      res.status(404).json({
        success: false,
        error: 'Группа не найдена'
      });
      return;
    }

    const { parseSchoolPurge, purgeOnGroupDelete } = await import('../services/deletionPurgeService');
    // Занятия/состав и чаты — только по явным флагам; по умолчанию история сохраняется
    await purgeOnGroupDelete(tenantId, id, parseSchoolPurge(req.body));

    // Удаляем группу (мягкое удаление)
    await prisma.group.update({
      where: { id },
      data: { isActive: false }
    });

    res.json({
      success: true,
      message: 'Группа успешно удалена'
    });
  } catch (error) {
    console.error('Delete group error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось удалить группу'
    });
  }
};

export const addClientToGroup = async (req: AuthenticatedRequest, res: Response) => {
  try {
    // Join/rejoin only. Historical Attendance and finance rows for past groups are never wiped here.
    const { id } = req.params; // group id
    const { clientId, billingEffectiveFrom } = req.body;
    const tenantId = req.tenant?.id;

    if (!clientId) {
      res.status(400).json({
        success: false,
        error: 'Требуется клиент'
      });
      return;
    }

    // Verify group exists and belongs to tenant
    const group = await prisma.group.findFirst({
      where: {
        id,
        tenantId
      }
    });

    if (!group) {
      res.status(404).json({
        success: false,
        error: 'Группа не найдена'
      });
      return;
    }

    // Verify client exists and belongs to tenant
    const client = await prisma.client.findFirst({
      where: {
        id: clientId,
        tenantId
      }
    });

    if (!client) {
      res.status(404).json({
        success: false,
        error: 'Клиент не найден'
      });
      return;
    }

    const { getGroupBillingPlan } = await import('../services/groupMembershipBillingService');
    const { deactivateActiveClientPacks } = await import('../services/clientMembershipService');
    const plan = await getGroupBillingPlan(id);

    let effectiveFromDate: Date | null = null;
    if (billingEffectiveFrom) {
      // YYYY-MM-DD → полдень локально (без UTC-сдвига на предыдущий день)
      const m = String(billingEffectiveFrom)
        .trim()
        .match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) {
        effectiveFromDate = new Date(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          12,
          0,
          0,
          0
        );
      } else {
        const d = new Date(billingEffectiveFrom);
        if (!Number.isNaN(d.getTime())) effectiveFromDate = d;
      }
    }
    if (plan && !effectiveFromDate) {
      // По умолчанию — начало текущего месяца (закрытие кассового разрыва)
      const now = new Date();
      effectiveFromDate = new Date(now.getFullYear(), now.getMonth(), 1);
    }

    const applyGroupBillingSideEffects = async () => {
      if (!plan || !tenantId) return;
      await deactivateActiveClientPacks(clientId, tenantId);
    };

    // Check if client is already in group
    const existingMembership = await prisma.groupMembership.findUnique({
      where: {
        clientId_groupId: {
          clientId,
          groupId: id
        }
      }
    });

    if (existingMembership) {
      // If membership exists but is inactive, reactivate it
      if (!existingMembership.isActive) {
        const updated = await prisma.groupMembership.update({
          where: {
            clientId_groupId: {
              clientId,
              groupId: id
            }
          },
          data: {
            isActive: true,
            leftAt: null,
            isTrial: false,
            trialTrainingId: null,
            ...(effectiveFromDate ? { billingEffectiveFrom: effectiveFromDate } : {}),
          },
          include: {
            client: true
          }
        });
        await applyGroupBillingSideEffects();
        if (tenantId) {
          const { backfillGroupMonthlyCharges } = await import('./paymentController');
          await backfillGroupMonthlyCharges({ tenantId, groupId: id, clientId }).catch((err) =>
            console.error('Backfill group monthly charges failed:', err)
          );
        }

        res.json({
          success: true,
          data: updated,
          message: 'Клиент снова добавлен в группу'
        });
        return;
      } else if (existingMembership.isTrial) {
        // Пробное → постоянное членство
        const updated = await prisma.groupMembership.update({
          where: {
            clientId_groupId: {
              clientId,
              groupId: id
            }
          },
          data: {
            isActive: true,
            leftAt: null,
            isTrial: false,
            trialTrainingId: null,
            ...(effectiveFromDate ? { billingEffectiveFrom: effectiveFromDate } : {}),
          },
          include: {
            client: true
          }
        });
        await applyGroupBillingSideEffects();
        if (tenantId) {
          const { backfillGroupMonthlyCharges } = await import('./paymentController');
          await backfillGroupMonthlyCharges({ tenantId, groupId: id, clientId }).catch((err) =>
            console.error('Backfill group monthly charges failed:', err)
          );
        }

        res.json({
          success: true,
          data: updated,
          message: 'Клиент окончательно добавлен в группу'
        });
        return;
      } else {
        res.status(400).json({
          success: false,
          error: 'Клиент уже в этой группе'
        });
        return;
      }
    }

    // Check max members limit
    if (group.maxMembers) {
      const activeMembersCount = await prisma.groupMembership.count({
        where: {
          groupId: id,
          isActive: true
        }
      });

      if (activeMembersCount >= group.maxMembers) {
        res.status(400).json({
          success: false,
          error: `Группа достигла максимальной вместимости: ${group.maxMembers} участников`
        });
        return;
      }
    }

    // Create new membership
    const membership = await prisma.groupMembership.create({
      data: {
        clientId,
        groupId: id,
        isTrial: false,
        trialTrainingId: null,
        billingEffectiveFrom: effectiveFromDate,
      },
      include: {
        client: true
      }
    });
    await applyGroupBillingSideEffects();
    if (tenantId) {
      const { backfillGroupMonthlyCharges } = await import('./paymentController');
      await backfillGroupMonthlyCharges({ tenantId, groupId: id, clientId }).catch((err) =>
        console.error('Backfill group monthly charges failed:', err)
      );
    }

    res.status(201).json({
      success: true,
      data: membership,
      message: 'Клиент успешно добавлен в группу'
    });
  } catch (error: any) {
    console.error('Add client to group error:', error);
    if (error.code === 'P2002') {
      res.status(400).json({
        success: false,
        error: 'Клиент уже в этой группе'
      });
    } else {
      res.status(500).json({
        success: false,
        error: 'Не удалось добавить клиента в группу'
      });
    }
  }
};

export const removeClientFromGroup = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params; // group id
    const { clientId } = req.params; // client id from route

    // Verify group exists and belongs to tenant
    const group = await prisma.group.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id
      }
    });

    if (!group) {
      res.status(404).json({
        success: false,
        error: 'Группа не найдена'
      });
      return;
    }

    // Find membership
    const membership = await prisma.groupMembership.findUnique({
      where: {
        clientId_groupId: {
          clientId,
          groupId: id
        }
      }
    });

    if (!membership) {
      res.status(404).json({
        success: false,
        error: 'Клиент не состоит в этой группе'
      });
      return;
    }

    // Soft leave only. Do NOT delete Attendance, Payment, FinanceOperation, ClientMembership history.
    await prisma.groupMembership.update({
      where: {
        clientId_groupId: {
          clientId,
          groupId: id
        }
      },
      data: {
        isActive: false,
        leftAt: new Date()
      }
    });

    res.json({
      success: true,
      message: 'Клиент успешно удалён из группы'
    });
  } catch (error) {
    console.error('Remove client from group error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось удалить клиента из группы'
    });
  }
};
