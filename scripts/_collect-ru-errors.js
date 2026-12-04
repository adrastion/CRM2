const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir)) {
    if (['node_modules', 'dist', 'build', '.git'].includes(n)) continue;
    const p = path.join(dir, n);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n) && !/\.test\.|\.spec\./.test(n)) out.push(p);
  }
  return out;
}

const patterns = [
  /badRequest\(\s*['`]([^'`]+)['`]/g,
  /notFound\(\s*['`]([^'`]+)['`]/g,
  /unauthorized\(\s*['`]([^'`]+)['`]/g,
  /forbidden\(\s*['`]([^'`]+)['`]/g,
  /conflict\(\s*['`]([^'`]+)['`]/g,
];

// Only match short-ish string literals in error/message keys on same line-ish
const lineErrorRe = /\b(?:error|message)\s*:\s*['`]([^'`\n]{3,160})['`]/g;
const throwRe = /throw new Error\(\s*['`]([^'`\n]{3,160})['`]/g;

const files = [
  ...walk(path.join(root, 'src', 'controllers')),
  ...walk(path.join(root, 'src', 'middleware')),
  ...walk(path.join(root, 'src', 'services')),
  ...walk(path.join(root, 'src', 'utils')),
  ...walk(path.join(root, 'client', 'src', 'utils')),
  ...walk(path.join(root, 'client', 'src', 'contexts')),
  ...walk(path.join(root, 'client', 'src', 'components')),
  ...walk(path.join(root, 'client', 'src', 'offline')),
];

const set = new Set();

function add(msg) {
  const m = (msg || '').trim();
  if (!m) return;
  if (!/[А-Яа-яЁё]/.test(m)) return; // only Russian user messages
  // skip obvious success messages? keep both errors and messages users see
  set.add(m);
}

for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  for (const re of [...patterns, lineErrorRe, throwRe]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) add(m[1]);
  }
}

// Add static handler / userError fallbacks
const extras = [
  'Внутренняя ошибка сервера',
  'Ошибка проверки: переданы некорректные данные',
  'Недействительный токен',
  'Срок действия токена истёк',
  'Ошибка проверки данных',
  'Аккаунт деактивирован',
  'Неверный логин или пароль',
  'Запись не найдена',
  'Связанная запись не существует',
  'Отсутствует обязательная связь',
  'Ошибка операции с базой данных',
  'Файл слишком большой',
  'Загружено слишком много файлов',
  'Неожиданное поле файла',
  'Ошибка загрузки файла',
  'Требуется повторный вход',
  'Недостаточно прав для этого действия',
  'Данные не найдены',
  'Конфликт данных. Возможно, запись уже существует',
  'Слишком много запросов. Подождите немного',
  'Внутренняя ошибка сервера. Попробуйте позже',
  'Превышено время ожидания ответа сервера',
  'Нет связи с сервером. Проверьте интернет.',
  'Не удалось выполнить действие',
  'Не удалось выполнить запрос',
  'Ошибка конфигурации приложения',
];
extras.forEach(add);

const list = [...set].sort((a, b) => a.localeCompare(b, 'ru'));
fs.writeFileSync(
  path.join(__dirname, '_ru-user-errors-list.json'),
  JSON.stringify({ count: list.length, messages: list }, null, 2),
  'utf8'
);
console.log('count', list.length);
