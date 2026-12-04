import { prisma } from '../lib/prisma';
import { Response } from 'express';
import { AuthenticatedRequest, ApiResponse, SearchQuery, CreateClientData, UpdateClientData } from '../types';
import { asyncHandler } from '../middleware/errorHandler';
import { validate, validateQuery } from '../middleware/validation';
import { clientSchemas, commonSchemas } from '../middleware/validation';
import Joi from 'joi';
import * as XLSX from 'xlsx';
import multer from 'multer';
import { pickActiveMembershipSummary } from '../services/clientMembershipService';
import {
  assignClientToTrial,
  cleanupExpiredTrialMemberships,
} from '../services/trialMembershipService';
import {
  resolveCertificateUpdate,
  sanitizeClientCertificateFields,
} from '../utils/clientCertificates';
import { notifyAthleteCreated } from '../services/notificationDomainHooks';
import { normalizeEmail } from '../utils/identifier';
import { revokeSessionsOnVersionBump } from '../services/authSessionService';
import { FinanceService } from '../services/financeService';
import { getGroupBillingPlan } from '../services/groupMembershipBillingService';
import { toUserFacingError } from '../utils/userFacingError';

/** Контактные поля родителя без ЛК (пароль, sessionVersion и т.п.). */
function mapParentContactFields(parent: any, tenantId: string, opts?: { forCreate?: boolean }) {
  const rawEmail = typeof parent.email === 'string' ? parent.email.trim() : '';
  const email = rawEmail ? normalizeEmail(rawEmail) : null;
  const forCreate = Boolean(opts?.forCreate);

  const base: Record<string, unknown> = {
    fullName: String(parent.fullName || '').trim(),
    phone: parent.phone || null,
    email: email || null,
    workplace: parent.workplace || null,
    workplaceContact: parent.workplaceContact || null,
    tenantId,
    isApproved: true,
  };

  // При update не затираем поля, которых нет в payload (форма Clients их раньше не слала)
  if (forCreate || parent.relationType !== undefined) {
    base.relationType = parent.relationType || null;
  }
  if (forCreate || parent.isPrimaryContact !== undefined) {
    base.isPrimaryContact = Boolean(parent.isPrimaryContact);
  }

  return base as {
    fullName: string;
    phone: string | null;
    email: string | null;
    workplace: string | null;
    workplaceContact: string | null;
    relationType?: string | null;
    isPrimaryContact?: boolean;
    tenantId: string;
    isApproved: boolean;
  };
}

function parentPayloadId(parent: any): string | null {
  if (typeof parent?.id !== 'string' || !parent.id || parent.id.startsWith('new-')) {
    return null;
  }
  return parent.id;
}
/**
 * Approve parent account registration
 * Only OWNER or ADMIN can approve
 */
export const approveParentAccount = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { parentId } = req.params;
  const userId = req.user?.id;

  // Check if user has permission (OWNER or ADMIN only)
  if (req.user?.role !== 'OWNER' && req.user?.role !== 'ADMIN') {
    res.status(403).json({
      success: false,
      error: 'Только владелец или администратор могут подтверждать регистрацию родителей'
    });
    return;
  }

  // Find parent
  const parent = await prisma.parent.findFirst({
    where: {
      id: parentId,
      tenantId: tenantId
    },
    include: {
      client: true
    }
  });

  if (!parent) {
    res.status(404).json({
      success: false,
      error: 'Родитель не найден'
    });
    return;
  }

  if (!parent.password) {
    res.status(400).json({
      success: false,
      error: 'Родитель еще не зарегистрирован (не установлен пароль)'
    });
    return;
  }

  if (parent.isAccountApproved) {
    res.status(400).json({
      success: false,
      error: 'Аккаунт родителя уже подтвержден'
    });
    return;
  }

  // Approve parent account
  await prisma.parent.update({
    where: { id: parentId },
    data: {
      isAccountApproved: true,
      accountApprovedAt: new Date(),
      accountApprovedBy: userId || null
    }
  });

  res.json({
    success: true,
    message: 'Регистрация родителя успешно подтверждена'
  });
});

/**
 * Update client membership fee status
 * Only OWNER or ADMIN can update this field
 */
export const updateMembershipFeeStatus = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;
  const { membershipFeePaid } = req.body;
  const userId = req.user?.id;

  // Check if user has permission (OWNER or ADMIN only)
  if (req.user?.role !== 'OWNER' && req.user?.role !== 'ADMIN') {
    res.status(403).json({
      success: false,
      error: 'Только владелец или администратор могут изменять статус членского взноса'
    });
    return;
  }

  // Check if client exists and belongs to tenant
  const existingClient = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!existingClient) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  // Update membership fee status
  const updatedClient = await prisma.client.update({
    where: { id },
    data: {
      membershipFeePaid: membershipFeePaid === true,
      membershipFeePaidAt: membershipFeePaid === true ? new Date() : null,
      membershipFeePaidBy: membershipFeePaid === true ? userId : null
    },
    include: {
      parents: true
    }
  });

  res.json({
    success: true,
    data: updatedClient,
    message: membershipFeePaid ? 'Членский взнос отмечен как оплаченный' : 'Отметка о членском взносе снята'
  });
});

/**
 * Get all clients with pagination and search
 */
