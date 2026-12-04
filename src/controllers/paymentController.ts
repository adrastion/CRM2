import { prisma } from '../lib/prisma';
import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../types';
import {
  clientHasMembershipBilling,
  issueClientMembership,
} from '../services/clientMembershipService';
import { FinanceService } from '../services/financeService';
import { accrueForPayment, reverseForPayment } from '../services/trainerSalaryService';
import { applyPersonalDiscount } from '../utils/personalDiscount';
import {
  dueDateForPeriodKey,
  getGroupFirstTrainingMonth,
  hasOpenMonthlyPayment,
  isMonthlyPaymentPayload,
  isUniqueConstraintError,
  iteratePeriodKeys,
  monthlyPeriodKey,
  resolveMonthlyPeriodKey,
} from '../utils/monthlyPaymentPeriod';
import {
  computeGroupMonthlyCharge,
  getGroupBillingPlan,
  isDayInPaymentWindow,
  unpaidNotifyDay,
} from '../services/groupMembershipBillingService';
import { fanoutNotification } from '../services/notificationFanout';

type GroupForMonthly = {
  id: string;
  branchId: string | null;
  paymentDueDay?: number | null;
  monthlyPaymentAmount: unknown;
  memberships: Array<{
    clientId: string;
    isTrial?: boolean;
    billingEffectiveFrom?: Date | null;
    joinedAt?: Date | null;
    client?: {
      personalDiscountType?: string | null;
      personalDiscountValue?: unknown;
      lastName?: string;
      firstName?: string;
      userId?: string | null;
    } | null;
  }>;
};

/**
 * Создать один ежемесячный платёж с дедупом, skip trial/абонемент/ранний месяц/открытый счёт.
 */
async function createOneMonthlyPayment(params: {
  tenantId: string;
  group: GroupForMonthly;
  membership: GroupForMonthly['memberships'][0];
  monthlyAmount: number;
  /** Дата, от которой берём кандидатный период (обычно сегодня) */
  candidateDate: Date;
  /** Явный periodKey (например с UI за месяц первого занятия); иначе вычисляется */
  periodKey?: string;
  /** Доначисление задним числом — без перерасчёта по пропускам прошлого месяца */
  skipAttendanceRecalc?: boolean;
}): Promise<{ payment: any; skipped?: string } | { skipped: string }> {
  const { tenantId, group, membership, monthlyAmount, candidateDate } = params;

  if (membership.isTrial) {
    return { skipped: 'trial' };
  }

  if (await clientHasMembershipBilling(membership.clientId, tenantId)) {
    return { skipped: 'membership_billing' };
  }

  const firstTrainingMonth = await getGroupFirstTrainingMonth(group.id);
  if (!firstTrainingMonth) {
    return { skipped: 'no_trainings' };
  }

  let periodKey = params.periodKey || null;
  if (!periodKey) {
    periodKey = resolveMonthlyPeriodKey({
      candidateDate,
      firstTrainingMonth,
    });
  } else if (periodKey < firstTrainingMonth) {
    return { skipped: 'before_first_training' };
  }

  if (!periodKey) {
    return { skipped: 'before_first_training' };
  }

  const plan = await getGroupBillingPlan(group.id);
  const memberStart = membership.billingEffectiveFrom || membership.joinedAt || null;
  const earliestKeys = [plan?.effectiveFrom, memberStart]
    .filter(Boolean)
    .map((d) => monthlyPeriodKey(new Date(d as Date)))
    .sort();
  const earliest = earliestKeys[earliestKeys.length - 1];
  if (earliest && periodKey < earliest) {
    return { skipped: 'before_effective' };
  }

  if (
    await hasOpenMonthlyPayment({
      tenantId,
      clientId: membership.clientId,
      groupId: group.id,
      periodKey,
    })
  ) {
    return { skipped: 'open_pending' };
  }

  const existingByPeriod = await prisma.payment.findFirst({
    where: {
      tenantId,
      clientId: membership.clientId,
      groupId: group.id,
      isMonthlyPayment: true,
      periodKey,
      status: { not: 'cancelled' },
    },
  });
  if (existingByPeriod) {
    return { skipped: 'already_exists' };
  }

  let baseAmount = monthlyAmount;
  let listPrice = monthlyAmount;
  let recalcAppliedPercent: number | null = null;
  let recalcReason: string | null = null;
  let catalogMembershipId: string | null = plan?.membershipId || null;

  if (plan) {
    listPrice = plan.price;
    const computed = await computeGroupMonthlyCharge({
      plan,
      clientId: membership.clientId,
      billPeriodKey: periodKey,
      skipAttendanceRecalc: params.skipAttendanceRecalc,
    });
    baseAmount = computed.amount;
    recalcAppliedPercent = computed.recalcAppliedPercent;
    recalcReason = computed.recalcReason;
  }

  const { amount: chargeAmount, originalAmount: preDiscountAmount } = applyPersonalDiscount(
    baseAmount,
    membership.client?.personalDiscountType,
    membership.client?.personalDiscountValue != null
      ? Number(membership.client.personalDiscountValue)
      : null
  );
  if (chargeAmount <= 0) {
    return { skipped: 'zero_amount' };
  }

  const dueDay = plan?.paymentWindowEndDay || Number(group.paymentDueDay) || 1;
  const dueDate = dueDateForPeriodKey(periodKey, dueDay);

  try {
    const payment = await prisma.payment.create({
      data: {
        tenantId,
        clientId: membership.clientId,
        groupId: group.id,
        membershipId: catalogMembershipId,
        amount: chargeAmount,
        // Сумма до персональной скидки (не list-price каталога — иначе «Начислено» врёт)
        originalAmount: preDiscountAmount || listPrice,
        type: 'monthly_payment',
        status: 'pending',
        dueDate,
        isMonthlyPayment: true,
        periodKey,
        branchId: group.branchId,
        recalcAppliedPercent,
        recalcReason,
        notes: recalcReason || null,
      },
      include: {
        client: true,
        group: true,
      },
    });

    const clientName = `${payment.client.lastName} ${payment.client.firstName}`.trim();
    await FinanceService.recordMembershipCharge({
      tenantId,
      clientId: payment.clientId,
      paymentId: payment.id,
      amount: chargeAmount,
      title: `${clientName} — ${payment.group?.name || 'ежемесячная оплата'}`,
      occurredAt: dueDate,
      groupId: group.id,
      branchId: group.branchId,
    }).catch((err) => console.error('Finance membership charge record failed:', err));

    return { payment };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return { skipped: 'already_exists' };
    }
    throw error;
  }
}

