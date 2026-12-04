import { prisma } from '../lib/prisma';
import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { ApiResponse } from '../types';
import { asyncHandler } from '../middleware/errorHandler';
import { BCRYPT_ROUNDS, LOGIN_FAILED_MESSAGE } from '../constants/security';
import {
  resolveCertificateUpdate,
  sanitizeClientCertificateFields,
} from '../utils/clientCertificates';
import { maybeSetAuthCookies } from '../middleware/authCookies';
import {
  createAuthSession,
  extractSessionMeta,
  expiresAtFromTtl,
  revokeOtherAuthSessions,
} from '../services/authSessionService';
import { normalizeEmail } from '../utils/identifier';

function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

function phonesMatchExact(
  a: string | null | undefined,
  bNorm: string | null
): boolean {
  if (!bNorm) return false;
  const aNorm = normalizePhone(a);
  return Boolean(aNorm && aNorm === bNorm);
}

type PortalClientResolve =
  | { ok: true; clientId: string; tenantId: string; userType?: string }
  | { ok: false; status: 401 | 403; error: string };

/** Разрешённые clientId для portal-токена (сам клиент / linked / дети родителя). */
async function resolvePortalClientId(req: Request): Promise<PortalClientResolve> {
  const authClientId = (req as any).client?.id as string | undefined;
  const authParentId = (req as any).parent?.id as string | undefined;
  const userType = (req as any).userType as string | undefined;
  const tenantId = ((req as any).client?.tenantId || (req as any).parent?.tenantId) as string | undefined;
  if (!tenantId || (!authClientId && !authParentId)) {
    return { ok: false, status: 401, error: 'Не авторизован' };
  }

  // Финансовые и данные ЛК — только после подтверждения аккаунта школой
  if (userType === 'client' && authClientId) {
    const self = await prisma.client.findUnique({
      where: { id: authClientId },
      select: { isAccountApproved: true },
    });
    if (!self?.isAccountApproved) {
      return { ok: false, status: 403, error: 'Аккаунт не подтверждён' };
    }
  } else if (userType === 'parent' && authParentId) {
    const parent = await prisma.parent.findUnique({
      where: { id: authParentId },
      select: { isAccountApproved: true },
    });
    if (!parent?.isAccountApproved) {
      return { ok: false, status: 403, error: 'Аккаунт не подтверждён' };
    }
  }

  const requestedId =
    (typeof req.query.clientId === 'string' && req.query.clientId.trim()) ||
    (typeof (req.body as any)?.clientId === 'string' && (req.body as any).clientId.trim()) ||
    null;
  const allowedIds = new Set<string>();

  if (userType === 'client' && authClientId) {
    allowedIds.add(authClientId);
    const self = await prisma.client.findUnique({
      where: { id: authClientId },
      select: { phone: true, email: true },
    });
    const phone = normalizePhone(self?.phone);
    const email = self?.email?.toLowerCase().trim() || null;
    const phoneTail = phone && phone.length >= 10 ? phone.slice(-10) : phone;
    const or: Array<Record<string, unknown>> = [];
    if (phoneTail) or.push({ phone: { contains: phoneTail } });
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (or.length) {
      const siblings = await prisma.client.findMany({
        where: { tenantId, isActive: true, OR: or },
        select: { id: true, phone: true, email: true },
      });
      siblings
        .filter(
          (c) =>
            phonesMatchExact(c.phone, phone) ||
            (email && c.email?.toLowerCase().trim() === email)
        )
        .forEach((c) => allowedIds.add(c.id));
    }
  } else if (userType === 'parent' && authParentId) {
    const parent = await prisma.parent.findUnique({
      where: { id: authParentId },
      select: { phone: true, email: true, clientId: true },
    });
    if (parent?.clientId) allowedIds.add(parent.clientId);
    const phone = normalizePhone(parent?.phone);
    const email = parent?.email?.toLowerCase().trim() || null;
    const phoneTail = phone && phone.length >= 10 ? phone.slice(-10) : phone;
    const or: Array<Record<string, unknown>> = [];
    if (phoneTail) or.push({ phone: { contains: phoneTail } });
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (or.length) {
      const parents = await prisma.parent.findMany({
        where: { tenantId, OR: or },
        select: { clientId: true, phone: true, email: true },
      });
      parents
        .filter(
          (p) =>
            phonesMatchExact(p.phone, phone) ||
            (email && p.email?.toLowerCase().trim() === email)
        )
        .forEach((p) => allowedIds.add(p.clientId));
    }
  }

  // Чужой clientId — 403, а не тихий fallback
  if (requestedId) {
    if (!allowedIds.has(requestedId)) {
      return { ok: false, status: 403, error: 'Нет доступа к этому спортсмену' };
    }
    return { ok: true, clientId: requestedId, tenantId, userType };
  }
  const clientId = authClientId && allowedIds.has(authClientId)
    ? authClientId
    : [...allowedIds][0];
  if (!clientId) {
    return { ok: false, status: 401, error: 'Не авторизован' };
  }
  return { ok: true, clientId, tenantId, userType };
}

/**
 * Поиск клиентов по телефону или email для регистрации
 */
export const findClientsForRegistration = async (req: Request, res: Response<ApiResponse>) => {
  try {
    const { phone, email } = req.body;

    if (!phone && !email) {
      return res.status(400).json({
        success: false,
        error: 'Укажите телефон или электронную почту'
      });
    }

    // Нормализуем данные для поиска
    const searchPhone = phone ? phone.replace(/\D/g, '') : null;
    const searchEmail = email ? email.toLowerCase().trim() : null;

    // Ищем клиентов по телефону или email
    const whereClause: any = {
      isActive: true
    };

    const orConditions: any[] = [];
    if (searchPhone) {
      orConditions.push({ phone: { contains: searchPhone } });
    }
    if (searchEmail) {
      orConditions.push({ email: { equals: searchEmail, mode: 'insensitive' as const } });
    }

    if (orConditions.length > 0) {
      whereClause.OR = orConditions;
    }

    const clients = await prisma.client.findMany({
      where: whereClause,
      include: {
        tenant: {
          select: {
            id: true,
            name: true,
            subdomain: true
          }
        }
      }
    });

    // Группируем по тенантам (школам)
    const tenantsMap = new Map();
    clients.forEach(client => {
      const tenant = client.tenant;
      if (tenant) {
        if (!tenantsMap.has(tenant.id)) {
          tenantsMap.set(tenant.id, {
            tenant: tenant,
            clients: []
          });
        }
        tenantsMap.get(tenant.id).clients.push({
          id: client.id,
          firstName: client.firstName,
          lastName: client.lastName,
          middleName: client.middleName,
          // PII (phone/email) не отдаём в публичном поиске — только для выбора школы
        });
      }
    });

    const tenants = Array.from(tenantsMap.values());

    return res.json({
      success: true,
      data: tenants,
      message: tenants.length > 0 ? 'Clients found' : 'No clients found'
    });
  } catch (error: any) {
    console.error('Find clients for registration error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось найти клиентов'
    });
  }
};