export const getClients = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { page = 1, limit = 10, search, sortBy = 'createdAt', sortOrder = 'desc' } = req.query as SearchQuery;

  if (tenantId) {
    await cleanupExpiredTrialMemberships(tenantId);
  }

  const skip = (parseInt(page.toString()) - 1) * parseInt(limit.toString());
  const take = parseInt(limit.toString());

  // Build where clause
  const where: any = {
    tenantId,
    isActive: true
  };

  if (req.user?.role === 'TRAINER') {
    const { getSeniorBranchIds } = await import('../utils/branchAccess');
    const seniorIds = await getSeniorBranchIds(req.user.id, tenantId);
    if (seniorIds.length > 0) {
      where.groupMemberships = {
        some: {
          isActive: true,
          group: {
            branchId: { in: seniorIds },
            isActive: true,
          },
        },
      };
    }
  }

  if (req.user?.role === 'PROMOTER') {
    where.createdByUserId = req.user.id;
  }

  if (search) {
    // PostgreSQL supports case-insensitive search
    where.OR = [
      { firstName: { contains: search, mode: 'insensitive' } },
      { lastName: { contains: search, mode: 'insensitive' } },
      { email: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search, mode: 'insensitive' } }
    ];
  }

  // Get clients with pagination — только поля списка (без жирных nested user)
  const [clients, total] = await Promise.all([
    prisma.client.findMany({
      where,
      skip,
      take,
      orderBy: { [sortBy]: sortOrder },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        middleName: true,
        email: true,
        phone: true,
        dateOfBirth: true,
        gender: true,
        photo: true,
        balance: true,
        isActive: true,
        athleteStatus: true,
        createdAt: true,
        updatedAt: true,
        tenantId: true,
        createdByUserId: true,
        personalDiscountType: true,
        personalDiscountValue: true,
        password: true,
        isAccountApproved: true,
        emailVerified: true,
        birthCertificate: true,
        medicalCertificate: true,
        parents: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            email: true,
            relationType: true,
            password: true,
          },
        },
        achievements: {
          orderBy: { date: 'desc' },
          take: 5,
          select: {
            id: true,
            title: true,
            date: true,
            type: true,
          },
        },
        groupMemberships: {
          where: { isActive: true },
          select: {
            id: true,
            groupId: true,
            isActive: true,
            isTrial: true,
            group: {
              select: {
                id: true,
                name: true,
                trainerId: true,
                branchId: true,
                isMonthlyPayment: true,
                monthlyPaymentAmount: true,
                branch: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        clientMemberships: {
          where: { isActive: true },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            membershipId: true,
            visitsUsed: true,
            visitsTotal: true,
            endDate: true,
            isActive: true,
            membership: {
              select: { id: true, name: true, type: true },
            },
          },
        },
      },
    }),
    prisma.client.count({ where })
  ]);

  // Calculate debt for each client (overdue payments) - оптимизировано: один запрос вместо N
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Загружаем все просроченные платежи одним запросом
  const clientIds = clients.map(c => c.id);
  const allOverduePayments = clientIds.length > 0 ? await prisma.payment.findMany({
    where: {
      clientId: { in: clientIds },
      tenantId,
      status: { not: 'paid' },
      dueDate: { lt: today }
    },
    select: {
      id: true,
      clientId: true,
      amount: true,
      group: {
        select: {
          id: true,
          name: true
        }
      }
    }
  }) : [];

  // Группируем платежи по clientId
  const paymentsByClient = allOverduePayments.reduce((acc, payment) => {
    if (!acc[payment.clientId]) {
      acc[payment.clientId] = [];
    }
    acc[payment.clientId].push(payment);
    return acc;
  }, {} as Record<string, typeof allOverduePayments>);

  // Баланс как в «Финансы → Операции клиентов» (не сырой Client.balance)
  const financeBalances = await FinanceService.clientMembershipBalances(
    tenantId!,
    clientIds
  );

  const groupIds = [
    ...new Set(
      clients.flatMap((c) =>
        (c.groupMemberships || []).map((gm: any) => gm.groupId || gm.group?.id).filter(Boolean)
      )
    ),
  ] as string[];

  const groupBillingByGroupId = new Map<string, { name: string }>();
  await Promise.all(
    groupIds.map(async (gid) => {
      const plan = await getGroupBillingPlan(gid);
      if (plan) groupBillingByGroupId.set(gid, { name: plan.membershipName });
    })
  );

  const now = new Date();
  const upcomingTrainings =
    groupIds.length > 0
      ? await prisma.training.findMany({
          where: {
            tenantId,
            groupId: { in: groupIds },
            startTime: { gte: now },
            isCancelled: false,
          },
          orderBy: { startTime: 'asc' },
          take: Math.min(groupIds.length * 3, 300),
          select: {
            id: true,
            groupId: true,
            startTime: true,
            endTime: true,
            title: true,
          },
        })
      : [];

  const nextByGroup = new Map<string, (typeof upcomingTrainings)[0]>();
  for (const t of upcomingTrainings) {
    if (t.groupId && !nextByGroup.has(t.groupId)) nextByGroup.set(t.groupId, t);
  }

  const clientsWithDebt = clients.map((client) => {
    // Find overdue payments for this client
    const overduePayments = paymentsByClient[client.id] || [];

    const totalDebt = overduePayments.reduce((sum, payment) => {
      return sum + Number(payment.amount);
    }, 0);

    const { password, ...clientSafe } = client as typeof client & { password?: string | null };
    const parentsSafe = (client.parents || []).map((p: any) => {
      const { password: parentPassword, ...parentRest } = p;
      return {
        ...parentRest,
        hasPassword: Boolean(parentPassword),
      };
    });

    const walletBalance = Number((clientSafe as any).balance ?? 0);
    const balance = financeBalances.has(client.id)
      ? financeBalances.get(client.id)!
      : walletBalance;

    const activeGms = (client.groupMemberships || []).filter(
      (gm: any) => gm.isActive && !gm.isTrial
    );
    let nextTraining: {
      id: string;
      startTime: Date;
      endTime: Date | null;
      title: string | null;
      groupId: string | null;
    } | null = null;
    let onGroupBilling = false;
    let groupBillingPlanName: string | null = null;
    for (const gm of activeGms) {
      const gid = gm.groupId || gm.group?.id;
      const cand = gid ? nextByGroup.get(gid) : undefined;
      if (cand && (!nextTraining || cand.startTime < nextTraining.startTime)) {
        nextTraining = cand as any;
      }
      if (gid && groupBillingByGroupId.has(gid)) {
        onGroupBilling = true;
        if (!groupBillingPlanName) {
          groupBillingPlanName = groupBillingByGroupId.get(gid)!.name;
        }
      }
    }
    // nextTraining: also consider trial groups for schedule hint
    for (const gm of (client.groupMemberships || []).filter((g: any) => g.isActive)) {
      const gid = gm.groupId || gm.group?.id;
      const cand = gid ? nextByGroup.get(gid) : undefined;
      if (!cand) continue;
      if (!nextTraining || cand.startTime < nextTraining.startTime) {
        nextTraining = cand as any;
      }
    }

    return {
      ...sanitizeClientCertificateFields(clientSafe as any),
      // Decimal → number; значение = remaining из membershipSummary
      balance,
      parents: parentsSafe,
      hasPassword: Boolean(password),
      password: undefined,
      debt: totalDebt,
      overduePaymentsCount: overduePayments.length,
      activeMembership: pickActiveMembershipSummary(client.clientMemberships || []),
      onGroupBilling,
      groupBillingPlanName,
      nextTraining,
      isVip: Boolean((client.achievements || []).length >= 1),
      source: (client as any).createdByUserId ? 'promoter' : 'manual',
    };
  });

  res.json({
    success: true,
    data: clientsWithDebt,
    pagination: {
      page: parseInt(page.toString()),
      limit: parseInt(limit.toString()),
      total,
      totalPages: Math.ceil(total / parseInt(limit.toString()))
    }
  });
});