/**
 * Начислить ежемесячные счета по группе за все месяцы от даты старта абонемента/вступления до текущего.
 */
export async function backfillGroupMonthlyCharges(params: {
  tenantId: string;
  groupId: string;
  clientId?: string;
}): Promise<{ created: number }> {
  const group = await prisma.group.findFirst({
    where: { id: params.groupId, tenantId: params.tenantId },
    include: {
      memberships: {
        where: {
          isActive: true,
          leftAt: null,
          isTrial: false,
          ...(params.clientId ? { clientId: params.clientId } : {}),
        },
        include: { client: true },
      },
    },
  });
  if (!group) return { created: 0 };

  const plan = await getGroupBillingPlan(group.id);
  if (!plan || plan.price <= 0) return { created: 0 };

  const firstTrainingMonth = await getGroupFirstTrainingMonth(group.id);
  const nowKey = monthlyPeriodKey(new Date());
  let created = 0;

  for (const membership of group.memberships) {
    // Поднимаем дату только если она пустая или РАНЬШЕ plan.effectiveFrom.
    // Никогда не сдвигаем назад более позднюю дату, выбранную при зачислении.
    if (
      !membership.billingEffectiveFrom ||
      membership.billingEffectiveFrom.getTime() < plan.effectiveFrom.getTime()
    ) {
      await prisma.groupMembership.update({
        where: {
          clientId_groupId: { clientId: membership.clientId, groupId: group.id },
        },
        data: { billingEffectiveFrom: plan.effectiveFrom },
      });
      membership.billingEffectiveFrom = plan.effectiveFrom;
    }

    const memberStartDate = membership.billingEffectiveFrom || plan.effectiveFrom;
    let fromKey = monthlyPeriodKey(memberStartDate);
    if (firstTrainingMonth && firstTrainingMonth > fromKey) fromKey = firstTrainingMonth;
    const keys = iteratePeriodKeys(fromKey, nowKey);
    for (const periodKey of keys) {
      try {
        const result = await createOneMonthlyPayment({
          tenantId: params.tenantId,
          group,
          membership,
          monthlyAmount: plan.price,
          candidateDate: new Date(),
          periodKey,
          skipAttendanceRecalc: true,
        });
        if ('payment' in result && result.payment) created += 1;
      } catch (error) {
        console.error(
          `Backfill monthly charge failed client=${membership.clientId} group=${group.id} ${periodKey}`,
          error
        );
      }
    }
  }

  return { created };
}

/**
 * Helper function to create ClientMembership from payment (с переносом долга)
 */
async function createClientMembershipFromPayment(
  payment: { type: string; status: string; membershipId: string | null; clientId: string },
  tenantId: string
): Promise<void> {
  if (payment.type === 'membership' && payment.status === 'paid' && payment.membershipId) {
    const existingMembership = await prisma.clientMembership.findFirst({
      where: {
        clientId: payment.clientId,
        membershipId: payment.membershipId,
        isActive: true,
        tenantId,
      },
    });

    // Уже есть активный тот же тариф без долга — не дублируем
    if (
      existingMembership &&
      (existingMembership.visitsTotal == null ||
        existingMembership.visitsUsed <= existingMembership.visitsTotal)
    ) {
      console.log('Active membership already exists for this payment');
      return;
    }

    await issueClientMembership({
      tenantId,
      clientId: payment.clientId,
      membershipId: payment.membershipId,
    }).then(async (cm) => {
      const price = Number(cm.membership?.price || 0);
      if (price > 0) {
        const clientName = `${cm.client.lastName} ${cm.client.firstName}`.trim();
        await FinanceService.recordMembershipIssue({
          tenantId,
          clientId: payment.clientId,
          clientMembershipId: cm.id,
          amount: price,
          title: `${clientName} — ${cm.membership.name}`,
          membershipCatalogId: payment.membershipId,
          skipPayment: true,
        }).catch((err) => console.error('Finance membership issue record failed:', err));
      }
    });
  }
}