/**
 * Регистрация клиента
 */
export const registerClient = async (req: Request, res: Response<ApiResponse>) => {
  try {
    const { clientId, tenantId, password } = req.body;

    if (!clientId || !tenantId || !password) {
      return res.status(400).json({
        success: false,
        error: 'Укажите клиента, организацию и пароль'
      });
    }

    // Проверяем, что клиент существует и принадлежит указанному тенанту
    const client = await prisma.client.findFirst({
      where: {
        id: clientId,
        tenantId: tenantId,
        isActive: true
      },
      include: {
        tenant: true
      }
    });

    if (!client) {
      return res.status(404).json({
        success: false,
        error: 'Клиент не найден'
      });
    }

    // Проверяем, не зарегистрирован ли уже клиент
    if (client.password) {
      // Если клиент уже зарегистрирован, но не подтвержден
      if (!client.isAccountApproved) {
        return res.status(400).json({
          success: false,
          error: 'Ваш аккаунт уже зарегистрирован и ожидает подтверждения администратором'
        });
      }
      // Если клиент уже зарегистрирован и подтвержден
      return res.status(400).json({
        success: false,
        error: 'Клиент уже зарегистрирован'
      });
    }

    // Хешируем пароль
    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);

    // Обновляем клиента: добавляем пароль, но не подтверждаем аккаунт
    await prisma.client.update({
      where: { id: clientId },
      data: {
        password: hashedPassword,
        isAccountApproved: false // Администратор должен подтвердить
      }
    });

    return res.json({
      success: true,
      message: 'Регистрация успешна. Дождитесь одобрения администратором.'
    });
  } catch (error: any) {
    console.error('Register client error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось зарегистрировать клиента'
    });
  }
};

/**
 * Авторизация клиента или родителя
 */
export const loginClient = async (req: Request, res: Response<ApiResponse>) => {
  try {
    const { phone, email, password, tenantId } = req.body;

    if ((!phone && !email) || !password || !tenantId) {
      return res.status(400).json({
        success: false,
        error: 'Укажите телефон или электронную почту, пароль и организацию'
      });
    }

    // Нормализуем данные для поиска
    const searchPhone = phone ? phone.replace(/\D/g, '') : null;
    const searchEmail = email ? email.toLowerCase().trim() : null;

    // Сначала ищем клиента
    const whereClause: any = {
      tenantId: tenantId,
      isActive: true
    };

    const orConditions: any[] = [];
    if (searchPhone) {
      orConditions.push({ phone: { contains: searchPhone } });
    }
    if (searchEmail) {
      orConditions.push({ email: { equals: searchEmail, mode: 'insensitive' as const } });
    }

    if (orConditions.length > 0) {
      whereClause.OR = orConditions;
    }

    let client = await prisma.client.findFirst({
      where: whereClause,
      include: {
        tenant: true
      }
    });

    let parent = null;
    let userType: 'client' | 'parent' = 'client';

    // Если клиент не найден, ищем родителя
    if (!client) {
      const parentWhereClause: any = {
        tenantId: tenantId
      };

      const parentOrConditions: any[] = [];
      if (searchPhone) {
        parentOrConditions.push({ phone: { contains: searchPhone } });
      }
      if (searchEmail) {
        parentOrConditions.push({ email: { equals: searchEmail, mode: 'insensitive' as const } });
      }

      if (parentOrConditions.length > 0) {
        parentWhereClause.OR = parentOrConditions;
      }

      parent = await prisma.parent.findFirst({
        where: {
          ...parentWhereClause,
          isApproved: true // Родитель должен быть подтвержден (автоматически при создании)
        },
        include: {
          tenant: true,
          client: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              middleName: true
            }
          }
        }
      });

      if (!parent) {
        return res.status(401).json({
          success: false,
          error: LOGIN_FAILED_MESSAGE
        });
      }

      userType = 'parent';
    }

    // Проверяем пароль и подтверждение для клиента
    if (client) {
      if (!client.password) {
        return res.status(401).json({
          success: false,
          error: LOGIN_FAILED_MESSAGE
        });
      }

      const isPasswordValid = await bcrypt.compare(password, client.password);
      if (!isPasswordValid) {
        return res.status(401).json({
          success: false,
          error: LOGIN_FAILED_MESSAGE
        });
      }

      if (!client.isAccountApproved) {
        console.info(`[clientAuth] Вход клиента ${client.id} до подтверждения администратором`);
      }

      // Обновляем lastLogin
      await prisma.client.update({
        where: { id: client.id },
        data: { lastLogin: new Date() }
      });

      if (!process.env.JWT_SECRET) {
        return res.status(500).json({
          success: false,
          error: 'Ошибка настройки сервера авторизации'
        });
      }

      // Генерируем JWT токен
      const expiresIn = '30d';
      const authSession = await createAuthSession({
        actorType: 'CLIENT',
        actorId: client.id,
        expiresAt: expiresAtFromTtl(expiresIn),
        meta: extractSessionMeta(req),
      });
      const token = jwt.sign(
        {
          clientId: client.id,
          tenantId: client.tenantId,
          type: 'client',
          sv: client.sessionVersion,
          jti: authSession.id,
        },
        process.env.JWT_SECRET,
        { expiresIn }
      );

      if (!client.tenant) {
        return res.status(500).json({
          success: false,
          error: 'Организация не найдена'
        });
      }

      maybeSetAuthCookies(res, { token });
      return res.json({
        success: true,
        data: {
          client: {
            id: client.id,
            firstName: client.firstName,
            lastName: client.lastName,
            middleName: client.middleName,
            email: client.email,
            phone: client.phone,
            tenantId: client.tenantId,
            isAccountApproved: client.isAccountApproved,
          },
          tenant: {
            id: client.tenant.id,
            name: client.tenant.name,
            subdomain: client.tenant.subdomain
          },
          token,
          userType: 'client',
          isAccountApproved: client.isAccountApproved,
        },
        message: 'Вход выполнен успешно'
      });
    }

    // Проверяем пароль и подтверждение для родителя
    if (parent) {
      if (!parent.password) {
        return res.status(401).json({
          success: false,
          error: LOGIN_FAILED_MESSAGE
        });
      }

      const isPasswordValid = await bcrypt.compare(password, parent.password);
      if (!isPasswordValid) {
        return res.status(401).json({
          success: false,
          error: LOGIN_FAILED_MESSAGE
        });
      }

      if (!parent.isAccountApproved) {
        console.info(`[clientAuth] Вход родителя ${parent.id} до подтверждения администратором`);
      }

      // Обновляем lastLogin
      await prisma.parent.update({
        where: { id: parent.id },
        data: { lastLogin: new Date() }
      });

      if (!process.env.JWT_SECRET) {
        return res.status(500).json({
          success: false,
          error: 'Ошибка настройки сервера авторизации'
        });
      }

      // Генерируем JWT токен для родителя
      const expiresIn = '30d';
      const authSession = await createAuthSession({
        actorType: 'PARENT',
        actorId: parent.id,
        expiresAt: expiresAtFromTtl(expiresIn),
        meta: extractSessionMeta(req),
      });
      const token = jwt.sign(
        {
          parentId: parent.id,
          tenantId: parent.tenantId,
          type: 'parent',
          sv: parent.sessionVersion,
          jti: authSession.id,
        },
        process.env.JWT_SECRET,
        { expiresIn }
      );

      if (!parent.tenant) {
        return res.status(500).json({
          success: false,
          error: 'Организация не найдена'
        });
      }

      maybeSetAuthCookies(res, { token });
      return res.json({
        success: true,
        data: {
          parent: {
            id: parent.id,
            fullName: parent.fullName,
            email: parent.email,
            phone: parent.phone,
            tenantId: parent.tenantId,
            clientId: parent.clientId,
            client: parent.client ? {
              id: parent.client.id,
              firstName: parent.client.firstName,
              lastName: parent.client.lastName,
              middleName: parent.client.middleName
            } : null
          },
          tenant: {
            id: parent.tenant.id,
            name: parent.tenant.name,
            subdomain: parent.tenant.subdomain
          },
          token,
          userType: 'parent',
          isAccountApproved: parent.isAccountApproved,
        },
        message: 'Вход выполнен успешно'
      });
    }

    return res.status(401).json({
      success: false,
      error: 'Пользователь не найден'
    });
  } catch (error: any) {
    console.error('Login client/parent error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось войти'
    });
  }
};