/**
 * Get client by ID
 */
export const getClient = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;

  if (tenantId) {
    await cleanupExpiredTrialMemberships(tenantId);
  }

  const client = await prisma.client.findFirst({
    where: {
      id,
      tenantId
    },
    include: {
      parents: true,
      achievements: {
        orderBy: { date: 'desc' }
      },
      clientMemberships: {
        where: { isActive: true },
        include: {
          membership: true
        },
        orderBy: { createdAt: 'desc' }
      },
      groupMemberships: {
        include: {
          group: {
            include: {
              trainer: {
                include: { user: true }
              },
              branch: true
            }
          }
        }
      },
      attendances: {
        include: {
          training: {
            include: {
              group: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: 20
      }
    }
  });

  if (!client) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  if (
    req.user?.role === 'PROMOTER' &&
    (client as any).createdByUserId !== req.user.id
  ) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  const { password, ...clientSafe } = client as typeof client & { password?: string | null };
  const parentsSafe = (client.parents || []).map((p: any) => {
    const { password: parentPassword, ...parentRest } = p;
    return { ...parentRest, hasPassword: Boolean(parentPassword) };
  });

  res.json({
    success: true,
    data: {
      ...sanitizeClientCertificateFields(clientSafe as any),
      parents: parentsSafe,
      hasPassword: Boolean(password),
      password: undefined,
      activeMembership: pickActiveMembershipSummary(client.clientMemberships || []),
    }
  });
});

/**
 * Create new client
 */
export const createClient = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const clientData: CreateClientData = req.body;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  // Извлекаем родителей и сертификаты (data URL → диск после create)
  const { parents, birthCertificate, medicalCertificate, ...clientFields } = clientData as any;

  const isPromoter = req.user?.role === 'PROMOTER';

  // PROMOTER может создавать только ограниченный набор полей.
  // Статус спортсмена не выбирает — всегда active; без группы в CRM отображается как «Лид».
  const allowedPromoterFields = isPromoter
    ? {
        firstName: clientFields.firstName,
        lastName: clientFields.lastName,
        gender: clientFields.gender || null,
        phone: clientFields.phone || null,
        athleteStatus: 'active',
        dateOfBirth: clientData.dateOfBirth ? new Date(clientData.dateOfBirth) : undefined,
      }
    : null;

  // Преобразуем dateOfBirth в правильный формат DateTime
  const processedData = isPromoter
    ? {
        ...allowedPromoterFields!,
        tenantId,
        createdByUserId: req.user!.id,
        birthCertificate: null as string | null,
        medicalCertificate: null as string | null,
      }
    : {
        ...clientFields,
        tenantId,
        dateOfBirth: clientData.dateOfBirth ? new Date(clientData.dateOfBirth) : undefined,
        birthCertificate: null as string | null,
        medicalCertificate: null as string | null,
        createdByUserId: req.user?.id || null,
      };

  // Создаем родителей без токенов подтверждения и без ЛК-полей из payload
  const parentsData =
    !isPromoter && parents && parents.length > 0
      ? parents.map((parent: any) => mapParentContactFields(parent, tenantId, { forCreate: true }))
      : undefined;

  // Создаем клиента вместе с родителями
  let client = await prisma.client.create({
    data: {
      ...processedData,
      parents: parentsData
        ? {
            create: parentsData,
          }
        : undefined,
    },
    include: {
      parents: true,
      tenant: true,
    },
  });

  try {
    if (!isPromoter) {
      const birthPath = resolveCertificateUpdate(
        tenantId,
        client.id,
        'birth',
        birthCertificate,
        null
      );
      const medicalPath = resolveCertificateUpdate(
        tenantId,
        client.id,
        'medical',
        medicalCertificate,
        null
      );
      if (birthPath || medicalPath) {
        client = await prisma.client.update({
          where: { id: client.id },
          data: {
            ...(birthPath !== undefined ? { birthCertificate: birthPath } : {}),
            ...(medicalPath !== undefined ? { medicalCertificate: medicalPath } : {}),
          },
          include: { parents: true, tenant: true },
        });
      }
    }
  } catch (e: any) {
    console.error('Certificate save on create failed:', e);
    res.status(400).json({
      success: false,
      error: e?.message || 'Не удалось сохранить файл документа',
    });
    return;
  }

  void notifyAthleteCreated({
    tenantId,
    clientId: client.id,
    firstName: client.firstName,
    lastName: client.lastName,
    middleName: (client as any).middleName,
    createdByUserId: req.user?.id,
    branchId: (client as any).branchId || null,
  }).catch((err) => console.error('[Notifications] athlete_created:', err));

  try {
    const { emitTenantRealtime } = await import('../services/realtimeBus');
    emitTenantRealtime(tenantId, {
      entity: 'clients',
      action: 'created',
      id: client.id,
    });
  } catch (e) {
    console.warn('[realtime] client created emit failed', e);
  }

  res.status(201).json({
    success: true,
    data: sanitizeClientCertificateFields(client as any),
    message: 'Клиент успешно создан'
  });
});