export const getPayments = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { page = 1, limit = 10, search, branchId, status, type, clientId } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const where: any = {
      tenantId: req.tenant?.id
    };

    if (req.user?.role === 'TRAINER') {
      const { getSeniorBranchIds } = await import('../utils/branchAccess');
      const seniorIds = await getSeniorBranchIds(req.user.id, req.tenant?.id);
      if (seniorIds.length > 0) {
        if (branchId && !seniorIds.includes(branchId as string)) {
          res.json({
            success: true,
            data: [],
            pagination: { page: Number(page), limit: Number(limit), total: 0, totalPages: 0 },
          });
          return;
        }
        where.branchId = branchId ? (branchId as string) : { in: seniorIds };
      } else if (branchId) {
        where.branchId = branchId as string;
      }
    } else if (branchId) {
      where.branchId = branchId as string;
    }

    if (status) {
      where.status = status as string;
    }

    if (type) {
      where.type = type as string;
    }

    if (clientId) {
      where.clientId = clientId as string;
    }

    if (search) {
      where.OR = [
        { client: { firstName: { contains: search as string } } },
        { client: { lastName: { contains: search as string } } },
        { client: { email: { contains: search as string } } },
        { notes: { contains: search as string } }
      ];
    }

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: {
          client: true,
          membership: true,
          branch: true
        },
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' }
      }),
      prisma.payment.count({ where })
    ]);

    res.json({
      success: true,
      data: payments,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit))
      },
      message: 'Платежи успешно получены'
    });
  } catch (error) {
    console.error('Get payments error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось получить список платежей'
    });
  }
};

export const getPaymentById = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;

    const payment = await prisma.payment.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id
      },
      include: {
        client: true,
        membership: true,
        branch: true
      }
    });

    if (!payment) {
      res.status(404).json({
        success: false,
        error: 'Платёж не найден'
      });
      return;
    }

    res.json({
      success: true,
      data: payment,
      message: 'Платёж успешно получен'
    });
  } catch (error) {
    console.error('Get payment error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось получить платёж'
    });
  }
};