/**
 * Получение профиля клиента или родителя
 */
export const getClientProfile = async (req: Request, res: Response<ApiResponse>) => {
  try {
    // В middleware будет установлен req.client или req.parent
    const clientId = (req as any).client?.id;
    const parentId = (req as any).parent?.id;
    const tenantId = (req as any).client?.tenantId || (req as any).parent?.tenantId;
    const userType = (req as any).userType;

    if ((!clientId && !parentId) || !tenantId) {
      return res.status(401).json({
        success: false,
        error: 'Не авторизован'
      });
    }

    // Если это клиент
    if (clientId && userType === 'client') {
      const client = await prisma.client.findUnique({
        where: { id: clientId },
        include: {
          tenant: {
            include: {
              tenantSettings: true,
              subscription: true
            }
          },
          groupMemberships: {
            where: { isActive: true },
            include: {
              group: {
                include: {
                  trainer: {
                    include: {
                      user: true
                    }
                  },
                  branch: true
                }
              }
            }
          },
          clientMemberships: {
            where: { isActive: true },
            include: {
              membership: true
            }
          },
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 50
          },
          clientStandards: {
            include: {
              standard: true
            },
            orderBy: { completedAt: 'desc' }
          },
          competitionParticipants: {
            include: {
              competition: true
            },
            orderBy: { createdAt: 'desc' }
          }
        }
      });

      if (!client) {
        return res.status(404).json({
          success: false,
          error: 'Клиент не найден'
        });
      }

      return res.json({
        success: true,
        data: {
          ...client,
          userType: 'client'
        }
      });
    }

    // Если это родитель
    if (parentId && userType === 'parent') {
      const parent = await prisma.parent.findUnique({
        where: { id: parentId },
        include: {
          tenant: {
            include: {
              tenantSettings: true,
              subscription: true
            }
          },
          client: {
            include: {
              groupMemberships: {
                where: { isActive: true },
                include: {
                  group: {
                    include: {
                      trainer: {
                        include: {
                          user: true
                        }
                      },
                      branch: true
                    }
                  }
                }
              },
              clientMemberships: {
                where: { isActive: true },
                include: {
                  membership: true
                }
              },
              payments: {
                orderBy: { createdAt: 'desc' },
                take: 50
              },
              clientStandards: {
                include: {
                  standard: true
                },
                orderBy: { completedAt: 'desc' }
              },
              competitionParticipants: {
                include: {
                  competition: true
                },
                orderBy: { createdAt: 'desc' }
              }
            }
          }
        }
      });

      if (!parent) {
        return res.status(404).json({
          success: false,
          error: 'Родитель не найден'
        });
      }

      // Возвращаем данные в формате, совместимом с клиентом
      return res.json({
        success: true,
        data: {
          ...parent.client,
          userType: 'parent',
          parent: {
            id: parent.id,
            fullName: parent.fullName,
            email: parent.email,
            phone: parent.phone
          }
        }
      });
    }

    return res.status(401).json({
      success: false,
      error: 'Не авторизован'
    });
  } catch (error: any) {
    console.error('Get client/parent profile error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось получить профиль'
    });
  }
};

/**
 * Получение расписания тренировок клиента
 */
export const getClientTrainings = async (req: Request, res: Response<ApiResponse>) => {
  try {
    let clientId = (req as any).client?.id;
    let tenantId = (req as any).client?.tenantId || (req as any).parent?.tenantId;

    // Если это родитель, получаем ID его ребенка
    if (!clientId && (req as any).parent?.id) {
      const parent = await prisma.parent.findUnique({
        where: { id: (req as any).parent.id },
        select: { clientId: true, tenantId: true }
      });

      if (!parent) {
        return res.status(404).json({
          success: false,
          error: 'Родитель не найден'
        });
      }

      clientId = parent.clientId;
      tenantId = parent.tenantId;
    }

    if (!clientId || !tenantId) {
      return res.status(401).json({
        success: false,
        error: 'Не авторизован'
      });
    }

    const { startDate, endDate } = req.query;

    // Получаем группы клиента
    const groupMemberships = await prisma.groupMembership.findMany({
      where: {
        clientId,
        isActive: true
      },
      include: {
        group: {
          include: {
            trainer: {
              include: {
                user: true
              }
            },
            branch: true
          }
        }
      }
    });

    const groupIds = groupMemberships.map(gm => gm.groupId);

    // Получаем индивидуальные тренировки клиента через attendances
    const individualAttendances = await prisma.attendance.findMany({
      where: {
        clientId,
        training: {
          groupId: null,
          tenantId,
          isCancelled: false
        }
      },
      include: {
        training: {
          include: {
            trainer: {
              include: {
                user: true
              }
            },
            branch: true
          }
        }
      }
    });

    const individualTrainingIds = individualAttendances.map(a => a.trainingId);

    // Формируем условие для поиска тренировок
    const where: any = {
      tenantId,
      isCancelled: false,
      OR: [
        ...(groupIds.length > 0 ? [{ groupId: { in: groupIds } }] : []),
        ...(individualTrainingIds.length > 0 ? [{ id: { in: individualTrainingIds } }] : [])
      ]
    };

    if (startDate && endDate) {
      where.startTime = {
        gte: new Date(startDate as string),
        lte: new Date(endDate as string)
      };
    } else {
      // По умолчанию показываем будущие тренировки
      where.startTime = {
        gte: new Date()
      };
    }

    const trainings = await prisma.training.findMany({
      where,
      include: {
        group: {
          include: {
            trainer: {
              include: {
                user: true
              }
            },
            branch: true
          }
        },
        trainer: {
          include: {
            user: true
          }
        },
        branch: true,
        hall: true,
        attendances: {
          where: { clientId },
          take: 1
        }
      },
      orderBy: { startTime: 'asc' },
      take: 100
    });

    // Получаем настройки тенанта для фильтрации тренеров/филиалов
    const tenantSettings = await prisma.tenantSettings.findUnique({
      where: { tenantId }
    });

    // Фильтруем данные согласно настройкам
    let filteredTrainings = trainings;
    
    if (tenantSettings && !tenantSettings.clientCanViewAllTrainers) {
      // Показываем только тренера из групп клиента
      const clientTrainerIds = groupMemberships
        .map(gm => gm.group?.trainer?.id)
        .filter(Boolean) as string[];
      
      filteredTrainings = filteredTrainings.filter(t => 
        !t.trainerId || clientTrainerIds.includes(t.trainerId)
      );
    }

    if (tenantSettings && !tenantSettings.clientCanViewAllBranches) {
      // Показываем только филиалы из групп клиента
      const clientBranchIds = groupMemberships
        .map(gm => gm.group?.branchId)
        .filter(Boolean) as string[];
      
      filteredTrainings = filteredTrainings.filter(t => 
        !t.branchId || clientBranchIds.includes(t.branchId)
      );
    }

    return res.json({
      success: true,
      data: filteredTrainings
    });
  } catch (error: any) {
    console.error('Get client trainings error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось получить тренировки клиента'
    });
  }
};