/**
 * Update client
 */
export const updateClient = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;
  const updateData: UpdateClientData = req.body;

  // Check if client exists and belongs to tenant
  const existingClient = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!existingClient) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  // Извлекаем родителей из данных обновления
  const { parents, birthCertificate, medicalCertificate, ...clientFields } = updateData as any;

  // Преобразуем dateOfBirth в правильный формат DateTime
  const processedData: any = {
    ...clientFields,
    dateOfBirth: updateData.dateOfBirth ? new Date(updateData.dateOfBirth) : undefined
  };

  if ('personalDiscountType' in clientFields) {
    const t = clientFields.personalDiscountType;
    processedData.personalDiscountType =
      t === 'percent' || t === 'fixed' ? t : null;
  }
  if ('personalDiscountValue' in clientFields) {
    const v = clientFields.personalDiscountValue;
    if (v === null || v === undefined || v === ('' as any)) {
      processedData.personalDiscountValue = null;
    } else {
      const num = Number(v);
      processedData.personalDiscountValue = Number.isFinite(num) ? num : null;
    }
  }
  if (!processedData.personalDiscountType) {
    processedData.personalDiscountValue = null;
  }

  try {
    if (birthCertificate !== undefined) {
      processedData.birthCertificate = resolveCertificateUpdate(
        tenantId!,
        id,
        'birth',
        birthCertificate,
        existingClient.birthCertificate
      );
      if (processedData.birthCertificate === undefined) {
        delete processedData.birthCertificate;
      }
    }
    if (medicalCertificate !== undefined) {
      processedData.medicalCertificate = resolveCertificateUpdate(
        tenantId!,
        id,
        'medical',
        medicalCertificate,
        existingClient.medicalCertificate
      );
      if (processedData.medicalCertificate === undefined) {
        delete processedData.medicalCertificate;
      }
    }
  } catch (e: any) {
    res.status(400).json({
      success: false,
      error: e?.message || 'Не удалось сохранить файл документа',
    });
    return;
  }

  const client = await prisma.$transaction(async (tx) => {
    // Родителей обновляем upsert'ом, чтобы не сбрасывать пароль/ЛК
    if (parents !== undefined) {
      const existing = await tx.parent.findMany({
        where: { clientId: id, tenantId },
        select: { id: true },
      });
      const existingIds = new Set(existing.map((p) => p.id));
      const keepIds = new Set<string>();

      for (const parent of parents) {
        const pid = parentPayloadId(parent);

        if (pid && existingIds.has(pid)) {
          keepIds.add(pid);
          const contact = mapParentContactFields(parent, tenantId!);
          const updateData: Record<string, unknown> = {
            fullName: contact.fullName,
            phone: contact.phone,
            email: contact.email,
            workplace: contact.workplace,
            workplaceContact: contact.workplaceContact,
            isApproved: true,
          };
          if (contact.relationType !== undefined) {
            updateData.relationType = contact.relationType;
          }
          if (contact.isPrimaryContact !== undefined) {
            updateData.isPrimaryContact = contact.isPrimaryContact;
          }
          await tx.parent.update({
            where: { id: pid },
            data: updateData,
          });
        } else {
          const contact = mapParentContactFields(parent, tenantId!, { forCreate: true });
          await tx.parent.create({
            data: {
              ...contact,
              clientId: id,
            },
          });
        }
      }

      const toDelete = [...existingIds].filter((eid) => !keepIds.has(eid));
      if (toDelete.length > 0) {
        await tx.parent.deleteMany({
          where: { id: { in: toDelete }, clientId: id, tenantId },
        });
      }
    }

    return tx.client.update({
      where: { id },
      data: processedData,
      include: {
        parents: true,
        tenant: true,
      },
    });
  });

  try {
    const { emitTenantRealtime } = await import('../services/realtimeBus');
    emitTenantRealtime(tenantId, {
      entity: 'clients',
      action: 'updated',
      id: client.id,
    });
  } catch (e) {
    console.warn('[realtime] client updated emit failed', e);
  }

  res.json({
    success: true,
    data: sanitizeClientCertificateFields(client as any),
    message: 'Клиент успешно обновлён'
  });
});