export const createPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const paymentData: any = {
      ...req.body,
      tenantId: req.tenant?.id,
      paidAt: req.body.status === 'paid' ? new Date() : null
    };

    const isMonthly = isMonthlyPaymentPayload(paymentData);

    if (isMonthly && req.tenant?.id && paymentData.clientId) {
      if (await clientHasMembershipBilling(paymentData.clientId, req.tenant.id)) {
        res.status(400).json({
          success: false,
          error:
            'У клиента активный абонемент. Ежемесячный платёж группы не начисляется — схемы взаимоисключающие.',
        });
        return;
      }

      if (!paymentData.groupId) {
        res.status(400).json({
          success: false,
          error: 'Для ежемесячного платежа нужна группа',
        });
        return;
      }

      if (
        await hasOpenMonthlyPayment({
          tenantId: req.tenant.id,
          clientId: paymentData.clientId,
          groupId: paymentData.groupId,
        })
      ) {
        res.status(409).json({
          success: false,
          error:
            'У клиента уже есть незакрытый ежемесячный платёж по этой группе. Оплатите или отмените его перед новым начислением.',
        });
        return;
      }

      const firstTrainingMonth = await getGroupFirstTrainingMonth(paymentData.groupId);
      if (!firstTrainingMonth) {
        res.status(400).json({
          success: false,
          error: 'Нельзя создать ежемесячный платёж: у группы ещё нет занятий в расписании',
        });
        return;
      }

      const candidateDate = paymentData.dueDate ? new Date(paymentData.dueDate) : new Date();
      let periodKey =
        paymentData.periodKey ||
        resolveMonthlyPeriodKey({
          candidateDate,
          firstTrainingMonth,
        });

      // Если UI прислал dueDate в месяце набора раньше старта — поднимаем до месяца первого занятия
      if (!periodKey || periodKey < firstTrainingMonth) {
        periodKey = firstTrainingMonth;
      }

      const group = await prisma.group.findFirst({
        where: { id: paymentData.groupId, tenantId: req.tenant.id },
        select: { paymentDueDay: true },
      });

      paymentData.isMonthlyPayment = true;
      paymentData.type = paymentData.type || 'monthly_payment';
      paymentData.periodKey = periodKey;
      paymentData.dueDate = dueDateForPeriodKey(
        periodKey,
        Number(group?.paymentDueDay) || candidateDate.getDate() || 1
      );

      const existing = await prisma.payment.findFirst({
        where: {
          tenantId: req.tenant.id,
          clientId: paymentData.clientId,
          groupId: paymentData.groupId,
          isMonthlyPayment: true,
          periodKey: paymentData.periodKey,
        },
      });
      if (existing) {
        res.status(409).json({
          success: false,
          error: `Ежемесячный платёж за период ${paymentData.periodKey} уже существует`,
          data: existing,
        });
        return;
      }
    }

    // Личная скидка на ежемесячный платёж (в т.ч. из Groups UI)
    if (req.tenant?.id && paymentData.clientId && isMonthly) {
      const client = await prisma.client.findFirst({
        where: { id: paymentData.clientId, tenantId: req.tenant.id },
        select: { personalDiscountType: true, personalDiscountValue: true },
      });
      const base = Number(paymentData.originalAmount ?? paymentData.amount ?? 0);
      const { amount, originalAmount } = applyPersonalDiscount(
        base,
        client?.personalDiscountType,
        client?.personalDiscountValue != null ? Number(client.personalDiscountValue) : null
      );
      paymentData.amount = amount;
      paymentData.originalAmount = originalAmount;
    }

    let payment;
    try {
      payment = await prisma.payment.create({
        data: paymentData,
        include: {
          client: true,
          membership: true,
          branch: true,
          group: true
        }
      });
    } catch (error) {
      if (isMonthly && isUniqueConstraintError(error)) {
        res.status(409).json({
          success: false,
          error: `Ежемесячный платёж за период ${paymentData.periodKey} уже существует`,
        });
        return;
      }
      throw error;
    }

    // Если платеж за абонемент и статус "paid", создаем ClientMembership
    if (req.tenant?.id) {
      await createClientMembershipFromPayment(payment, req.tenant.id);
    }

    const clientName = `${payment.client.lastName} ${payment.client.firstName}`.trim();

    // Выставлен счёт (pending): списание с баланса + операция
    if (
      payment.status === 'pending' &&
      req.tenant?.id &&
      (payment.isMonthlyPayment ||
        payment.type === 'membership' ||
        payment.type === 'monthly_payment' ||
        payment.type === 'monthly')
    ) {
      await FinanceService.recordMembershipCharge({
        tenantId: req.tenant.id,
        clientId: payment.clientId,
        paymentId: payment.id,
        amount: Number(payment.amount),
        title: `${clientName}${payment.group?.name ? ` — ${payment.group.name}` : payment.membership?.name ? ` — ${payment.membership.name}` : ''}`,
        occurredAt: payment.dueDate || new Date(),
        groupId: payment.groupId,
        branchId: payment.branchId,
      }).catch((err) => console.error('Finance membership charge record failed:', err));
    }

    // Ledger «Финансы»: приход при оплате
    if (payment.status === 'paid' && req.tenant?.id) {
      await FinanceService.recordPaymentIncome(payment, clientName).catch((err) => {
        console.error('Finance ledger record failed:', err);
      });
    }

    // Если платеж создан как оплаченный — начисляем зарплату по схемам V2/V3
    if (payment.status === 'paid' && req.tenant?.id) {
      await accrueForPayment({
        tenantId: req.tenant.id,
        paymentId: payment.id,
        clientId: payment.clientId,
        amount: Number(payment.amount),
        groupId: payment.groupId,
        isMonthlyPayment: payment.isMonthlyPayment,
        paymentType: payment.type,
        paidAt: payment.paidAt,
        periodKey: payment.periodKey,
      }).catch((err) => console.error('Trainer salary accrue on payment create failed:', err));
    }

    res.status(201).json({
      success: true,
      data: payment,
      message: 'Платёж успешно создан'
    });
  } catch (error) {
    console.error('Create payment error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось создать платёж'
    });
  }
};

export const updatePayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;

    const payment = await prisma.payment.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id
      }
    });

    if (!payment) {
      res.status(404).json({
        success: false,
        error: 'Платёж не найден'
      });
      return;
    }

    // If status changed to 'paid' and paidAt is not set, set it to now
    const updateData: any = { ...req.body };
    delete updateData.tenantId;
    delete updateData.id;
    delete updateData.clientId;
    delete updateData.createdAt;
    delete updateData.updatedAt;
    const statusChangedToPaid = req.body.status === 'paid' && payment.status !== 'paid';
    
    if (req.body.status === 'paid' && !payment.paidAt) {
      updateData.paidAt = new Date();
    } else if (req.body.status !== 'paid' && payment.paidAt) {
      updateData.paidAt = null;
    }

    const updatedPayment = await prisma.payment.update({
      where: { id },
      data: updateData,
      include: {
        client: true,
        membership: true,
        branch: true,
        group: true
      }
    });

    // Если статус изменился на 'paid', создаем ClientMembership
    if (statusChangedToPaid && req.tenant?.id) {
      await createClientMembershipFromPayment(updatedPayment, req.tenant.id);
    }

    // Ledger «Финансы»
    if (statusChangedToPaid && req.tenant?.id) {
      const clientName = `${updatedPayment.client.lastName} ${updatedPayment.client.firstName}`.trim();
      await FinanceService.recordPaymentIncome(updatedPayment, clientName).catch((err) => {
        console.error('Finance ledger record failed:', err);
      });
    }

    // Если платеж стал оплаченным — начисляем зарплату по схемам V2/V3
    if (statusChangedToPaid && req.tenant?.id) {
      await accrueForPayment({
        tenantId: req.tenant.id,
        paymentId: updatedPayment.id,
        clientId: updatedPayment.clientId,
        amount: Number(updatedPayment.amount),
        groupId: updatedPayment.groupId,
        isMonthlyPayment: updatedPayment.isMonthlyPayment,
        paymentType: updatedPayment.type,
        paidAt: updatedPayment.paidAt,
        periodKey: updatedPayment.periodKey,
      }).catch((err) => console.error('Trainer salary accrue on payment update failed:', err));
    }

    const statusLeftPaid =
      payment.status === 'paid' &&
      typeof req.body.status === 'string' &&
      req.body.status !== 'paid';
    if (statusLeftPaid && req.tenant?.id) {
      await reverseForPayment({
        tenantId: req.tenant.id,
        paymentId: updatedPayment.id,
      }).catch((err) => console.error('Trainer salary reverse on payment unpay failed:', err));
    }

    res.json({
      success: true,
      data: updatedPayment,
      message: 'Платёж успешно обновлён'
    });
  } catch (error) {
    console.error('Update payment error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось обновить платёж'
    });
  }
};

