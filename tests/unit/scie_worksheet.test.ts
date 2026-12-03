import { describe, expect, it } from 'vitest';
import { scieStatus } from '../../src/engine/journals.ts';
import { groupJournals, mjlLink, statusOptionsConsistent } from '../../src/engine/scie_worksheet.ts';

describe('SCIE 구분 칸 판정', () => {
  it('구분 칸이 없으면 등재, 있으면 SCIE·SCI만 등재', () => {
    const st = (status?: string) => scieStatus({ issn: '', eissn: '', ...(status === undefined ? {} : { status }) });
    expect(st()).toBe('listed');
    expect(st('SCIE')).toBe('listed');
    expect(st('Science Citation Index Expanded')).toBe('listed');
    expect(st('SCIE, ESCI')).toBe('listed');
    expect(st('ESCI')).toBe('esci');
    expect(st('Emerging Sources Citation Index')).toBe('esci');
    expect(st('SSCI')).toBe('not_listed');
    expect(st('Social Sciences Citation Index')).toBe('not_listed');
    expect(st('미등재')).toBe('not_listed');
    expect(st('SCIE 아님')).toBe('not_listed');
    expect(st('')).toBe('not_listed');
    expect(statusOptionsConsistent()).toBe(true);
  });
});

describe('확인용 저널 목록', () => {
  it('ISSN이나 이름이 겹치면 한 저널로 묶고 논문 수를 센다', () => {
    const { rows } = groupJournals([
      { journal: 'Laryngoscope', issn: ['0023-852X'], matched_journal: 'The Laryngoscope' },
      { journal: 'The laryngoscope', issn: [] },
      { journal: 'Laryngoscope Investig Otolaryngol', issn: ['2378-8038'], matched_journal: 'Laryngoscope Investigative Otolaryngology' },
      { journal: 'LIO', issn: ['2378-8038'] },
      { journal: 'Unknown J', issn: [] },
    ]);
    expect(rows.map((r) => [r.name, r.papers, r.issn])).toEqual([
      ['Laryngoscope Investigative Otolaryngology', 2, '23788038'],
      ['The Laryngoscope', 2, '0023852X'],
      ['Unknown J', 1, ''],
    ]);
    expect(rows[1]!.variants).toEqual(['Laryngoscope']);
    expect(rows[0]!.variants).toEqual(['Laryngoscope Investig Otolaryngol', 'LIO']);
  });

  it('이전 확인 목록에서 판정을 마친 저널은 빼고, 확인 전인 저널은 다시 넣는다', () => {
    const previous = {
      source: 'prev.xlsx',
      as_of: '',
      journals: [
        { issn: '0023852X', eissn: '', name_en: 'The Laryngoscope', status: 'SCIE' },
        { issn: '23788038', eissn: '', name_en: 'LIO', status: '' },
      ],
    };
    const { rows, skipped } = groupJournals([{ journal: 'Laryngoscope', issn: ['0023852X'] }, { journal: 'LIO', issn: ['2378-8038'] }], previous);
    expect(skipped).toBe(1);
    expect(rows.map((r) => r.issn)).toEqual(['23788038']);
  });

  it('MJL 링크: ISSN이 있으면 ISSN, 없으면 저널명', () => {
    expect(mjlLink({ issn: '0023852X', eissn: '', name: 'x' })).toContain('issn=0023-852X');
    expect(mjlLink({ issn: '', eissn: '', name: 'A & B' })).toContain('search=A%20%26%20B');
  });
});
