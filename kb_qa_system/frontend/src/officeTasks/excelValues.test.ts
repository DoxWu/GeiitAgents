import { describe, expect, it } from 'vitest';
import { dateSerial, displayValue, exactExcelNumber, readDisplayFormats } from './excelValues';

describe('Excel cell values', () => {
  it.each(['1904-01-01','2024-02-29','2026-12-31','2026-07-19 23:59:59','9999-12-31'])(
    'calendar-preserving date conversion in both calendars: %s', date => {
      for (const alternate of [false, true]) {
        const serial = dateSerial(date, alternate)!;
        expect(displayValue(String(serial), 'date', alternate)).toBe(date);
      }
    });
  it('treats the Excel leap-day exception explicitly and rejects invalid calendar input', () => {
    expect(dateSerial('1900/1/1')).toBe(1);
    expect(dateSerial('1900-02-28')).toBe(59);
    expect(dateSerial('1900-3-1')).toBe(61);
    expect(displayValue('60', 'date', false)).toBe('1900-02-29');
    for (const text of ['0001-01-01','1900-02-29','2026-02-29','2026-13-02','2026-01-00','2024-09-31','2026-04-01 24:00','2026-04-01 12:61','12/11/2026']) {
      expect(dateSerial(text)).toBeUndefined();
    }
  });
  it('interprets only display patterns and ignores literal suffixes', () => {
    const custom = ['yyyy年m月d日','dd/mm/yyyy hh:mm','[h]:mm','0.0" days"','000000','[$-F800]yyyy-mm-dd','0.00%'];
    const source = '<styleSheet><numFmts>' + custom.map((code, i) =>
      '<numFmt numFmtId="' + (164 + i) + '" formatCode="' + code.replace(/"/g,'&quot;') + '"/>').join('')
      + '</numFmts><cellXfs>' + custom.map((_, i) => '<xf numFmtId="' + (164 + i) + '"/>').join('')
      + '<xf numFmtId="14"/><xf numFmtId="20"/></cellXfs></styleSheet>';
    const formats = readDisplayFormats(new DOMParser().parseFromString(source,'application/xml'));
    expect(formats).toEqual(['date','datetime','duration',undefined,6,'date','percent','date','time']);
    expect(displayValue('1.5', formats[2], false)).toBe('36:00:00');
    expect(displayValue('25', formats[4], false)).toBe('000025');
    expect(displayValue('0.5', formats[8], false)).toBe('12:00:00');
    expect(displayValue('0.2', formats[6], false)).toBe('0.2');
  });
  it('retains numeric precision by declining lossy conversions', () => {
    for (const value of ['0055','-02.2','9007199254740991','0.1234567890123456','1e-510','Infinity','0x30','=1+1']) {
      expect(exactExcelNumber(value)).toBeUndefined();
    }
    for (const value of ['-0.01','0','-30','123456789012345','0.00001','1.5e-10']) {
      expect(exactExcelNumber(value)).toBe(Number(value));
    }
  });
});