/**
 * Проверяет и начисляет ежемесячную зарплату тренеру, если все клиенты группы оплатили
 */
export async function checkAndCalculateTrainerMonthlySalary(groupId: string, tenantId: string): Promise<void> {
  try {
    const group = await prisma.group.findFirst({
      where: { id: groupId, tenantId },
      include: {
        trainer: true,
        memberships: {
          where: { isActive: true, leftAt: null },
          include: {
            client: true
          }
        }
      }
    });

    if (!group || !group.isMonthlyPayment || group.trainerSalaryType !== 'monthly_percentage' || !group.trainerMonthlyPercentage) {
      return; // Не ежемесячная оплата или не настроена зарплата тренера
    }

    if (!group.trainer) {
      return; // Нет тренера
    }

    const trainerId = group.trainer.id;
    const monthlyPercentage = Number(group.trainerMonthlyPercentage);
    const monthlyAmount = Number(group.monthlyPaymentAmount || 0);

    if (monthlyAmount <= 0) {
      return; // Нет суммы ежемесячной оплаты
    }

    // Получаем текущий месяц
    const today = new Date();
    const currentMonth = today.getMonth();
    const currentYear = today.getFullYear();
    const monthStart = new Date(currentYear, currentMonth, 1);
    const monthEnd = new Date(currentYear, currentMonth + 1, 0, 23, 59, 59, 999);

    // Проверяем, не начислена ли уже зарплата за этот месяц
    const existingSalary = await prisma.transaction.findFirst({
      where: {
        tenantId,
        trainerId,
        type: 'trainer_monthly_salary',
        description: { contains: `Группа: ${group.name}` },
        createdAt: {
          gte: monthStart,
          lte: monthEnd
        }
      }
    });

    if (existingSalary) {
      return; // Зарплата уже начислена за этот месяц
    }

    // Получаем всех активных клиентов группы
    const activeClients = group.memberships.map(m => m.client);

    if (activeClients.length === 0) {
      return; // Нет активных клиентов
    }

    // Проверяем, все ли клиенты оплатили ежемесячный платеж за текущий месяц
    const allPaymentsPaid = await Promise.all(
      activeClients.map(async (client) => {
        const payment = await prisma.payment.findFirst({
          where: {
            tenantId,
            clientId: client.id,
            groupId: group.id,
            isMonthlyPayment: true,
            status: 'paid',
            paidAt: {
              gte: monthStart,
              lte: monthEnd
            }
          }
        });
        return !!payment;
      })
    );

    const allPaid = allPaymentsPaid.every(paid => paid === true);

    if (!allPaid) {
      return; // Не все клиенты оплатили
    }

    // Рассчитываем общую сумму оплаченных платежей
    const totalPaidAmount = activeClients.length * monthlyAmount;

    // Рассчитываем зарплату тренера (процент от общей суммы)
    const trainerSalary = (totalPaidAmount * monthlyPercentage) / 100;

    if (trainerSalary > 0) {
      // Начисляем зарплату тренеру
      const currentBalance = Number(group.trainer.balance || 0);
      const newBalance = currentBalance + trainerSalary;

      await prisma.trainer.update({
        where: { id: trainerId },
        data: { balance: newBalance }
      });

      // Создаем транзакцию
      await prisma.transaction.create({
        data: {
          type: 'trainer_monthly_salary',
          amount: trainerSalary,
          description: `Ежемесячная зарплата за группу "${group.name}" (${currentMonth + 1}/${currentYear})`,
          trainerId,
          tenantId
        }
      });

      console.log(`Начислена ежемесячная зарплата тренеру ${trainerId}: ${trainerSalary} руб. за группу ${group.name}`);
    }

    // Рассчитываем зарплату за замены
    await calculateSubstituteTrainerSalaries(groupId, tenantId, monthStart, monthEnd);
  } catch (error) {
    console.error('Error calculating trainer monthly salary:', error);
    // Не пробрасываем ошибку, чтобы не нарушить основной процесс обновления платежа
  }
}

