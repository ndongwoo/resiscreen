/** 논문 검사(시트 안 검사 + 가짜 서지 응답). 실제 네트워크를 쓰지 않는다. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkWorkbook } from '../../src/engine/index.ts';
import { BiblioClient } from '../../src/engine/biblio/client.ts';
import { BiblioCache, MemoryCache } from '../../src/engine/biblio/cache.ts';
import type { FetchLike } from '../../src/engine/biblio/throttle.ts';
import type { JournalList, JournalLists } from '../../src/engine/journals.ts';
import type { Finding } from '../../src/engine/report.ts';
import { buildXlsx, type CellSpec } from '../helpers/build_xlsx.ts';
import { syntheticForm } from '../helpers/synthetic_form.ts';
import { loadFormulas, loadRules } from '../helpers/load.ts';
import { SETTINGS, crossrefItem, crossrefSearch, fakeFetch, pubmedEmpty } from '../helpers/biblio_fake.ts';

const rules = loadRules();
const formulas = loadFormulas();
const by = (fs: Finding[], id: string) => fs.filter((f) => f.ruleId === id);

const KCI: JournalLists = {
  kci: { source: 'test', as_of: '2025-08-25', journals: [{ issn: '2222-2222', eissn: '', name_ko: '대한합성학회지', name_en: 'Korean Journal of Synthesis', status: '등재' }] },
  related: { source: 'test', as_of: '2026-11-26', journals: [{ issn: '', eissn: '', name_ko: '대한비과학회지', aliases: ['Journal of Rhinology'] }] },
};

async function run(paperPatch: Record<string, CellSpec | undefined>, fetchFn: FetchLike | null, journals: JournalLists = KCI, extra: { signal?: AbortSignal } = {}) {
  const bytes = await buildXlsx(syntheticForm(rules, formulas, { papers: 1, patch: { 논문: paperPatch } }));
  const biblio = fetchFn ? new BiblioClient(fetchFn, SETTINGS, new BiblioCache(new MemoryCache(), 30), 2025) : null;
  return checkWorkbook({ bytes, fileName: 'x.xlsx', rules, formulas, biblio, journals, signal: extra.signal });
}

const onlyCrossref = (item: Record<string, unknown>) => fakeFetch({ crossref: () => crossrefSearch([crossrefItem(item)]), pubmed: pubmedEmpty }).f;

describe('시트 안 검사', () => {
  it('저널종류가 선택지가 아니면 ERROR', async () => {
    expect(by((await run({ D4: 'SCI' }, null)).findings, 'P-REQ-01').map((f) => f.cell)).toEqual(['D4']);
  });
  it('저자 수: 해당 병원 수가 총수보다 크면 WARNING', async () => {
    expect(by((await run({ J4: 2 }, null)).findings, 'P-COUNT-01').map((f) => f.cell)).toEqual(['J4']);
  });
  it('기재 출판연도가 기준 연도가 아니면 WARNING', async () => {
    expect(by((await run({ Q4: '2024.12.30' }, null)).findings, 'P-QYEAR-01')).toHaveLength(1);
  });
  it('조회를 끄면 INFO 1건', async () => {
    const r = await run({}, null);
    expect(by(r.findings, 'P-BIB-OFF')).toHaveLength(1);
    expect(r.biblio.skipped).toBe(true);
  });
});

describe('주저자 신분(학회 결과표 기준)', () => {
  const runAuthors = async (paper: Record<string, CellSpec | undefined>, staff: string[] = ['가상일', '가상이']) => {
    const a21: Record<string, CellSpec> = {};
    staff.forEach((n, i) => (a21[`B${5 + i}`] = n));
    const bytes = await buildXlsx(syntheticForm(rules, formulas, { papers: 1, patch: { 논문: paper, 'A-2-1': a21 } }));
    return (await checkWorkbook({ bytes, fileName: 'x.xlsx', rules, formulas, biblio: null, journals: KCI })).findings;
  };
  it('명단에 있는 전문의만 해당 병원 저자로 셌으면 결과 없음', async () => {
    const f = await runAuthors({ F4: '가상일', G4: '전문의', H4: '가상병원 이비인후과', K4: '가상이', L4: '전문의', M4: '가상병원 이비인후과' });
    expect(by(f, 'P-AUTH-ROLE').concat(by(f, 'P-AUTH-ROSTER'))).toEqual([]);
  });
  it('연구원·다른 과 전문의를 해당 병원 저자로 세면 WARNING, 0으로 적었으면 결과 없음', async () => {
    const bad = await runAuthors({ F4: '가상삼', G4: '연구원', H4: '가상대학교 공과대학', K4: '가상사', L4: '전문의', M4: '가상병원 영상의학과' });
    expect(by(bad, 'P-AUTH-ROLE').map((x) => x.cell)).toEqual(['J4', 'O4']);
    const ok = await runAuthors({ F4: '가상삼', G4: '연구원', H4: '가상대학교 공과대학', J4: 0, K4: '가상이', L4: '전문의', M4: '가상병원 이비인후과' });
    expect(by(ok, 'P-AUTH-ROLE')).toEqual([]);
  });
  it('공동 저자 칸은 줄마다 짝짓고, 한 사람이 연구원·전문의를 함께 적으면 대상으로 본다', async () => {
    const f = await runAuthors({ F4: '가상삼\n가상일', G4: '연구원\n전문의', H4: '가상연구소\n가상병원 이비인후과', I4: 2, J4: 1, K4: '가상이', L4: '연구원/전문의', M4: '가상병원 이비인후과, 가상대학교 의생명과학과' });
    expect(by(f, 'P-AUTH-ROLE')).toEqual([]);
    expect(by(f, 'P-AUTH-ROSTER')).toEqual([]);
  });
  it('총 2명인데 이름을 1명만 적은 경우는 신분 경고를 내지 않는다', async () => {
    expect(by(await runAuthors({ F4: '가상일', G4: '전문의', H4: '가상병원 이비인후과', I4: 2, J4: 2 }), 'P-AUTH-ROLE')).toEqual([]);
  });
  it('명단에 없는 전문의를 해당 병원 저자로 세면 INFO, 전공의·비고에 퇴국 표시는 넘어간다', async () => {
    const f = await runAuthors({ F4: '가상오', G4: '전문의', H4: '가상병원 이비인후과', K4: '가상육', L4: '전공의', M4: '가상병원 이비인후과' });
    expect(by(f, 'P-AUTH-ROSTER').map((x) => x.cell)).toEqual(['F4']);
    expect(by(f, 'P-AUTH-ROSTER')[0]!.message).toContain('(가상오)');
    expect(by(await runAuthors({ F4: '가상오', G4: '전문의', R4: '가상 퇴국 2020' }), 'P-AUTH-ROSTER')).toEqual([]);
  });
  it('명단 시트가 비어 있으면 대조하지 않는다', async () => {
    expect(by(await runAuthors({ F4: '가상오', G4: '전문의' }, []), 'P-AUTH-ROSTER')).toEqual([]);
  });
});

describe('외부 조회 실패(네트워크 끊김)', () => {
  it('검사는 끝까지 돌고 논문에만 "확인 불가" WARNING', async () => {
    const { f } = fakeFetch({});
    const r = await run({}, f);
    expect(r.supported).toBe(true);
    expect(by(r.findings, 'P-BIB-FAIL').map((x) => x.cell)).toEqual(['B4']);
    expect(r.findings.filter((x) => x.level === 'ERROR')).toEqual([]);
    expect(r.biblio).toMatchObject({ attempted: 1, failed: 1, skipped: false });
  });
  it('취소하면 남은 논문은 확인 불가로 표시하고 끝난다', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await run({}, onlyCrossref({}), KCI, { signal: ctrl.signal });
    expect(r.biblio.cancelled).toBe(true);
    expect(by(r.findings, 'P-BIB-FAIL')[0]!.detail).toMatchObject({ cancelled: true });
  });
});

describe('서지 대조', () => {
  it('완전 일치 → 논문 경고 없음', async () => {
    const r = await run({}, onlyCrossref({}));
    expect(r.findings.filter((f) => f.ruleId.startsWith('P-') && f.level !== 'INFO')).toEqual([]);
  });
  it('확신 미달 → 자동 확인 불가 WARNING과 후보 표시(불일치로 단정하지 않음)', async () => {
    const r = await run({}, onlyCrossref({ title: ['Synthetic study number one about another thing'] }));
    const f = by(r.findings, 'P-BIB-UNSURE');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain('후보');
    expect(f[0]!.message).not.toContain('불인정');
  });
  it('국내지(유관학회지 기재)를 찾지 못하면 INFO, 해외지는 WARNING', async () => {
    const none = fakeFetch({ crossref: () => crossrefSearch([]), pubmed: pubmedEmpty }).f;
    const dom = by((await run({ D4: '유관학회지', C4: 'Journal of Rhinology' }, none)).findings, 'P-BIB-UNSURE');
    expect(dom.map((f) => f.level)).toEqual(['INFO']);
    const foreign = by((await run({}, none)).findings, 'P-BIB-UNSURE');
    expect(foreign.map((f) => f.level)).toEqual(['WARNING']);
  });
  it('출처별 찾음·없음·실패·재시도 수와 논문별 결과를 낸다', async () => {
    let cr = 0;
    const f = fakeFetch({
      crossref: () => (++cr === 1 ? { status: 503, ok: false, text: async () => '' } : crossrefSearch([crossrefItem()])),
    }).f; // PubMed는 네트워크 오류
    const r = await run({}, f);
    expect(r.biblio.bySource?.crossref).toMatchObject({ ok: 1, error: 0, retries: 1 });
    expect(r.biblio.bySource?.pubmed).toMatchObject({ ok: 0, error: 1, retries: 3 });
    expect(r.papers).toEqual([
      expect.objectContaining({ row: 4, status: 'matched', domestic: false, sources: { crossref: { status: 'ok', cache: 'fresh' }, pubmed: { status: 'error', error: 'network', cache: 'fresh' } } }),
    ]);
  });
  it('Epub(권·호·쪽 없음) → 정식 출판 전 WARNING', async () => {
    const r = await run({}, onlyCrossref({ volume: undefined, issue: undefined, page: undefined, 'published-print': undefined, 'published-online': { 'date-parts': [[2025, 2, 1]] }, published: { 'date-parts': [[2025, 2, 1]] } }));
    expect(by(r.findings, 'P-EPUB-01')).toHaveLength(1);
  });
  it('정식 출판연도가 기준 연도가 아니면 WARNING(기재 날짜가 Epub 날짜인 경우)', async () => {
    const r = await run({ Q4: '2025.12.01' }, onlyCrossref({ 'published-print': { 'date-parts': [[2026, 2]] }, 'published-online': { 'date-parts': [[2025, 12, 1]] } }));
    const f = by(r.findings, 'P-YEAR-01');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain('2026-02');
  });
  it('Letter → 불인정 형식 WARNING, 원저 기재인데 종설 → WARNING', async () => {
    const pm = (type: string) =>
      fakeFetch({
        crossref: () => crossrefSearch([]),
        pubmed: (u) =>
          u.includes('esearch')
            ? { status: 200, ok: true, text: async () => JSON.stringify({ esearchresult: { idlist: ['1'] } }) }
            : {
                status: 200,
                ok: true,
                text: async () =>
                  `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article><Journal><ISSN>1111-1111</ISSN><JournalIssue CitedMedium="Print"><Volume>1</Volume><PubDate><Year>2025</Year></PubDate></JournalIssue><Title>Journal of Synthetic Testing</Title></Journal><ArticleTitle>Synthetic study number 1</ArticleTitle><Pagination><MedlinePgn>1-5</MedlinePgn></Pagination><PublicationTypeList><PublicationType>${type}</PublicationType></PublicationTypeList></Article></MedlineCitation><PubmedData><PublicationStatus>ppublish</PublicationStatus></PubmedData></PubmedArticle></PubmedArticleSet>`,
              },
      }).f;
    expect(by((await run({}, pm('Letter'))).findings, 'P-TYPE-01')).toHaveLength(1);
    expect(by((await run({ D4: '한이인지(원저)', C4: 'Korean Journal of Synthesis' }, pm('Review'))).findings, 'P-TYPE-02')).toHaveLength(0); // 저널 불일치라 매칭 안 됨
    expect(by((await run({ D4: '한이인지(원저)' }, pm('Review'))).findings, 'P-TYPE-02')).toHaveLength(1);
  });
  it('공동 제1저자 표시 의심', async () => {
    const f = fakeFetch({
      crossref: () => crossrefSearch([]),
      pubmed: (u) =>
        u.includes('esearch')
          ? { status: 200, ok: true, text: async () => JSON.stringify({ esearchresult: { idlist: ['1'] } }) }
          : {
              status: 200,
              ok: true,
              text: async () =>
                `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article><Journal><JournalIssue CitedMedium="Print"><Volume>1</Volume><PubDate><Year>2025</Year></PubDate></JournalIssue><Title>Journal of Synthetic Testing</Title></Journal><ArticleTitle>Synthetic study number 1</ArticleTitle><AuthorList><Author EqualContrib="Y"/><Author EqualContrib="Y"/></AuthorList></Article></MedlineCitation><PubmedData><PublicationStatus>ppublish</PublicationStatus></PubmedData></PubmedArticle></PubmedArticleSet>`,
            },
    }).f;
    expect(by((await run({}, f)).findings, 'P-AUTH-01').map((x) => x.cell)).toEqual(['I4']);
  });
  it('부실 의심(ENT Journal 1~2쪽) → INFO', async () => {
    const r = await run({ C4: 'Ear, Nose & Throat Journal' }, onlyCrossref({ 'container-title': ['Ear, Nose & Throat Journal'], page: '5-6' }));
    expect(by(r.findings, 'P-PRED-01').map((f) => f.level)).toEqual(['INFO']);
  });
});

describe('연락처는 결과에 남지 않는다', () => {
  it('보고서·결과 엑셀에 연락처 이메일이 없다', async () => {
    const { reportToXlsx } = await import('../../src/engine/export.ts');
    const { loadWorkbook } = await import('../../src/engine/xlsx/workbook.ts');
    const bytes = await buildXlsx(syntheticForm(rules, formulas, { papers: 1 }));
    const biblio = new BiblioClient(onlyCrossref({}), SETTINGS, new BiblioCache(new MemoryCache(), 30), 2025, 'person@hospital.example');
    const r = await checkWorkbook({ bytes, fileName: 'x.xlsx', rules, formulas, biblio, journals: KCI });
    expect(JSON.stringify(r)).not.toContain('person@hospital.example');
    const wb = await loadWorkbook(await reportToXlsx(r));
    const all = wb.sheets.flatMap((s) => [...s.cells.values()].map((c) => String(c.value))).join(' ');
    expect(all).not.toContain('person@hospital.example');
    expect(all).toContain('KCI 목록 기준일');
  });
});

describe('저널 등재 목록', () => {
  it('국내지 기재인데 KCI·유관학회지 목록에 없음 → WARNING, 유관학회지 별칭은 인정', async () => {
    expect(by((await run({ D4: '연구재단등재(후보)지', C4: '없는 학회지' }, null)).findings, 'P-JOUR-KCI')).toHaveLength(1);
    expect(by((await run({ D4: '연구재단등재(후보)지', C4: 'Korean Journal of Synthesis' }, null)).findings, 'P-JOUR-KCI')).toHaveLength(0);
    expect(by((await run({ D4: '유관학회지', C4: 'Journal of Rhinology' }, null)).findings, 'P-JOUR-KCI')).toHaveLength(0);
  });
  it('발행되지 않는 학술지(대한기관식도과학회지)로 적으면 WARNING, 유관학회지로는 그대로 인정', async () => {
    const related = JSON.parse(readFileSync(new URL('../../data/journals/kci_related.json', import.meta.url), 'utf8')) as JournalList;
    const lists: JournalLists = { ...KCI, related };
    for (const name of ['대한기관식도과학회지', 'Journal of Korean Bronchoesophagological Society']) {
      const r = await run({ D4: '유관학회지', C4: name }, null, lists);
      const f = by(r.findings, 'P-JOUR-DEFUNCT');
      expect(f.map((x) => [x.level, x.cell])).toEqual([['WARNING', 'C4']]);
      expect(f[0]!.message).toBe('2014년부터 CEO로 통합되어 현재 발행되지 않는 학술지입니다. 학술지명을 확인하세요.');
      expect(by(r.findings, 'P-JOUR-KCI')).toHaveLength(0);
    }
    for (const name of ['Clinical and Experimental Otorhinolaryngology', '대한비과학회지'])
      expect(by((await run({ D4: '유관학회지', C4: name }, null, lists)).findings, 'P-JOUR-DEFUNCT')).toHaveLength(0);
    const entry = related.journals.find((j) => j.name_ko === '대한기관식도과학회지')!;
    expect(entry).toMatchObject({ issn: '1226-0916', discontinued: { since: '2014-01-01', merged_into_short: 'CEO' } });
  });
  it('SCIE 목록이 없으면 INFO, 있으면 ISSN으로 대조하고 ESCI 단독은 WARNING', async () => {
    expect(by((await run({}, null)).findings, 'P-JOUR-SCIE-SKIP')).toHaveLength(1);
    // 목록이 없으면 논문마다 MJL 확인 링크: 서지 ISSN이 있으면 ISSN, 없으면 저널명으로 검색
    const withIssn = by((await run({}, onlyCrossref({}))).findings, 'P-JOUR-SCIE-SKIP');
    expect(withIssn).toHaveLength(1);
    expect(withIssn[0]).toMatchObject({ level: 'INFO', row: 4, detail: { link: 'https://mjl.clarivate.com/search-results?issn=1111-1111&hide_exact_match_fl=true', issn: '11111111' } });
    expect(withIssn[0]!.message).toContain('ISSN 1111-1111');
    expect(String(by((await run({}, null)).findings, 'P-JOUR-SCIE-SKIP')[0]!.detail?.['link'])).toMatch(/^https:\/\/mjl\.clarivate\.com\/search-results\?search=/);
    expect(by((await run({}, onlyCrossref({}), { ...KCI, scie: { source: 's', as_of: '', journals: [] } })).findings, 'P-JOUR-SCIE-SKIP')).toHaveLength(0);
    const scie = (status: string): JournalLists => ({ ...KCI, scie: { source: 'scie.csv', as_of: '', journals: [{ issn: '11111111', eissn: '', name_en: 'Journal of Synthetic Testing', status }] } });
    expect(by((await run({}, onlyCrossref({}), scie('SCIE'))).findings, 'P-JOUR-SCIE')).toHaveLength(0);
    expect(by((await run({}, onlyCrossref({}), scie('ESCI'))).findings, 'P-JOUR-SCIE')[0]!.detail).toMatchObject({ esci_only: true });
    const other: JournalLists = { ...KCI, scie: { source: 'scie.csv', as_of: '', journals: [{ issn: '99999999', eissn: '', name_en: 'Other' }] } };
    expect(by((await run({}, onlyCrossref({}), other)).findings, 'P-JOUR-SCIE')).toHaveLength(1);
  });

  it('직접 확인한 목록: 구분이 미등재·빈칸이면 등재로 보지 않고, 서지 ISSN을 논문 결과에 남긴다', async () => {
    const scie = (status: string): JournalLists => ({ ...KCI, scie: { source: '확인목록.xlsx', as_of: '', journals: [{ issn: '11111111', eissn: '', name_en: 'Journal of Synthetic Testing', status }] } });
    for (const s of ['미등재', '', '못 찾음'])
      expect(by((await run({}, onlyCrossref({}), scie(s))).findings, 'P-JOUR-SCIE')[0]!.detail).toMatchObject({ esci_only: false, list_status: s });
    expect(by((await run({}, onlyCrossref({}), scie('ESCI만'))).findings, 'P-JOUR-SCIE')[0]!.detail).toMatchObject({ esci_only: true });
    const r = await run({}, onlyCrossref({}), scie('SCI'));
    expect(by(r.findings, 'P-JOUR-SCIE')).toHaveLength(0);
    expect(r.papers?.[0]).toMatchObject({ issn: ['11111111'], matched_journal: 'Journal of Synthetic Testing' });
  });
});

describe('DOI 열이 있는 양식', () => {
  it('DOI가 있으면 DOI로 먼저 조회하고, 형식이 틀리면 WARNING', async () => {
    const { f, calls } = fakeFetch({ crossref: () => ({ status: 200, ok: true, text: async () => JSON.stringify({ message: crossrefItem() }) }), pubmed: pubmedEmpty });
    await run({ X3: 'DOI', X4: '10.1234/a' }, f);
    expect(calls[0]).toContain('/works/10.1234%2Fa');
    expect(by((await run({ X3: 'DOI', X4: 'abc' }, null)).findings, 'P-DOI-01').map((x) => x.cell)).toEqual(['X4']);
  });
});

import { checkWorkbookSession, recheckPapers } from '../../src/engine/index.ts';

describe('다시 조회(논문 한 편만)', () => {
  it('캐시를 무시하고 그 논문만 다시 조회해 그 행의 결과만 바꾼다', async () => {
    const bytes = await buildXlsx(syntheticForm(rules, formulas, { papers: 2, patch: { 논문: { J4: 2 } } })); // 4행: 저자 수 WARNING(시트 안 검사)
    let mode: 'fail' | 'ok' = 'fail';
    const { f, calls } = fakeFetch({ crossref: () => (mode === 'fail' ? { status: 503, ok: false, text: async () => '' } : crossrefSearch([crossrefItem()])), pubmed: pubmedEmpty });
    const client = new BiblioClient(f, { ...SETTINGS, retries: 0 }, new BiblioCache(new MemoryCache(), 30), 2025);
    const { report, session } = await checkWorkbookSession({ bytes, fileName: 'x.xlsx', rules, formulas, biblio: client, journals: KCI });
    // 4·5행 모두 Crossref 실패 + PubMed 없음 → 외부 서지 확인 불가
    expect(by(report.findings, 'P-BIB-FAIL').map((x) => x.row)).toEqual([4, 5]);
    const before5 = report.findings.filter((x) => x.row === 5 && x.sheet === '논문');
    mode = 'ok';
    const n = calls.length;
    const after = await recheckPapers(session!, [4], { client, journals: KCI });
    expect(calls.length).toBeGreaterThan(n); // 실제로 다시 요청함
    expect(by(after.findings, 'P-BIB-FAIL').map((x) => x.row)).toEqual([5]); // 4행만 바뀜
    expect(after.findings.filter((x) => x.row === 5 && x.sheet === '논문')).toEqual(before5);
    expect(by(after.findings, 'P-COUNT-01').map((x) => x.row)).toEqual([4]); // 시트 안 검사 결과는 그대로
    expect(after.papers?.find((p) => p.row === 4)?.status).toBe('matched');
    expect(after.papers?.find((p) => p.row === 4)?.sources['crossref']).toMatchObject({ status: 'ok', cache: 'fresh' });
    expect(after.summary.WARNING).toBe(after.findings.filter((x) => x.level === 'WARNING').length);
  });
  it('논문별 결과에 캐시 적중과 조회일을 표시한다', async () => {
    const store = new MemoryCache();
    const f = onlyCrossref({});
    const mk = () => new BiblioClient(f, SETTINGS, new BiblioCache(store, 30), 2025);
    const bytes = await buildXlsx(syntheticForm(rules, formulas, { papers: 1 }));
    await checkWorkbook({ bytes, fileName: 'x.xlsx', rules, formulas, biblio: mk(), journals: KCI });
    const r2 = await checkWorkbook({ bytes, fileName: 'x.xlsx', rules, formulas, biblio: mk(), journals: KCI });
    expect(r2.papers?.[0]?.sources['crossref']).toMatchObject({ status: 'ok', cache: 'hit', fetchedAt: new Date().toISOString().slice(0, 10) });
  });
});