/**
 * Подтверждение регистрации родителя по токену
 */

/**
 * Поиск родителей по телефону или email для регистрации
 */
export const findParentsForRegistration = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  try {
    const { phone, email } = req.body;

    if (!phone && !email) {
      return res.status(400).json({
        success: false,
        error: 'Укажите телефон или электронную почту'
      });
    }

    // Нормализуем данные для поиска
    const searchPhone = phone ? phone.replace(/\D/g, '') : null;
    const searchEmail = email ? email.toLowerCase().trim() : null;

    // Ищем родителей по телефону или email
    const whereClause: any = {};

    const orConditions: any[] = [];
    if (searchPhone) {
      orConditions.push({ phone: { contains: searchPhone } });
    }
    if (searchEmail) {
      orConditions.push({ email: { equals: searchEmail, mode: 'insensitive' as const } });
    }

    if (orConditions.length > 0) {
      whereClause.OR = orConditions;
    }

    const parents = await prisma.parent.findMany({
      where: whereClause,
      include: {
        client: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            middleName: true,
            phone: true,
            email: true
          }
        },
        tenant: {
          select: {
            id: true,
            name: true,
            subdomain: true
          }
        }
      }
    });

    // Группируем по тенантам (школам)
    const tenantsMap = new Map();
    parents.forEach(parent => {
      const tenant = parent.tenant;
      const client = parent.client;
      if (tenant && client) {
        if (!tenantsMap.has(tenant.id)) {
          tenantsMap.set(tenant.id, {
            tenant: tenant,
            parents: []
          });
        }
        tenantsMap.get(tenant.id).parents.push({
          id: parent.id,
          fullName: parent.fullName,
          client: {
            id: client.id,
            firstName: client.firstName,
            lastName: client.lastName,
            middleName: client.middleName
          }
        });
      }
    });

    const tenants = Array.from(tenantsMap.values());

    return res.json({
      success: true,
      data: tenants,
      message: tenants.length > 0 ? 'Parents found' : 'No parents found'
    });
  } catch (error: any) {
    console.error('Find parents for registration error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось найти родителей'
    });
  }
});

/**
 * Регистрация родителя
 */
export const registerParent = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  try {
    const { parentId, tenantId, password } = req.body;

    if (!parentId || !tenantId || !password) {
      return res.status(400).json({
        success: false,
        error: 'Укажите родителя, организацию и пароль'
      });
    }

    // Проверяем, что родитель существует и принадлежит указанному тенанту
    const parent = await prisma.parent.findFirst({
      where: {
        id: parentId,
        tenantId: tenantId,
        isApproved: true // Родитель должен быть подтвержден (автоматически при создании)
      },
      include: {
        tenant: true,
        client: true
      }
    });

    if (!parent) {
      return res.status(404).json({
        success: false,
        error: 'Родитель не найден или не подтвержден'
      });
    }

    // Проверяем, не зарегистрирован ли уже родитель
    if (parent.password) {
      // Если родитель уже зарегистрирован, но не подтвержден
      if (!parent.isAccountApproved) {
        return res.status(400).json({
          success: false,
          error: 'Ваш аккаунт уже зарегистрирован и ожидает подтверждения администратором'
        });
      }
      // Если родитель уже зарегистрирован и подтвержден
      return res.status(400).json({
        success: false,
        error: 'Родитель уже зарегистрирован'
      });
    }

    // Хешируем пароль
    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);

    // Обновляем родителя: добавляем пароль, но не подтверждаем аккаунт
    await prisma.parent.update({
      where: { id: parentId },
      data: {
        password: hashedPassword,
        isAccountApproved: false // Администратор должен подтвердить
      }
    });

    return res.json({
      success: true,
      message: 'Регистрация успешна. Дождитесь одобрения администратором.'
    });
  } catch (error: any) {
    console.error('Register parent error:', error);
    return res.status(500).json({
      success: false,
      error: 'Не удалось зарегистрировать родителя'
    });
  }
});

/**
 * Карточка спортсмена для ЛК: только свой профиль / linked athlete родителя.
 * GET /api/client-auth/athlete-card?clientId=
 */