/**
 * Рассчитывает зарплату тренеров-замен по формуле:
 * (Сумма платежей клиентов за текущий месяц / 100 * процент тренера за группу которую он заменяет) / 
 * кол-во тренировок группы в которой выставлен заменой в текущем месяце * 
 * фактически проведеные тренировки заменой на этой группе
 */
async function calculateSubstituteTrainerSalaries(
  groupId: string,
  tenantId: string,
  monthStart: Date,
  monthEnd: Date
): Promise<void> {
  try {
    const group = await prisma.group.findFirst({
      where: { id: groupId, tenantId },
      include: {
        memberships: {
          where: { isActive: true, leftAt: null },
          include: {
            client: true
          }
        }
      }
    });

    if (!group || !group.isMonthlyPayment || !group.trainerMonthlyPercentage) {
      return;
    }

    const monthlyPercentage = Number(group.trainerMonthlyPercentage);
    const monthlyAmount = Number(group.monthlyPaymentAmount || 0);

    if (monthlyAmount <= 0) {
      return;
    }

    // Получаем все тренировки группы в текущем месяце с заменой
    const substituteTrainings = await prisma.training.findMany({
      where: {
        groupId,
        tenantId,
        substituteTrainerId: { not: null },
        startTime: {
          gte: monthStart,
          lte: monthEnd
        },
        isCancelled: false
      },
      include: {
        substituteTrainer: true,
        attendances: {
          where: {
            status: 'PRESENT',
            shouldCharge: true
          }
        }
      }
    });

    if (substituteTrainings.length === 0) {
      return; // Нет тренировок с заменой
    }

    // Группируем тренировки по тренеру-замене
    const trainingsBySubstitute = new Map<string, typeof substituteTrainings>();
    for (const training of substituteTrainings) {
      if (training.substituteTrainerId) {
        if (!trainingsBySubstitute.has(training.substituteTrainerId)) {
          trainingsBySubstitute.set(training.substituteTrainerId, []);
        }
        trainingsBySubstitute.get(training.substituteTrainerId)!.push(training);
      }
    }

    // Рассчитываем зарплату для каждого тренера-замены
    for (const [substituteTrainerId, trainings] of trainingsBySubstitute.entries()) {
      // Проверяем, все ли клиенты оплатили
      const activeClients = group.memberships.map(m => m.client);
      const allPaymentsPaid = await Promise.all(
        activeClients.map(async (client) => {
          const payment = await prisma.payment.findFirst({
            where: {
              tenantId,
              clientId: client.id,
              groupId: group.id,
              isMonthlyPayment: true,
              status: 'paid',
              paidAt: {
                gte: monthStart,
                lte: monthEnd
              }
            }
          });
          return !!payment;
        })
      );

      const allPaid = allPaymentsPaid.every(paid => paid === true);
      if (!allPaid) {
        continue; // Не все клиенты оплатили, пропускаем этого тренера-замену
      }

      // Сумма платежей клиентов за текущий месяц
      const totalPaidAmount = activeClients.length * monthlyAmount;

      // Количество всех тренировок группы в текущем месяце (включая замены)
      const allGroupTrainings = await prisma.training.count({
        where: {
          groupId,
          tenantId,
          startTime: {
            gte: monthStart,
            lte: monthEnd
          },
          isCancelled: false
        }
      });

      if (allGroupTrainings === 0) {
        continue;
      }

      // Фактически проведенные тренировки заменой (с присутствующими клиентами)
      const conductedTrainings = trainings.filter(t => 
        t.attendances.length > 0
      ).length;

      if (conductedTrainings === 0) {
        continue;
      }

      // Формула: (Сумма платежей / 100 * процент) / кол-во тренировок * фактически проведенные
      const baseSalary = (totalPaidAmount / 100 * monthlyPercentage) / allGroupTrainings;
      const substituteSalary = baseSalary * conductedTrainings;

      if (substituteSalary > 0) {
        // Проверяем, не начислена ли уже зарплата за замену за этот месяц
        const existingSalary = await prisma.transaction.findFirst({
          where: {
            tenantId,
            trainerId: substituteTrainerId,
            type: 'trainer_substitute_salary',
            description: { contains: `Группа: ${group.name}` },
            createdAt: {
              gte: monthStart,
              lte: monthEnd
            }
          }
        });

        if (existingSalary) {
          continue; // Зарплата уже начислена
        }

        // Начисляем зарплату тренеру-замене
        const substituteTrainer = await prisma.trainer.findFirst({
          where: { id: substituteTrainerId, tenantId }
        });

        if (substituteTrainer) {
          const currentBalance = Number(substituteTrainer.balance || 0);
          const newBalance = currentBalance + substituteSalary;

          await prisma.trainer.update({
            where: { id: substituteTrainerId },
            data: { balance: newBalance }
          });

          // Создаем транзакцию
          await prisma.transaction.create({
            data: {
              type: 'trainer_substitute_salary',
              amount: substituteSalary,
              description: `Зарплата за замену в группе "${group.name}" (${conductedTrainings} тренировок)`,
              trainerId: substituteTrainerId,
              tenantId
            }
          });

          console.log(`Начислена зарплата за замену тренеру ${substituteTrainerId}: ${substituteSalary} руб. за группу ${group.name}`);
        }
      }
    }
  } catch (error) {
    console.error('Error calculating substitute trainer salaries:', error);
  }
}

