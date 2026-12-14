import { getClientLocale } from '@/lib/i18n';

const CLOCK = { hour: '2-digit', minute: '2-digit' } as const;
const SHORT_DATE = { day: 'numeric', month: 'short' } as const;
const formatClock = dateFormatter(CLOCK);
const formatShortDate = dateFormatter(SHORT_DATE);
const formatDayTime = dateFormatter({ ...SHORT_DATE, ...CLOCK });

function dateFormatter(options: Intl.DateTimeFormatOptions) {
  // В длинной ленте достаточно одного форматтера на язык и формат.
  const byLocale = new Map<string, Intl.DateTimeFormat>();
  return (ts: number): string => {
    const locale = getClientLocale();
    let formatter = byLocale.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, options);
      byLocale.set(locale, formatter);
    }
    return formatter.format(ts);
  };
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Часы:минуты сообщения — форматом занимается Intl, а не мы: 24-часовой вид у
 * одних языков и AM/PM у других получаются сами, без записи в словарь.
 */
export function fmtClock(ts?: number): string {
  return formatClock(ts || Date.now());
}

/**
 * Дата и время — для находок поиска. В ленте хватает часов (какой это день,
 * видно по её ходу), а результат вырван из потока: без даты «14:20» не отвечает
 * на вопрос «когда это было», ради которого поиск и открывали.
 */
export function fmtDayTime(ts?: number): string {
  return formatDayTime(ts || Date.now());
}

/**
 * «Когда» для строки списка переписок. Сегодня — часами (их человек сверяет с
 * «только что»), вчера — словом, дальше — короткой датой без часов.
 *
 * Голые часы на каждой строке делали список нечитаемым в самом простом месте:
 * переписка трёхдневной давности подписана «20:41» ровно так же, как утренняя,
 * и порядок строк оставался единственным намёком на возраст.
 */
export function fmtListWhen(ts?: number): string {
  if (!ts) return '';
  const then = new Date(ts);
  const now = new Date();

  if (sameDay(then, now)) return fmtClock(ts);

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  // Именно -1 день, а не `fmtSince`: тот считает разницу в часах и на «вчера в
  // 23:50» сказал бы «час назад», хотя день уже другой.
  if (sameDay(then, yesterday)) {
    return new Intl.RelativeTimeFormat(getClientLocale(), { numeric: 'auto' }).format(-1, 'day');
  }

  return formatShortDate(ts);
}

/** Сколько времени в единице — от секунды к году. Порядок важен: ищем первую подходящую. */
const SINCE: [Intl.RelativeTimeFormatUnit, number][] = [
  ['second', 1000],
  ['minute', 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['year', 365 * 24 * 60 * 60 * 1000],
];

/**
 * «Пять минут назад», «вчера». Слова для каждой единицы и каждого языка знает
 * Intl, а не наш словарь: иначе в переводы уехали бы падежи и склонения
 * числительных — ровно то, на чём такие строки и ломаются.
 */
export function fmtSince(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const passed = Date.now() - ms;
  // Самая крупная единица, в которую прошедшее укладывается хотя бы раз: час
  // назад человеку сообщают часом, а не тремя тысячами шестьюстами секундами.
  let [unit, size] = SINCE[0];
  for (const [name, span] of SINCE) {
    if (Math.abs(passed) < span) break;
    [unit, size] = [name, span];
  }
  // `auto` даёт «вчера» вместо «1 день назад» там, где язык так говорит.
  return new Intl.RelativeTimeFormat(getClientLocale(), { numeric: 'auto' }).format(
    -Math.round(passed / size),
    unit,
  );
}

/** Человекочитаемый размер файла — единицы измерения тоже от Intl. */
export function fmtBytes(n?: number): string {
  if (!n && n !== 0) return '';
  const [value, unit, digits] =
    n < 1024
      ? [n, 'byte' as const, 0]
      : n < 1024 * 1024
        ? [n / 1024, 'kilobyte' as const, 0]
        : [n / 1024 / 1024, 'megabyte' as const, 1];
  return new Intl.NumberFormat(getClientLocale(), {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: digits,
  }).format(value);
}

/**
 * Короткий отпечаток для показа рядом с лицом: `6668·7aad`.
 *
 * Целиком отпечаток занимает девятнадцать знаков и в строку списка не влезает,
 * а нужен он там не для доказательства (доказывает подпись), а чтобы глазами
 * отличить двух тёзок. Первых четырёх байт для этого довольно, и точка вместо
 * дефиса — чтобы обрезанное не путали с полным.
 */
export function shortFingerprint(fingerprint: string): string {
  const groups = (fingerprint.match(/[0-9a-f]{4}/gi) ?? []).slice(0, 2);
  return groups.length ? groups.join('·') : fingerprint;
}