export const getAthleteCard = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const authClientId = (req as any).client?.id as string | undefined;
  const authParentId = (req as any).parent?.id as string | undefined;
  const userType = (req as any).userType as string | undefined;
  const tenantId = (req as any).client?.tenantId || (req as any).parent?.tenantId;
  const requestedId = (req.query.clientId as string | undefined) || authClientId;

  if (!tenantId || (!authClientId && !authParentId)) {
    return res.status(401).json({ success: false, error: 'Не авторизован' });
  }

  const normalizePhone = (phone: string | null | undefined) => {
    if (!phone) return null;
    const digits = phone.replace(/\D/g, '');
    return digits.length > 0 ? digits : null;
  };

  const allowedIds = new Set<string>();
  if (userType === 'client' && authClientId) {
    allowedIds.add(authClientId);
    const self = await prisma.client.findUnique({
      where: { id: authClientId },
      select: { phone: true, email: true },
    });
    const phone = normalizePhone(self?.phone);
    const email = self?.email?.toLowerCase().trim() || null;
    const phoneTail = phone && phone.length >= 10 ? phone.slice(-10) : phone;
    const or: Array<Record<string, unknown>> = [];
    if (phoneTail) or.push({ phone: { contains: phoneTail } });
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (or.length) {
      const siblings = await prisma.client.findMany({
        where: { tenantId, isActive: true, OR: or },
        select: { id: true, phone: true, email: true },
      });
      siblings
        .filter(
          (c) =>
            phonesMatchExact(c.phone, phone) ||
            (email && c.email?.toLowerCase().trim() === email)
        )
        .forEach((c) => allowedIds.add(c.id));
    }
  } else if (userType === 'parent' && authParentId) {
    const parent = await prisma.parent.findUnique({
      where: { id: authParentId },
      select: { phone: true, email: true, clientId: true },
    });
    if (parent?.clientId) allowedIds.add(parent.clientId);
    const phone = normalizePhone(parent?.phone);
    const email = parent?.email?.toLowerCase().trim() || null;
    const phoneTail = phone && phone.length >= 10 ? phone.slice(-10) : phone;
    const or: Array<Record<string, unknown>> = [];
    if (phoneTail) or.push({ phone: { contains: phoneTail } });
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (or.length) {
      const parents = await prisma.parent.findMany({
        where: { tenantId, OR: or },
        select: { clientId: true, phone: true, email: true },
      });
      parents
        .filter(
          (p) =>
            phonesMatchExact(p.phone, phone) ||
            (email && p.email?.toLowerCase().trim() === email)
        )
        .forEach((p) => allowedIds.add(p.clientId));
    }
  }

  if (requestedId && !allowedIds.has(requestedId)) {
    return res.status(403).json({ success: false, error: 'Нет доступа к этому спортсмену' });
  }
  const clientId =
    (requestedId && allowedIds.has(requestedId) ? requestedId : null) ||
    (authClientId && allowedIds.has(authClientId) ? authClientId : null) ||
    [...allowedIds][0];

  if (!clientId) {
    return res.status(404).json({ success: false, error: 'Спортсмен не найден' });
  }

  const client = await prisma.client.findFirst({
    where: { id: clientId, tenantId },
    include: {
      parents: true,
      groupMemberships: {
        where: { isActive: true },
        include: {
          group: {
            include: {
              trainer: { include: { user: true } },
              branch: true,
            },
          },
        },
      },
      clientStandards: {
        include: { standard: true },
        orderBy: { completedAt: 'desc' },
      },
      competitionParticipants: {
        include: {
          competition: true,
          results: true,
        },
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!client) {
    return res.status(404).json({ success: false, error: 'Клиент не найден' });
  }

  const groupIds = client.groupMemberships.map((gm) => gm.groupId).filter(Boolean) as string[];

  const now = new Date();
  const horizonEnd = new Date(now);
  horizonEnd.setDate(horizonEnd.getDate() + 90);

  const individualAttendances = await prisma.attendance.findMany({
    where: {
      clientId,
      training: { groupId: null, tenantId, isCancelled: false },
    },
    select: { trainingId: true },
  });
  const individualIds = individualAttendances.map((a) => a.trainingId);

  const trainingWhere =
    groupIds.length > 0 || individualIds.length > 0
      ? {
          tenantId,
          isCancelled: false,
          startTime: { gte: now, lt: horizonEnd },
          OR: [
            ...(groupIds.length ? [{ groupId: { in: groupIds } }] : []),
            ...(individualIds.length ? [{ id: { in: individualIds } }] : []),
          ],
        }
      : null;

  const [trainings, competitions] = await Promise.all([
    trainingWhere
      ? prisma.training.findMany({
          where: trainingWhere,
          include: { group: true, branch: true, hall: true },
          orderBy: { startTime: 'asc' },
          take: 100,
        })
      : Promise.resolve([]),
    prisma.competition.findMany({
      where: {
        tenantId,
        participants: { some: { clientId } },
        startDate: { gte: now },
      },
      orderBy: { startDate: 'asc' },
      take: 20,
    }),
  ]);

  const { password, ...safe } = client as typeof client & { password?: string | null };
  const parentsSafe = (client.parents || []).map((p: any) => {
    const { password: pp, ...rest } = p;
    return { ...rest, hasPassword: Boolean(pp) };
  });

  const competitionResults = client.competitionParticipants
    .flatMap((p) =>
      (p.results || []).map((r) => ({
        ...r,
        competition: p.competition,
      }))
    )
    .sort((a, b) => {
      const da = new Date((a.competition as any)?.startDate || (a.competition as any)?.date || 0).getTime();
      const db = new Date((b.competition as any)?.startDate || (b.competition as any)?.date || 0).getTime();
      return db - da;
    });

  return res.json({
    success: true,
    data: {
      ...sanitizeClientCertificateFields(safe as any),
      parents: parentsSafe,
      password: undefined,
      standards: client.clientStandards,
      competitionResults,
      calendar: { trainings, competitions },
      userType,
    },
  });
});

const PORTAL_CARD_MAX_PHOTO_CHARS = 3_500_000; // ~2.5MB raw

/**
 * Обновление карточки спортсмена из ЛК (свой / linked athlete).
 * PUT /api/client-auth/athlete-card
 */
export const updateAthleteCard = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId } = resolved;

  const existing = await prisma.client.findFirst({
    where: { id: clientId, tenantId },
  });
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Спортсмен не найден' });
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const {
    parents,
    birthCertificate,
    medicalCertificate,
    firstName,
    lastName,
    middleName,
    email,
    phone,
    dateOfBirth,
    gender,
    weight,
    address,
    photo,
    discipline,
    weightCategory,
    birthCertificateNumber,
    medicalCertificateNumber,
    passportSeries,
    passportNumber,
    passportIssueDate,
    passportIssuedBy,
    passportDivisionCode,
    passportBirthPlace,
  } = body as any;

  if (typeof photo === 'string' && photo.length > PORTAL_CARD_MAX_PHOTO_CHARS) {
    return res.status(400).json({
      success: false,
      error: 'Фото слишком большое. Выберите изображение меньше 2 МБ',
    });
  }

  if (Array.isArray(parents)) {
    for (let i = 0; i < parents.length; i += 1) {
      const p = parents[i] as any;
      const name = String(p?.fullName || '').trim();
      if (name.length < 2) {
        return res.status(400).json({
          success: false,
          error: `У представителя ${i + 1} укажите ФИО (минимум 2 символа)`,
        });
      }
      const rawEmail = typeof p?.email === 'string' ? p.email.trim() : '';
      if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        return res.status(400).json({
          success: false,
          error: `У представителя ${i + 1} некорректный адрес электронной почты`,
        });
      }
    }
  }

  const data: Record<string, unknown> = {};
  if (firstName !== undefined) data.firstName = String(firstName || '').trim() || existing.firstName;
  if (lastName !== undefined) data.lastName = String(lastName || '').trim() || existing.lastName;
  if (middleName !== undefined) data.middleName = middleName ? String(middleName).trim() : null;
  if (email !== undefined) {
    const raw = typeof email === 'string' ? email.trim() : '';
    data.email = raw ? normalizeEmail(raw) : null;
  }
  if (phone !== undefined) data.phone = phone ? String(phone).trim() : null;
  if (dateOfBirth !== undefined) {
    data.dateOfBirth = dateOfBirth ? new Date(String(dateOfBirth)) : null;
  }
  if (gender !== undefined) data.gender = gender || null;
  if (weight !== undefined) {
    if (weight === null || weight === '') data.weight = null;
    else {
      const num = Number(weight);
      data.weight = Number.isFinite(num) ? num : null;
    }
  }
  if (address !== undefined) data.address = address ? String(address).trim() : null;
  if (photo !== undefined) data.photo = photo || null;
  if (discipline !== undefined) data.discipline = discipline ? String(discipline).trim() : null;
  if (weightCategory !== undefined) {
    data.weightCategory = weightCategory ? String(weightCategory).trim() : null;
  }
  if (birthCertificateNumber !== undefined) {
    data.birthCertificateNumber = birthCertificateNumber
      ? String(birthCertificateNumber).trim()
      : null;
  }
  if (medicalCertificateNumber !== undefined) {
    data.medicalCertificateNumber = medicalCertificateNumber
      ? String(medicalCertificateNumber).trim()
      : null;
  }
  if (passportSeries !== undefined) {
    data.passportSeries = passportSeries ? String(passportSeries).trim() : null;
  }
  if (passportNumber !== undefined) {
    data.passportNumber = passportNumber ? String(passportNumber).trim() : null;
  }
  if (passportIssueDate !== undefined) {
    data.passportIssueDate = passportIssueDate ? new Date(String(passportIssueDate)) : null;
  }
  if (passportIssuedBy !== undefined) {
    data.passportIssuedBy = passportIssuedBy ? String(passportIssuedBy).trim() : null;
  }
  if (passportDivisionCode !== undefined) {
    data.passportDivisionCode = passportDivisionCode
      ? String(passportDivisionCode).trim()
      : null;
  }
  if (passportBirthPlace !== undefined) {
    data.passportBirthPlace = passportBirthPlace ? String(passportBirthPlace).trim() : null;
  }

  try {
    if (birthCertificate !== undefined) {
      const path = resolveCertificateUpdate(
        tenantId,
        clientId,
        'birth',
        birthCertificate,
        existing.birthCertificate
      );
      if (path !== undefined) data.birthCertificate = path;
    }
    if (medicalCertificate !== undefined) {
      const path = resolveCertificateUpdate(
        tenantId,
        clientId,
        'medical',
        medicalCertificate,
        existing.medicalCertificate
      );
      if (path !== undefined) data.medicalCertificate = path;
    }
  } catch (e: any) {
    return res.status(400).json({
      success: false,
      error: e?.message || 'Не удалось сохранить файл документа',
    });
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (Array.isArray(parents)) {
      const existingParents = await tx.parent.findMany({
        where: { clientId, tenantId },
        select: { id: true },
      });
      const existingIds = new Set(existingParents.map((p) => p.id));
      const keepIds = new Set<string>();

      for (const parent of parents as any[]) {
        const pid =
          typeof parent?.id === 'string' && parent.id && !parent.id.startsWith('new-')
            ? parent.id
            : null;
        const rawEmail = typeof parent?.email === 'string' ? parent.email.trim() : '';
        const contact = {
          fullName: String(parent?.fullName || '').trim(),
          phone: parent?.phone || null,
          email: rawEmail ? normalizeEmail(rawEmail) : null,
          workplace: parent?.workplace || null,
          workplaceContact: parent?.workplaceContact || null,
          relationType: parent?.relationType || null,
          isPrimaryContact: Boolean(parent?.isPrimaryContact),
          tenantId,
          isApproved: true,
        };

        if (pid && existingIds.has(pid)) {
          keepIds.add(pid);
          await tx.parent.update({
            where: { id: pid },
            data: contact,
          });
        } else {
          await tx.parent.create({
            data: {
              ...contact,
              clientId,
            },
          });
        }
      }

      const toDelete = [...existingIds].filter((eid) => !keepIds.has(eid));
      if (toDelete.length > 0) {
        await tx.parent.deleteMany({
          where: { id: { in: toDelete }, clientId, tenantId },
        });
      }
    }

    return tx.client.update({
      where: { id: clientId },
      data,
      include: { parents: true },
    });
  });

  const { password: _pw, ...safe } = updated as any;
  const parentsSafe = (updated.parents || []).map((p: any) => {
    const { password: _pp, ...rest } = p;
    return rest;
  });

  return res.json({
    success: true,
    data: {
      ...sanitizeClientCertificateFields(safe as any),
      parents: parentsSafe,
      password: undefined,
    },
    message: 'Сохранено',
  });
});

