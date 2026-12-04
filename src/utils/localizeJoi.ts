import Joi from 'joi';

/** Человекочитаемые названия полей для сообщений валидации. */
const FIELD_LABELS: Record<string, string> = {
  firstName: 'Имя',
  lastName: 'Фамилия',
  middleName: 'Отчество',
  email: 'Электронная почта',
  password: 'Пароль',
  phone: 'Телефон',
  dateOfBirth: 'Дата рождения',
  gender: 'Пол',
  address: 'Адрес',
  role: 'Роль',
  title: 'Название',
  name: 'Название',
  description: 'Описание',
  amount: 'Сумма',
  status: 'Статус',
  type: 'Тип',
  clientId: 'Клиент',
  trainerId: 'Тренер',
  groupId: 'Группа',
  branchId: 'Филиал',
  hallId: 'Зал',
  membershipId: 'Абонемент',
  paymentId: 'Платёж',
  tenantId: 'Организация',
  startTime: 'Время начала',
  endTime: 'Время окончания',
  startDate: 'Дата начала',
  endDate: 'Дата окончания',
  dueDate: 'Срок оплаты',
  page: 'Страница',
  limit: 'Лимит',
  search: 'Поиск',
  photo: 'Фото',
  notes: 'Заметки',
  parents: 'Родители',
  fullName: 'ФИО',
  code: 'Код',
  planType: 'Тариф',
  subdomain: 'Поддомен',
};

function fieldLabel(path: (string | number)[]): string {
  if (!path.length) return 'поле';
  const key = String(path[0]);
  const base = FIELD_LABELS[key] || key;
  if (path.length === 1) return base;
  return `${base} (${path.join('.')})`;
}

/** Значения enum / коды → понятный русский для сообщений валидации. */
const VALUE_LABELS: Record<string, string> = {
  male: 'мужской',
  female: 'женский',
  other: 'другой',
  active: 'активный',
  pause: 'пауза',
  injury: 'травма',
  left: 'ушёл',
  PRESENT: 'присутствовал',
  ABSENT: 'отсутствовал',
  EXCUSED: 'уважительная причина',
  OPEN: 'открыта',
  DONE: 'выполнена',
  CANCELLED: 'отменена',
  DRAFT: 'черновик',
  LOW: 'низкий',
  MEDIUM: 'средний',
  HIGH: 'высокий',
  PERSONAL: 'личная',
  SHARED: 'общая',
  WARMUP: 'разминка',
  WORKOUT: 'основная часть',
  MAIN: 'основная часть',
  ADMIN: 'администратор',
  TRAINER: 'тренер',
  PROMOTER: 'промоутер',
  OWNER: 'владелец',
  CLIENT: 'клиент',
  mother: 'мать',
  father: 'отец',
  guardian: 'опекун',
  asc: 'по возрастанию',
  desc: 'по убыванию',
  income: 'доход',
  expense: 'расход',
  FREE: 'бесплатный',
  unlimited: 'без ограничений',
};

function valueLabel(v: unknown): string {
  if (v == null) return 'пусто';
  const s = String(v);
  return VALUE_LABELS[s] || s;
}

/**
 * Переводит деталь Joi в понятное русское сообщение.
 * Не опирается на английский текст detail.message.
 */
export function localizeJoiDetail(detail: Joi.ValidationErrorItem): string {
  const label = fieldLabel(detail.path || []);
  const limit = detail.context?.limit;
  const valids = detail.context?.valids as unknown[] | undefined;

  switch (detail.type) {
    case 'any.required':
    case 'any.only':
      if (detail.type === 'any.only' && valids?.length) {
        return `Поле «${label}» должно быть одним из: ${valids.map(valueLabel).join(', ')}`;
      }
      return `Укажите «${label}»`;
    case 'any.invalid':
      return `Некорректное значение поля «${label}»`;
    case 'any.unknown':
      return `Неизвестное поле «${label}»`;
    case 'string.base':
      return `«${label}» должно быть текстом`;
    case 'string.empty':
      return `Поле «${label}» не может быть пустым`;
    case 'string.min':
      return `«${label}» слишком короткое (минимум ${limit} симв.)`;
    case 'string.max':
      return `«${label}» слишком длинное (максимум ${limit} симв.)`;
    case 'string.email':
      return `«${label}» должно быть корректным адресом электронной почты`;
    case 'string.pattern.base':
      return `«${label}» имеет неверный формат`;
    case 'string.uri':
      return `«${label}» должно быть корректной ссылкой`;
    case 'number.base':
      return `«${label}» должно быть числом`;
    case 'number.min':
      return `«${label}» не может быть меньше ${limit}`;
    case 'number.max':
      return `«${label}» не может быть больше ${limit}`;
    case 'number.integer':
      return `«${label}» должно быть целым числом`;
    case 'boolean.base':
      return `«${label}» должно быть да или нет`;
    case 'date.base':
      return `«${label}» должно быть корректной датой`;
    case 'date.max':
      return `«${label}» не может быть в будущем`;
    case 'date.min':
      return `«${label}» слишком ранняя`;
    case 'array.base':
      return `«${label}» должно быть списком`;
    case 'array.min':
      return `В «${label}» нужно хотя бы ${limit} элемент(ов)`;
    case 'array.max':
      return `В «${label}» не больше ${limit} элемент(ов)`;
    case 'object.base':
      return `«${label}» должно быть объектом`;
    case 'object.unknown':
      return `Неизвестное поле «${label}»`;
    default:
      // Уже русское кастомное сообщение (например phoneSchema) — оставляем
      if (detail.message && /[А-Яа-яЁё]/.test(detail.message)) {
        return detail.message.replace(/"/g, '«').replace(/"/g, '»');
      }
      return `Некорректное значение поля «${label}»`;
  }
}

/** Русские названия полей Prisma для P2002. */
export const PRISMA_FIELD_LABELS: Record<string, string> = {
  email: 'электронная почта',
  subdomain: 'поддомен',
  phone: 'телефон',
  code: 'код',
  tenantId: 'организация',
  clientId: 'клиент',
  groupId: 'группа',
  periodKey: 'период',
  userId: 'пользователь',
  trainerId: 'тренер',
  threadKey: 'ключ чата',
};