/**
 * Delete client (soft delete)
 */
/**
 * Approve client account (for personal cabinet access)
 * Only OWNER, ADMIN, or TRAINER can approve
 */
export const approveClientAccount = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;
  const userId = req.user?.id;

  // Check if user has permission
  if (req.user?.role !== 'OWNER' && req.user?.role !== 'ADMIN' && req.user?.role !== 'TRAINER') {
    res.status(403).json({
      success: false,
      error: 'Только владелец, администратор или тренер могут подтверждать аккаунты клиентов'
    });
    return;
  }

  // Check if client exists and belongs to tenant
  const existingClient = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!existingClient) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  if (!existingClient.password) {
    res.status(400).json({
      success: false,
      error: 'Клиент ещё не зарегистрирован'
    });
    return;
  }

  if (existingClient.isAccountApproved) {
    res.status(400).json({
      success: false,
      error: 'Аккаунт клиента уже одобрен'
    });
    return;
  }

  // Approve client account
  const updatedClient = await prisma.client.update({
    where: { id },
    data: {
      isAccountApproved: true,
      accountApprovedAt: new Date(),
      accountApprovedBy: userId || null
    }
  });

  try {
    const { emitTenantRealtime } = await import('../services/realtimeBus');
    emitTenantRealtime(tenantId, {
      entity: 'clients',
      action: 'updated',
      id,
    });
  } catch (e) {
    console.warn('[realtime] client approved emit failed', e);
  }

  res.json({
    success: true,
    data: updatedClient,
    message: 'Аккаунт клиента успешно одобрен'
  });
});

/**
 * Reject client account registration: clear password so they can register again.
 */
export const rejectClientAccount = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;

  if (req.user?.role !== 'OWNER' && req.user?.role !== 'ADMIN' && req.user?.role !== 'TRAINER') {
    res.status(403).json({
      success: false,
      error: 'Только владелец, администратор или тренер могут отклонять аккаунты клиентов'
    });
    return;
  }

  const existingClient = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!existingClient) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  if (!existingClient.password) {
    res.status(400).json({
      success: false,
      error: 'Клиент ещё не зарегистрирован'
    });
    return;
  }

  if (existingClient.isAccountApproved) {
    res.status(400).json({
      success: false,
      error: 'Нельзя отклонить уже одобренный аккаунт'
    });
    return;
  }

  const updatedClient = await prisma.client.update({
    where: { id },
    data: {
      password: null,
      isAccountApproved: false,
      accountApprovedAt: null,
      accountApprovedBy: null,
      sessionVersion: { increment: 1 },
    }
  });
  await revokeSessionsOnVersionBump('CLIENT', id);

  const { password: _pw, ...safe } = updatedClient as typeof updatedClient & { password?: string | null };

  res.json({
    success: true,
    data: { ...safe, hasPassword: false, password: undefined },
    message: 'Регистрация клиента отклонена'
  });
});

export const getClientDeletionImpact = asyncHandler(
  async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
    const { tenantId } = req;
    const { id } = req.params;
    const existing = await prisma.client.findFirst({ where: { id, tenantId }, select: { id: true } });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Клиент не найден' });
      return;
    }
    const { getClientDeletionImpact: impact } = await import('../services/deletionPurgeService');
    const data = await impact(tenantId!, id);
    res.json({ success: true, data });
  }
);