/**
 * Календарный план ЛК: только тренировки клиента и соревнования, где он участник.
 * GET /api/client-auth/calendar-plan?clientId=&from=&to=
 */
export const getClientCalendarPlan = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId } = resolved;

  const from = req.query.from
    ? new Date(String(req.query.from))
    : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const to = req.query.to
    ? new Date(String(req.query.to))
    : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);

  const memberships = await prisma.groupMembership.findMany({
    where: { clientId, isActive: true },
    select: { groupId: true },
  });
  const groupIds = memberships.map((m) => m.groupId);

  const individualAttendances = await prisma.attendance.findMany({
    where: {
      clientId,
      training: { groupId: null, tenantId, isCancelled: false },
    },
    select: { trainingId: true },
  });
  const individualIds = individualAttendances.map((a) => a.trainingId);

  const trainingWhere: any =
    groupIds.length > 0 || individualIds.length > 0
      ? {
          tenantId,
          isCancelled: false,
          startTime: { gte: from, lt: to },
          OR: [
            ...(groupIds.length ? [{ groupId: { in: groupIds } }] : []),
            ...(individualIds.length ? [{ id: { in: individualIds } }] : []),
          ],
        }
      : null;

  const [trainings, competitions] = await Promise.all([
    trainingWhere
      ? prisma.training.findMany({
          where: trainingWhere,
          include: {
            group: { select: { id: true, name: true, color: true } },
            trainer: {
              include: {
                user: { select: { firstName: true, lastName: true, middleName: true } },
              },
            },
            branch: { select: { name: true } },
            hall: { select: { name: true } },
          },
          orderBy: { startTime: 'asc' },
          take: 500,
        })
      : Promise.resolve([]),
    prisma.competition.findMany({
      where: {
        tenantId,
        participants: { some: { clientId } },
        OR: [
          { startDate: { gte: from, lt: to } },
          { endDate: { gte: from, lt: to } },
          { AND: [{ startDate: { lte: from } }, { endDate: { gte: to } }] },
        ],
      },
      include: {
        participants: {
          include: {
            results: true,
            attendance: true,
            client: { select: { id: true, firstName: true, lastName: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
        trainers: {
          include: {
            trainer: {
              include: {
                user: { select: { firstName: true, lastName: true } },
              },
            },
          },
          take: 3,
        },
      },
      orderBy: { startDate: 'asc' },
      take: 200,
    }),
  ]);

  const fullName = (parts: Array<string | null | undefined>) =>
    parts.filter(Boolean).join(' ').trim();

  const now = Date.now();

  return res.json({
    success: true,
    data: {
      clientId,
      from: from.toISOString(),
      to: to.toISOString(),
      trainings: trainings.map((t: any) => ({
        id: t.id,
        title: t.title || t.group?.name || 'Тренировка',
        startTime: t.startTime,
        endTime: t.endTime,
        groupName: t.group?.name || null,
        color: t.group?.color || null,
        branchName: t.branch?.name || null,
        hallName: t.hall?.name || null,
        trainerName: t.trainer?.user
          ? fullName([t.trainer.user.lastName, t.trainer.user.firstName, t.trainer.user.middleName])
          : null,
        type: 'training' as const,
      })),
      competitions: competitions.map((c) => {
        const mine = c.participants.find((p) => p.clientId === clientId);
        const myResults = mine?.results || [];
        const attendanceStatus = mine?.attendance?.status || null;
        const startMs = new Date(c.startDate).getTime();
        const endMs = new Date(c.endDate || c.startDate).getTime();
        const regMs = c.registrationDate ? new Date(c.registrationDate).getTime() : null;

        let status: 'participation' | 'applied' | 'planned' | 'calendar' = 'calendar';
        if (myResults.length > 0 || attendanceStatus === 'PRESENT' || (startMs <= now && endMs >= now)) {
          status = 'participation';
        } else if (startMs > now) {
          status = regMs != null && now >= regMs ? 'applied' : 'planned';
        } else if (attendanceStatus === 'ABSENT') {
          status = 'calendar';
        } else {
          status = 'participation';
        }

        const categories = Array.from(
          new Set(
            c.participants
              .flatMap((p) => p.results || [])
              .map((r) => (r.category || '').trim())
              .filter(Boolean)
          )
        );

        const organizer =
          c.trainers
            .map((t) =>
              fullName([t.trainer?.user?.lastName, t.trainer?.user?.firstName])
            )
            .filter(Boolean)
            .join(', ') || null;

        return {
          id: c.id,
          name: c.name,
          location: c.location,
          startDate: c.startDate,
          endDate: c.endDate,
          registrationDate: c.registrationDate,
          status,
          categories,
          organizer,
          results: myResults,
          participants: c.participants.map((p) => ({
            id: p.client.id,
            firstName: p.client.firstName,
            lastName: p.client.lastName,
            isMe: p.clientId === clientId,
          })),
          participantCount: c.participants.length,
          type: 'competition' as const,
        };
      }),
    },
  });
});

/**
 * Платежи ЛК: только выставленные выбранному спортсмену.
 * GET /api/client-auth/payments?clientId=
 */
export const getClientPayments = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId } = resolved;

  const payments = await prisma.payment.findMany({
    where: {
      clientId,
      tenantId,
      isAccrualAdjustment: false,
      NOT: { status: 'adjustment' },
    },
    include: {
      group: { select: { id: true, name: true } },
      branch: { select: { id: true, name: true } },
      membership: { select: { id: true, name: true } },
      receipt: { select: { id: true } },
    },
    orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
    take: 200,
  });

  // Без технических корректировок: суммы уже отражают эффективное начисление
  // (pending уменьшен/отменён при correctMembershipAccrual).
  return res.json({
    success: true,
    data: payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      originalAmount: p.originalAmount != null ? Number(p.originalAmount) : null,
      type: p.type,
      status: p.status,
      paymentMethod: p.paymentMethod,
      notes: p.notes,
      dueDate: p.dueDate,
      paidAt: p.paidAt,
      isMonthlyPayment: p.isMonthlyPayment,
      createdAt: p.createdAt,
      groupId: p.groupId,
      membershipId: p.membershipId,
      groupName: p.group?.name || null,
      branchName: p.branch?.name || null,
      membershipName: p.membership?.name || null,
      hasReceipt: Boolean(p.receipt),
    })),
  });
});