export const deletePayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const tenantId = req.tenant?.id;
    if (!tenantId) {
      res.status(400).json({ success: false, error: 'Требуется организация' });
      return;
    }

    const payment = await prisma.payment.findFirst({
      where: { id, tenantId },
    });

    if (!payment) {
      res.status(404).json({
        success: false,
        error: 'Платёж не найден'
      });
      return;
    }

    // Откат связанных finance-op (баланс клиента, charge/income) через deleteOperation
    const linkedOps = await prisma.financeOperation.findMany({
      where: {
        tenantId,
        OR: [
          { paymentId: payment.id },
          { externalKey: `membership_charge:${payment.id}` },
        ],
      },
      select: { id: true },
    });

    let reversedViaOps = false;
    for (const op of linkedOps) {
      try {
        await FinanceService.deleteOperation(tenantId, op.id);
        reversedViaOps = true;
      } catch (err) {
        console.error('Finance op reverse on payment delete failed:', err);
      }
    }

    // Legacy: paid без income-op — откат ЗП и кредита кошелька вручную
    if (payment.status === 'paid' && !reversedViaOps) {
      await reverseForPayment({
        tenantId,
        paymentId: payment.id,
      }).catch((err) => console.error('Trainer salary reverse on payment delete failed:', err));
      const amt = Number(payment.amount);
      if (Number.isFinite(amt) && amt > 0) {
        await prisma.client
          .update({
            where: { id: payment.clientId },
            data: { balance: { decrement: amt } },
          })
          .catch((err) => console.error('Client balance reverse on payment delete failed:', err));
      }
    }

    // deleteOperation мог отменить платёж — удаляем запись, если ещё есть
    const still = await prisma.payment.findUnique({ where: { id } });
    if (still) {
      await prisma.transaction.deleteMany({ where: { paymentId: id, tenantId } }).catch(() => undefined);
      await prisma.payment.delete({ where: { id } });
    }

    res.json({
      success: true,
      message: 'Платёж успешно удалён'
    });
  } catch (error) {
    console.error('Delete payment error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось удалить платёж'
    });
  }
};

/**
 * Создает ежемесячные платежи для всех активных клиентов групп с ежемесячной оплатой
 */
export const createMonthlyPayments = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenantId = req.tenant?.id;
    if (!tenantId) {
      res.status(400).json({
        success: false,
        error: 'Требуется организация'
      });
      return;
    }

    const today = new Date();
    const currentDay = today.getDate();

    const groups = await prisma.group.findMany({
      where: {
        tenantId,
        isActive: true,
        OR: [
          { isMonthlyPayment: true, monthlyPaymentAmount: { not: null } },
          { membershipPlans: { some: { membership: { category: 'GROUP', isActive: true } } } },
        ],
      },
      include: {
        memberships: {
          where: {
            isActive: true,
            leftAt: null,
            isTrial: false,
          },
          include: {
            client: true
          }
        }
      }
    });

    const createdPayments = [];
    const errors = [];

    for (const group of groups) {
      const plan = await getGroupBillingPlan(group.id);
      if (!plan) continue;
      if (!isDayInPaymentWindow(currentDay, plan.paymentWindowStartDay, plan.paymentWindowEndDay)) {
        continue;
      }
      const monthlyAmount = plan.price;
      if (monthlyAmount <= 0) continue;

      for (const membership of group.memberships) {
        try {
          const result = await createOneMonthlyPayment({
            tenantId,
            group,
            membership,
            monthlyAmount,
            candidateDate: today,
          });
          if ('payment' in result && result.payment) {
            createdPayments.push(result.payment);
          }
        } catch (error: any) {
          console.error(`Error creating payment for client ${membership.clientId} and group ${group.id}:`, error);
          errors.push({
            clientId: membership.clientId,
            groupId: group.id,
            error: error.message
          });
        }
      }
    }

    res.json({
      success: true,
      data: {
        created: createdPayments.length,
        errors: errors.length,
        payments: createdPayments,
        errorDetails: errors
      },
      message: `Создано ежемесячных платежей: ${createdPayments.length}${errors.length > 0 ? `, ошибок: ${errors.length}` : ''}`
    });
  } catch (error) {
    console.error('Create monthly payments error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось создать ежемесячные платежи'
    });
  }
};

/**
 * Автоматическое создание ежемесячных платежей для всех тенантов
 * Используется в cron job
 */