export const deleteClient = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;

  // Check if client exists and belongs to tenant
  const existingClient = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!existingClient) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  const { parseSchoolPurge, purgeOnClientDelete } = await import('../services/deletionPurgeService');
  const purge = parseSchoolPurge(req.body);
  // Финансы / платежи / абонементы никогда не чистим при удалении клиента
  await purgeOnClientDelete(tenantId!, id, purge);

  await prisma.client.update({
    where: { id },
    data: { isActive: false, sessionVersion: { increment: 1 } }
  });
  await revokeSessionsOnVersionBump('CLIENT', id);

  try {
    const { emitTenantRealtime } = await import('../services/realtimeBus');
    emitTenantRealtime(tenantId, {
      entity: 'clients',
      action: 'deleted',
      id,
    });
  } catch (e) {
    console.warn('[realtime] client deleted emit failed', e);
  }

  res.json({
    success: true,
    message: 'Клиент успешно удалён'
  });
});

/**
 * Add achievement to client
 */
export const addAchievement = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;
  const { title, description, date, type } = req.body;

  // Check if client exists and belongs to tenant
  const client = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!client) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  const achievement = await prisma.achievement.create({
    data: {
      title,
      description,
      date: new Date(date),
      type,
      clientId: id
    }
  });

  res.status(201).json({
    success: true,
    data: achievement,
    message: 'Достижение успешно добавлено'
  });
});

/**
 * Remove achievement from client
 */
export const removeAchievement = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id, achievementId } = req.params;

  // Check if client exists and belongs to tenant
  const client = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!client) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  // Check if achievement belongs to client
  const achievement = await prisma.achievement.findFirst({
    where: {
      id: achievementId,
      clientId: id
    }
  });

  if (!achievement) {
    res.status(404).json({
      success: false,
      error: 'Достижение не найдено'
    });
    return;
  }

  await prisma.achievement.delete({
    where: { id: achievementId }
  });

  res.json({
    success: true,
    message: 'Достижение успешно удалено'
  });
});

/**
 * Get client statistics
 */
export const getClientStats = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;

  // Check if client exists and belongs to tenant
  const client = await prisma.client.findFirst({
    where: { id, tenantId }
  });

  if (!client) {
    res.status(404).json({
      success: false,
      error: 'Клиент не найден'
    });
    return;
  }

  const [totalTrainings, presentCount, achievementsCount, activeMemberships] = await Promise.all([
    prisma.attendance.count({
      where: { clientId: id }
    }),
    prisma.attendance.count({
      where: { clientId: id, status: 'PRESENT' }
    }),
    prisma.achievement.count({
      where: { clientId: id }
    }),
    prisma.payment.count({
      where: {
        clientId: id,
        status: 'paid',
        type: 'membership'
      }
    })
  ]);

  const attendanceRate = totalTrainings > 0 ? (presentCount / totalTrainings) * 100 : 0;

  res.json({
    success: true,
    data: {
      totalTrainings,
      presentCount,
      attendanceRate: Math.round(attendanceRate * 100) / 100,
      achievementsCount,
      activeMemberships
    }
  });
});

/**
 * Download Excel template for importing clients
 */
export const downloadClientTemplate = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  // Create empty template with headers and example row
  const templateData = [
    {
      '№': 1,
      'Имя': 'Иван',
      'Фамилия': 'Иванов',
      'Отчество': 'Иванович',
      'Email ребенка': 'ivan@example.com',
      'Телефон ребенка': '+79001234567',
      'Дата рождения': '01.01.2010',
      'Пол': 'Мужской',
      'Адрес проживания': 'г. Москва, ул. Примерная, д. 1',
      'Номер свидетельства о рождении': 'I-МУ 123456',
      'Номер справки': 'СП-123456',
      'Место учебы/дет.сада': 'Школа №1',
      'Родитель 1 - ФИО': 'Иванова Мария Петровна',
      'Родитель 1 - Телефон': '+79007654321',
      'Родитель 1 - Email': 'maria@example.com',
      'Родитель 1 - Место работы': 'ООО "Компания"',
      'Родитель 1 - Контакт на работе': '+74951234567',
      'Родитель 2 - ФИО': '',
      'Родитель 2 - Телефон': '',
      'Родитель 2 - Email': '',
      'Родитель 2 - Место работы': '',
      'Родитель 2 - Контакт на работе': '',
      'Дата создания': ''
    }
  ];

  // Create workbook and worksheet
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(templateData);

  // Set column widths
  const columnWidths = [
    { wch: 5 },   // №
    { wch: 15 },  // Имя
    { wch: 15 },  // Фамилия
    { wch: 15 },  // Отчество
    { wch: 25 },  // Email ребенка
    { wch: 18 },  // Телефон ребенка
    { wch: 15 },  // Дата рождения
    { wch: 12 },  // Пол
    { wch: 30 },  // Адрес
    { wch: 25 },  // Свидетельство
    { wch: 15 },  // Справка
    { wch: 25 },  // Место учебы
    { wch: 25 },  // Родитель 1 - ФИО
    { wch: 18 },  // Родитель 1 - Телефон
    { wch: 25 },  // Родитель 1 - Email
    { wch: 25 },  // Родитель 1 - Работа
    { wch: 25 },  // Родитель 1 - Контакт
    { wch: 25 },  // Родитель 2 - ФИО
    { wch: 18 },  // Родитель 2 - Телефон
    { wch: 25 },  // Родитель 2 - Email
    { wch: 25 },  // Родитель 2 - Работа
    { wch: 25 },  // Родитель 2 - Контакт
    { wch: 15 }   // Дата создания
  ];
  worksheet['!cols'] = columnWidths;

  XLSX.utils.book_append_sheet(workbook, worksheet, 'Шаблон');

  // Generate Excel file buffer
  const excelBuffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  // Set response headers
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename=template_import_clients.xlsx');

  res.send(excelBuffer);
});