/**
 * Реквизиты оплаты для долгов клиента + группировка сумм.
 * GET /api/client-auth/payment-methods?clientId=
 */
export const getPortalPaymentMethods = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (!resolved.ok) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId } = resolved;

  const { listActivePaymentMethods, resolvePaymentMethodForPayment, serializePaymentMethod } =
    await import('../services/paymentMethodService');

  const methods = await listActivePaymentMethods(tenantId);
  const debts = await prisma.payment.findMany({
    where: {
      clientId,
      tenantId,
      status: { in: ['pending', 'overdue'] },
      isAccrualAdjustment: false,
    },
    select: {
      id: true,
      amount: true,
      groupId: true,
      membershipId: true,
      status: true,
    },
  });

  const buckets = new Map<
    string,
    { method: ReturnType<typeof serializePaymentMethod> | null; paymentIds: string[]; total: number }
  >();

  for (const debt of debts) {
    const method = resolvePaymentMethodForPayment(methods as any, debt);
    const key = method?.id || '__none__';
    if (!buckets.has(key)) {
      buckets.set(key, {
        method: method ? serializePaymentMethod(method as any) : null,
        paymentIds: [],
        total: 0,
      });
    }
    const b = buckets.get(key)!;
    b.paymentIds.push(debt.id);
    b.total += Number(debt.amount);
  }

  return res.json({
    success: true,
    data: {
      totalDebt: debts.reduce((s, d) => s + Number(d.amount), 0),
      debtCount: debts.length,
      groups: [...buckets.values()].map((b) => ({
        method: b.method,
        paymentIds: b.paymentIds,
        total: b.total,
      })),
      methods: methods.map((m) => serializePaymentMethod(m as any)),
    },
  });
});

/**
 * QR файл для ЛК.
 * GET /api/client-auth/payment-methods/:id/qr
 */
export const getPortalPaymentMethodQr = asyncHandler(async (req: Request, res: Response) => {
  const resolved = await resolvePortalClientId(req);
  if (resolved.ok === false) {
    res.status(resolved.status).json({ success: false, error: resolved.error });
    return;
  }
  const { tenantId } = resolved;
  const { id } = req.params;
  const row = await prisma.schoolPaymentMethod.findFirst({
    where: { id, tenantId, isActive: true },
  });
  if (!row?.qrStoragePath) {
    res.status(404).json({ success: false, error: 'QR-код не найден' });
    return;
  }
  const { absoluteUploadPath } = await import('../utils/fileStorage');
  const fs = await import('fs');
  const abs = absoluteUploadPath(row.qrStoragePath);
  if (!fs.existsSync(abs)) {
    res.status(404).json({ success: false, error: 'Файл не найден' });
    return;
  }
  res.setHeader('Content-Type', row.mimeType || 'image/png');
  res.sendFile(abs);
});

/**
 * Предоплата без выставленного счёта: создать платёж «на проверке» + чек.
 * POST /api/client-auth/payments/advance-receipt (multipart: file + claimedAmount + optional methodId)
 */
