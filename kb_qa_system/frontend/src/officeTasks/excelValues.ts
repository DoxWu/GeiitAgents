// Excel's 1900 calendar includes a fictitious leap day. Keep all calculations
// timezone independent: a spreadsheet day is a calendar value, not an instant.
const DAY = 86_400_000;
const BASE_1900 = Date.UTC(1899, 11, 31);
const BASE_1904 = Date.UTC(1904, 0, 1);

export function dateSerial(text: string, use1904 = false): number | undefined {
  const match = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[ T](\d\d?):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!match) return;
  const [, y, , m, d, hour = '0', minute = '0', second = '0'] = match;
  const base = use1904 ? BASE_1904 : BASE_1900;
  const day = Date.UTC(+y, +m - 1, +d);
  if (+y < 1900 || day < base + (use1904 ? 0 : DAY) || +m < 1 || +m > 12 ||
    new Date(day).getUTCDate() !== +d || +hour >= 24 || +minute >= 60 || +second >= 60) return;
  return (day - base) / DAY + (!use1904 && day >= Date.UTC(1900, 2, 1) ? 1 : 0)
    + (+hour * 3600 + +minute * 60 + +second) / 86400;
}

type Display = 'date' | 'datetime' | 'time' | 'duration' | 'percent' | number | undefined;
const dateFormats = new Set([14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const timeFormats = new Set([18, 19, 20, 21, 32, 33, 45, 47]);

function displayFormat(id: number, custom?: string): Display {
  if (custom) {
    // Ignore quoted units, color/locale and escaped literals. Never interpret
    // arbitrary formatting expressions, external links or formula text.
    const pattern = custom.replace(/"[^"]*"|\\.|_.|\*./g, '').split(';')[0].toLowerCase();
    if (/\[(?:h+|s+|m+)\]/.test(pattern)) return 'duration';
    const code = pattern.replace(/\[[^\]]*\]/g, '').trim();
    if (/^0{2,64}$/.test(code)) return code.length;
    const date = /[yd]/.test(code);
    const time = /[hs]/.test(code);
    if (date && time) return 'datetime';
    if (date || !time && /^m{1,5}$/.test(code)) return 'date';
    if (time) return 'time';
    if (code.includes('%')) return 'percent';
    return;
  }
  if (dateFormats.has(id)) return 'date';
  if (timeFormats.has(id)) return 'time';
  if (id === 22) return 'datetime';
  if (id === 46) return 'duration';
  if (id === 9 || id === 10) return 'percent';
}

export function readDisplayFormats(styles?: XMLDocument): Display[] {
  if (!styles) return [];
  const formats = new Map<number, string>();
  for (const element of Array.from(styles.getElementsByTagNameNS('*', 'numFmt'))) {
    formats.set(Number(element.getAttribute('numFmtId')), element.getAttribute('formatCode') ?? '');
  }
  const group = styles.getElementsByTagNameNS('*', 'cellXfs')[0];
  return Array.from(group?.children ?? [], element => {
    const id = Number(element.getAttribute('numFmtId'));
    return displayFormat(id, formats.get(id));
  });
}

export function displayValue(raw: string, format: Display, use1904: boolean): string {
  if (!format || format === 'percent' || !raw.trim()) return raw;
  if (typeof format === 'number') return /^\d+$/.test(raw) ? raw.padStart(format, '0') : raw;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value >= 2958466) return raw;
  const days = Math.floor(value);
  const millis = Math.round((value - days) * DAY);
  const clock = new Date(millis).toISOString().slice(11, millis % 1000 ? 23 : 19);
  if (format === 'duration') return String(days * 24 + Math.floor(millis / 3600000)).padStart(2, '0') + clock.slice(2);
  if (format === 'time' && !days) return clock;
  const adjusted = use1904 ? days : days > 60 ? days - 1 : days;
  const stamp = new Date((use1904 ? BASE_1904 : BASE_1900) + adjusted * DAY + millis);
  if (stamp.getUTCFullYear() > 9999) return raw;
  const date = !use1904 && days === 60 ? '1900-02-29' : stamp.toISOString().slice(0, 10);
  return format === 'date' && !millis ? date : date + ' ' + clock;
}

// Excel preserves at most 15 significant decimal digits. IDs and high precision
// user values must survive a save/open round trip without silent rounding.
export function exactExcelNumber(text: string) {
  if (!/^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,3})?$/i.test(text)) return;
  const digits = text.split(/[eE]/)[0].replace(/[+\-.]/g, '').replace(/^0+/, '');
  if (digits.length > 15) return;
  const n = Number(text);
  if (!Number.isFinite(n) || digits && Math.abs(n) < 2.2250738585072014e-308 ||
      Math.abs(n) > 9.99999999999999e307) return;
  return n;
}