/**
 * Export clients to Excel
 */
export const exportClients = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { tenantId } = req;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  // Get all clients with parents
  const clients = await prisma.client.findMany({
    where: {
      tenantId,
      isActive: true
    },
    include: {
      parents: true
    },
    orderBy: {
      createdAt: 'desc'
    }
  });

  // Prepare data for Excel
  const excelData = clients.map((client, index) => {
    const parents = client.parents || [];
    const parent1 = parents[0] || {};
    const parent2 = parents[1] || {};

    return {
      '№': index + 1,
      'Имя': client.firstName || '',
      'Фамилия': client.lastName || '',
      'Отчество': client.middleName || '',
      'Email ребенка': client.email || '',
      'Телефон ребенка': client.phone || '',
      'Дата рождения': client.dateOfBirth ? new Date(client.dateOfBirth).toLocaleDateString('ru-RU') : '',
      'Пол': client.gender === 'male' ? 'Мужской' : client.gender === 'female' ? 'Женский' : client.gender || '',
      'Адрес проживания': client.address || '',
      'Номер свидетельства о рождении': client.birthCertificateNumber || '',
      'Номер справки': client.medicalCertificateNumber || '',
      'Место учебы/дет.сада': client.schoolOrKindergarten || '',
      'Родитель 1 - ФИО': parent1.fullName || '',
      'Родитель 1 - Телефон': parent1.phone || '',
      'Родитель 1 - Email': parent1.email || '',
      'Родитель 1 - Место работы': parent1.workplace || '',
      'Родитель 1 - Контакт на работе': parent1.workplaceContact || '',
      'Родитель 2 - ФИО': parent2.fullName || '',
      'Родитель 2 - Телефон': parent2.phone || '',
      'Родитель 2 - Email': parent2.email || '',
      'Родитель 2 - Место работы': parent2.workplace || '',
      'Родитель 2 - Контакт на работе': parent2.workplaceContact || '',
      'Дата создания': new Date(client.createdAt).toLocaleDateString('ru-RU')
    };
  });

  // Create workbook and worksheet
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(excelData);

  // Set column widths
  const columnWidths = [
    { wch: 5 },   // №
    { wch: 15 },  // Имя
    { wch: 15 },  // Фамилия
    { wch: 15 },  // Отчество
    { wch: 25 },  // Email ребенка
    { wch: 18 },  // Телефон ребенка
    { wch: 15 },  // Дата рождения
    { wch: 12 },  // Пол
    { wch: 30 },  // Адрес
    { wch: 25 },  // Свидетельство
    { wch: 15 },  // Справка
    { wch: 25 },  // Место учебы
    { wch: 25 },  // Родитель 1 - ФИО
    { wch: 18 },  // Родитель 1 - Телефон
    { wch: 25 },  // Родитель 1 - Email
    { wch: 25 },  // Родитель 1 - Работа
    { wch: 25 },  // Родитель 1 - Контакт
    { wch: 25 },  // Родитель 2 - ФИО
    { wch: 18 },  // Родитель 2 - Телефон
    { wch: 25 },  // Родитель 2 - Email
    { wch: 25 },  // Родитель 2 - Работа
    { wch: 25 },  // Родитель 2 - Контакт
    { wch: 15 }   // Дата создания
  ];
  worksheet['!cols'] = columnWidths;

  XLSX.utils.book_append_sheet(workbook, worksheet, 'Клиенты');

  // Generate Excel file buffer
  const excelBuffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  // Set response headers
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename=clients_${new Date().toISOString().split('T')[0]}.xlsx`);

  res.send(excelBuffer);
});

/**
 * Import clients from Excel
 */
export const importClients = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;

  if (!tenantId) {
    res.status(400).json({
      success: false,
      error: 'Требуется организация'
    });
    return;
  }

  if (!req.file) {
    res.status(400).json({
      success: false,
      error: 'Требуется файл Excel'
    });
    return;
  }

  try {
    // Read Excel file
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data = XLSX.utils.sheet_to_json(worksheet);

    const results = {
      success: 0,
      errors: [] as Array<{ row: number; error: string }>,
      total: data.length
    };

    // Process each row
    for (let i = 0; i < data.length; i++) {
      const row = data[i] as any;
      const rowNumber = i + 2; // +2 because Excel rows start from 1 and we have header

      try {
        // Map Excel columns to client data
        const clientData: CreateClientData = {
          firstName: row['Имя']?.toString().trim() || '',
          lastName: row['Фамилия']?.toString().trim() || '',
          middleName: row['Отчество']?.toString().trim() || undefined,
          email: row['Email ребенка']?.toString().trim() || undefined,
          phone: row['Телефон ребенка']?.toString().trim() || undefined,
          dateOfBirth: row['Дата рождения'] ? parseDate(row['Дата рождения']) : undefined,
          gender: parseGender(row['Пол']?.toString().trim()),
          address: row['Адрес проживания']?.toString().trim() || undefined,
          birthCertificateNumber: row['Номер свидетельства о рождении']?.toString().trim() || undefined,
          medicalCertificateNumber: row['Номер справки']?.toString().trim() || undefined,
          schoolOrKindergarten: row['Место учебы/дет.сада']?.toString().trim() || undefined,
          parents: []
        };

        // Validate required fields
        if (!clientData.firstName || !clientData.lastName) {
          results.errors.push({
            row: rowNumber,
            error: 'Имя и Фамилия обязательны'
          });
          continue;
        }

        // Add parents if provided
        const parents = [];
        if (row['Родитель 1 - ФИО']?.toString().trim()) {
          parents.push({
            fullName: row['Родитель 1 - ФИО'].toString().trim(),
            phone: row['Родитель 1 - Телефон']?.toString().trim() || undefined,
            email: row['Родитель 1 - Email']?.toString().trim() || undefined,
            workplace: row['Родитель 1 - Место работы']?.toString().trim() || undefined,
            workplaceContact: row['Родитель 1 - Контакт на работе']?.toString().trim() || undefined
          });
        }
        if (row['Родитель 2 - ФИО']?.toString().trim()) {
          parents.push({
            fullName: row['Родитель 2 - ФИО'].toString().trim(),
            phone: row['Родитель 2 - Телефон']?.toString().trim() || undefined,
            email: row['Родитель 2 - Email']?.toString().trim() || undefined,
            workplace: row['Родитель 2 - Место работы']?.toString().trim() || undefined,
            workplaceContact: row['Родитель 2 - Контакт на работе']?.toString().trim() || undefined
          });
        }
        clientData.parents = parents.length > 0 ? parents : undefined;

        // Create client
        const { parents: parentsData, ...clientFields } = clientData;
        const processedData = {
          ...clientFields,
          tenantId,
          dateOfBirth: clientData.dateOfBirth ? new Date(clientData.dateOfBirth) : undefined
        };

        await prisma.client.create({
          data: {
            ...processedData,
            parents: parentsData && parentsData.length > 0 ? {
              create: parentsData.map((parent: any) =>
                mapParentContactFields(parent, tenantId, { forCreate: true })
              )
            } : undefined
          }
        });

        results.success++;
      } catch (error: any) {
        results.errors.push({
          row: rowNumber,
          error: toUserFacingError(error, 'Неизвестная ошибка')
        });
      }
    }

    res.json({
      success: true,
      data: results,
      message: `Импортировано ${results.success} из ${results.total} клиентов`
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: toUserFacingError(error, 'Ошибка при обработке Excel файла')
    });
  }
});

/**
 * Записать клиента на пробное занятие (временное членство в группе).
 */
export const assignClientTrial = asyncHandler(async (req: AuthenticatedRequest, res: Response<ApiResponse>) => {
  const { tenantId } = req;
  const { id } = req.params;
  const { trainingId } = req.body || {};

  if (!tenantId) {
    res.status(400).json({ success: false, error: 'Требуется организация' });
    return;
  }
  if (!trainingId || typeof trainingId !== 'string') {
    res.status(400).json({ success: false, error: 'Укажите тренировку для пробного занятия' });
    return;
  }

  try {
    const membership = await assignClientToTrial({
      tenantId,
      clientId: id,
      trainingId,
    });
    res.status(201).json({
      success: true,
      data: membership,
      message: 'Клиент записан на пробное занятие',
    });
  } catch (err: any) {
    const status = err?.status || 500;
    res.status(status).json({
      success: false,
      error: toUserFacingError(err, 'Не удалось записать на пробное занятие'),
    });
  }
});

// Helper functions
function parseDate(dateStr: string): string | undefined {
  if (!dateStr) return undefined;
  
  // Try different date formats
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) {
    // Try parsing Russian date format (DD.MM.YYYY)
    const parts = dateStr.split('.');
    if (parts.length === 3) {
      const parsed = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
      if (!isNaN(parsed.getTime())) {
        return parsed.toISOString().split('T')[0];
      }
    }
    return undefined;
  }
  return date.toISOString().split('T')[0];
}

function parseGender(genderStr?: string): string | undefined {
  if (!genderStr) return undefined;
  const lower = genderStr.toLowerCase();
  if (lower.includes('муж') || lower === 'male' || lower === 'м') return 'male';
  if (lower.includes('жен') || lower === 'female' || lower === 'ж') return 'female';
  if (lower.includes('друг') || lower === 'other') return 'other';
  return undefined;
}

// Multer configuration for file upload
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
        file.mimetype === 'application/vnd.ms-excel' ||
        file.originalname.endsWith('.xlsx') ||
        file.originalname.endsWith('.xls')) {
      cb(null, true);
    } else {
      cb(new Error('Только файлы Excel (.xlsx, .xls) разрешены'));
    }
  }
});

// Validation middleware
export const validateCreateClient = validate(clientSchemas.create);
export const validateUpdateClient = validate(clientSchemas.update);
export const validateClientQuery = validateQuery(
  Joi.object({
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(10000).default(10),
    sortBy: Joi.string().optional(),
    sortOrder: Joi.string().valid('asc', 'desc').default('asc'),
    search: Joi.string().optional(),
    filter: Joi.string().optional()
  })
);