export const submitPortalAdvanceReceipt = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (resolved.ok === false) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId, userType } = resolved;

  const claimedAmount = Number(req.body?.claimedAmount);
  if (!Number.isFinite(claimedAmount) || claimedAmount <= 0) {
    return res.status(400).json({ success: false, error: 'Укажите сумму оплаты' });
  }

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) {
    return res.status(400).json({ success: false, error: 'Приложите чек об оплате' });
  }

  const methodId = typeof req.body?.methodId === 'string' ? req.body.methodId.trim() : '';
  if (methodId) {
    const method = await prisma.schoolPaymentMethod.findFirst({
      where: { id: methodId, tenantId, isActive: true },
      select: { id: true },
    });
    if (!method) {
      return res.status(400).json({ success: false, error: 'Способ оплаты не найден' });
    }
  }

  const now = new Date();
  const periodKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const payment = await prisma.payment.create({
    data: {
      tenantId,
      clientId,
      amount: claimedAmount,
      type: 'membership',
      status: 'awaiting_confirmation',
      isMonthlyPayment: true,
      periodKey,
      notes: '[payment-excess][advance]',
    },
  });

  const pathMod = await import('path');
  const storagePath = pathMod
    .join('payment-receipts', tenantId, file.filename)
    .replace(/\\/g, '/');

  const submittedByKind = userType === 'parent' ? 'parent' : 'client';
  const submittedById =
    userType === 'parent'
      ? String((req as any).parent?.id || '')
      : String((req as any).client?.id || clientId);

  await prisma.paymentReceipt.create({
    data: {
      paymentId: payment.id,
      storagePath,
      mimeType: file.mimetype,
      originalName: file.originalname,
      claimedAmount,
      submittedByKind,
      submittedById,
    },
  });

  const { notifyFinanceChange } = await import('../services/notificationDomainHooks');
  void notifyFinanceChange({
    tenantId,
    title: 'Чек предоплаты на проверке',
    body: `${claimedAmount.toLocaleString('ru-RU')} ₽`,
    entityUrl: '/finance',
  }).catch((err) => console.error('[Notifications] finance:', err));

  return res.json({
    success: true,
    data: {
      id: payment.id,
      status: payment.status,
      claimedAmount,
    },
  });
});

/**
 * Подать чек об оплате.
 * POST /api/client-auth/payments/:id/receipt  (multipart: file + claimedAmount)
 */
export const submitPortalPaymentReceipt = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const resolved = await resolvePortalClientId(req);
  if (resolved.ok === false) {
    return res.status(resolved.status).json({ success: false, error: resolved.error });
  }
  const { clientId, tenantId, userType } = resolved;
  const paymentId = req.params.id;

  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      clientId,
      tenantId,
      status: { in: ['pending', 'overdue'] },
    },
    include: { receipt: true },
  });
  if (!payment) {
    return res.status(404).json({ success: false, error: 'Платёж не найден или уже оплачен' });
  }

  const claimedAmount = Number(req.body?.claimedAmount);
  if (!Number.isFinite(claimedAmount) || claimedAmount <= 0) {
    return res.status(400).json({ success: false, error: 'Укажите сумму оплаты' });
  }

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) {
    return res.status(400).json({ success: false, error: 'Приложите чек об оплате' });
  }

  const { safeUnlink } = await import('../utils/fileStorage');
  const pathMod = await import('path');
  const storagePath = pathMod
    .join('payment-receipts', tenantId, file.filename)
    .replace(/\\/g, '/');

  if (payment.receipt) {
    safeUnlink(payment.receipt.storagePath);
    await prisma.paymentReceipt.delete({ where: { id: payment.receipt.id } });
  }

  const submittedByKind = userType === 'parent' ? 'parent' : 'client';
  const submittedById =
    userType === 'parent'
      ? String((req as any).parent?.id || '')
      : String((req as any).client?.id || clientId);

  await prisma.paymentReceipt.create({
    data: {
      paymentId: payment.id,
      storagePath,
      mimeType: file.mimetype,
      originalName: file.originalname,
      claimedAmount,
      submittedByKind,
      submittedById,
    },
  });

  const updated = await prisma.payment.update({
    where: { id: payment.id },
    data: { status: 'awaiting_confirmation' },
  });

  const { notifyFinanceChange } = await import('../services/notificationDomainHooks');
  void notifyFinanceChange({
    tenantId,
    title: 'Чек на проверке',
    body: `${claimedAmount.toLocaleString('ru-RU')} ₽`,
    branchId: payment.branchId,
    entityUrl: '/finance',
  }).catch((err) => console.error('[Notifications] finance:', err));

  return res.json({
    success: true,
    data: {
      id: updated.id,
      status: updated.status,
      claimedAmount,
    },
  });
});

/**
 * Смена пароля ученика/родителя в ЛК (текущая сессия сохраняется, остальные завершаются).
 */
export const changePortalPassword = asyncHandler(async (req: Request, res: Response<ApiResponse>) => {
  const userType = (req as any).userType as 'client' | 'parent' | undefined;
  const clientId = (req as any).client?.id as string | undefined;
  const parentId = (req as any).parent?.id as string | undefined;
  const authSessionId = (req as any).authSessionId as string | undefined;

  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      success: false,
      error: 'Укажите текущий и новый пароль',
    });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'Новый пароль должен содержать минимум 6 символов',
    });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({
      success: false,
      error: 'Новый пароль должен отличаться от текущего',
    });
  }

  if (userType === 'client' && clientId) {
    const client = await prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, password: true },
    });
    if (!client?.password) {
      return res.status(400).json({
        success: false,
        error: 'Пароль ещё не задан. Завершите регистрацию аккаунта.',
      });
    }
    const ok = await bcrypt.compare(currentPassword, client.password);
    if (!ok) {
      return res.status(400).json({ success: false, error: 'Текущий пароль неверен' });
    }
    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await prisma.client.update({
      where: { id: clientId },
      data: { password: hash },
    });
    if (authSessionId) {
      await revokeOtherAuthSessions('CLIENT', clientId, authSessionId);
    }
    return res.json({ success: true, data: { message: 'Пароль успешно изменён' } });
  }

  if (userType === 'parent' && parentId) {
    const parent = await prisma.parent.findUnique({
      where: { id: parentId },
      select: { id: true, password: true },
    });
    if (!parent?.password) {
      return res.status(400).json({
        success: false,
        error: 'Пароль ещё не задан. Завершите регистрацию аккаунта.',
      });
    }
    const ok = await bcrypt.compare(currentPassword, parent.password);
    if (!ok) {
      return res.status(400).json({ success: false, error: 'Текущий пароль неверен' });
    }
    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await prisma.parent.update({
      where: { id: parentId },
      data: { password: hash },
    });
    if (authSessionId) {
      await revokeOtherAuthSessions('PARENT', parentId, authSessionId);
    }
    return res.json({ success: true, data: { message: 'Пароль успешно изменён' } });
  }

  return res.status(401).json({ success: false, error: 'Не авторизован' });
});