export const createMonthlyPaymentsForAllTenants = async () => {
  try {
    console.log('[Cron] Starting automatic monthly payments creation...');

    const tenants = await prisma.tenant.findMany({
      where: { isActive: true },
    });

    let totalCreated = 0;
    let totalErrors = 0;
    let unpaidNotices = 0;
    const today = new Date();
    const currentDay = today.getDate();
    const periodKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;

    for (const tenant of tenants) {
      try {
        const groups = await prisma.group.findMany({
          where: {
            tenantId: tenant.id,
            isActive: true,
            OR: [
              { isMonthlyPayment: true, monthlyPaymentAmount: { not: null } },
              { membershipPlans: { some: { membership: { category: 'GROUP', isActive: true } } } },
            ],
          },
          include: {
            memberships: {
              where: {
                isActive: true,
                leftAt: null,
                isTrial: false,
              },
              include: { client: true },
            },
          },
        });

        for (const group of groups) {
          const plan = await getGroupBillingPlan(group.id);
          if (!plan) continue;
          const monthlyAmount = plan.price;
          if (monthlyAmount <= 0) continue;

          if (isDayInPaymentWindow(currentDay, plan.paymentWindowStartDay, plan.paymentWindowEndDay)) {
            for (const membership of group.memberships) {
              try {
                const result = await createOneMonthlyPayment({
                  tenantId: tenant.id,
                  group,
                  membership,
                  monthlyAmount,
                  candidateDate: today,
                });
                if ('payment' in result && result.payment) {
                  totalCreated++;
                }
              } catch (error: any) {
                console.error(
                  `[Cron] Error creating payment for tenant ${tenant.id}, client ${membership.clientId}, group ${group.id}:`,
                  error
                );
                totalErrors++;
              }
            }
          }

          // Уведомление о неоплате на следующий день после окна
          if (currentDay === unpaidNotifyDay(plan.paymentWindowEndDay)) {
            const unpaid = await prisma.payment.findMany({
              where: {
                tenantId: tenant.id,
                groupId: group.id,
                isMonthlyPayment: true,
                periodKey,
                status: { in: ['pending', 'overdue'] },
              },
              include: { client: true },
            });
            if (unpaid.length > 0) {
              const owners = await prisma.user.findMany({
                where: { tenantId: tenant.id, role: { in: ['OWNER', 'ADMIN'] }, isActive: true },
                select: { id: true },
              });
              for (const p of unpaid) {
                try {
                  const recipients: Array<{ actorType: 'USER' | 'CLIENT'; actorId: string }> = owners.map((u) => ({
                    actorType: 'USER' as const,
                    actorId: u.id,
                  }));
                  recipients.push({ actorType: 'CLIENT', actorId: p.clientId });
                  await fanoutNotification({
                    tenantId: tenant.id,
                    category: 'finance',
                    type: 'membership_unpaid',
                    title: 'Не оплачен абонемент',
                    body: `${p.client.lastName} ${p.client.firstName}: не оплачена ежемесячная оплата за ${periodKey} (${group.name})`,
                    data: { paymentId: p.id, groupId: group.id, periodKey, url: '/finance' },
                    eventType: 'finance',
                    recipients,
                    inboxOnly: false,
                  });
                  unpaidNotices++;
                } catch (e) {
                  console.error('[Cron] unpaid notice failed', e);
                }
              }
            }
          }
        }
      } catch (error: any) {
        console.error(`[Cron] Error processing tenant ${tenant.id}:`, error);
        totalErrors++;
      }
    }

    console.log(
      `[Cron] Monthly payments done. Created: ${totalCreated}, Errors: ${totalErrors}, Unpaid notices: ${unpaidNotices}`
    );
    return { created: totalCreated, errors: totalErrors, unpaidNotices };
  } catch (error) {
    console.error('[Cron] Create monthly payments error:', error);
    throw error;
  }
};

/**
 * Перерасчет ежемесячного платежа клиента
 */
export const recalculateMonthlyPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { newAmount } = req.body;

    // Проверяем права доступа (только OWNER или ADMIN)
    if (req.user?.role !== 'OWNER' && req.user?.role !== 'ADMIN') {
      res.status(403).json({
        success: false,
        error: 'Пересчитывать платежи могут только владельцы и администраторы'
      });
      return;
    }

    if (!newAmount || isNaN(Number(newAmount)) || Number(newAmount) <= 0) {
      res.status(400).json({
        success: false,
        error: 'Укажите корректную новую сумму'
      });
      return;
    }

    const payment = await prisma.payment.findFirst({
      where: {
        id,
        tenantId: req.tenant?.id,
        isMonthlyPayment: true
      }
    });

    if (!payment) {
      res.status(404).json({
        success: false,
        error: 'Ежемесячный платёж не найден'
      });
      return;
    }

    // Сохраняем оригинальную сумму, если она еще не сохранена
    const originalAmount = payment.originalAmount || payment.amount;
    const newAmountDecimal = Number(newAmount);

    const updatedPayment = await prisma.payment.update({
      where: { id },
      data: {
        amount: newAmountDecimal,
        originalAmount: originalAmount
      },
      include: {
        client: true,
        group: true
      }
    });

    res.json({
      success: true,
      data: updatedPayment,
      message: 'Платёж успешно пересчитан'
    });
  } catch (error) {
    console.error('Recalculate payment error:', error);
    res.status(500).json({
      success: false,
      error: 'Не удалось пересчитать платёж'
    });
  }
};

