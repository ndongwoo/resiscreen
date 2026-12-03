/**
 * SCIE 직접 확인용 저널 목록.
 * 학회 SCIE 목록을 받지 못하는 경우, 취합한 실태조사서에서 SCI/SCIE로 적힌 저널만 모아
 * 사람이 Clarivate Master Journal List(MJL)에서 하나씩 확인하도록 한다.
 * 확인을 마친 파일은 그대로 SCIE 목록으로 불러온다(구분 칸: scieStatus 참고).
 * 결과에는 저널 정보만 넣는다(병원·저자·논문 제목 없음).
 */
import { JournalIndex, normIssn, normJournalName, scieStatus, type JournalList } from './journals.ts';

export interface JournalMention {
  /** 실태조사서에 적은 저널명 */
  journal: string;
  /** 서지 조회로 확인한 ISSN(없으면 빈 배열) */
  issn: string[];
  /** 서지의 저널명 */
  matched_journal?: string;
}

export interface WorksheetRow {
  /** 대표 저널명(서지 저널명 우선) */
  name: string;
  /** 실태조사서에 적힌 표기(이름이 같으면 하나만). 서지가 엉뚱한 저널로 일치했는지 확인자가 대조한다 */
  variants: string[];
  issn: string;
  eissn: string;
  papers: number;
  /** 이전 확인 목록에 있던 구분 값(다시 확인할 필요 없음) */
  previous_status?: string;
}

export const MJL_URL = 'https://mjl.clarivate.com/search-results';

/** MJL 검색 주소: ISSN이 있으면 ISSN, 없으면 저널명으로 찾는다 */
export function mjlLink(row: Pick<WorksheetRow, 'issn' | 'eissn' | 'name'>): string {
  const i = row.issn || row.eissn;
  if (i) return `${MJL_URL}?issn=${i.slice(0, 4)}-${i.slice(4)}&hide_exact_match_fl=true`;
  return `${MJL_URL}?search=${encodeURIComponent(row.name)}`;
}

/**
 * 같은 저널 묶기: ISSN이 하나라도 겹치거나, 정규화한 이름이 같으면 한 저널로 본다.
 * previous(이전에 확인한 목록)가 있으면 이미 등재·ESCI·미등재로 판정된 저널은 결과에서 뺀다
 * (구분이 비었거나 '확인 전'인 저널은 다시 넣는다).
 */
export function groupJournals(mentions: JournalMention[], previous?: JournalList): { rows: WorksheetRow[]; skipped: number } {
  const parent: number[] = [];
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const keyOwner = new Map<string, number>();
  const ms = mentions.map((m) => ({ ...m, journal: unescapeName(m.journal), matched_journal: m.matched_journal && unescapeName(m.matched_journal), issn: [...new Set(m.issn.map(normIssn).filter(Boolean))] })).filter((m) => m.journal || m.issn.length);
  ms.forEach((m, i) => {
    parent[i] = i;
    const keys = [...m.issn.map((x) => `i:${x}`), ...[m.journal, m.matched_journal].map((n) => normJournalName(n)).filter((n) => n.length >= 3).map((n) => `n:${n}`)];
    for (const k of keys) {
      const o = keyOwner.get(k);
      if (o === undefined) keyOwner.set(k, i);
      else union(o, i);
    }
  });
  const groups = new Map<number, typeof ms>();
  ms.forEach((m, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), m]);
  });
  const prev = previous ? new JournalIndex(previous) : null;
  const rows: WorksheetRow[] = [];
  let skipped = 0;
  for (const g of groups.values()) {
    const issns = [...new Set(g.flatMap((m) => m.issn))];
    const most = (xs: string[]) => {
      const c = new Map<string, number>();
      for (const x of xs) if (x) c.set(x, (c.get(x) ?? 0) + 1);
      return [...c.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
    };
    const name = most(g.map((m) => m.matched_journal ?? '')) || most(g.map((m) => m.journal));
    const seen = new Set<string>();
    const variants = g.map((m) => m.journal.trim()).filter((j) => j && !seen.has(normJournalName(j)) && seen.add(normJournalName(j)));
    const hit = prev?.find(issns, [name, ...variants]);
    if (hit && hit.entry.status !== undefined && hit.entry.status.trim() && !/확인\s*전|미확인/.test(hit.entry.status)) {
      skipped++;
      continue;
    }
    rows.push({ name, variants, issn: issns[0] ?? '', eissn: issns[1] ?? '', papers: g.length, ...(hit && hit.entry.status !== undefined ? { previous_status: hit.entry.status } : {}) });
  }
  rows.sort((a, b) => b.papers - a.papers || a.name.localeCompare(b.name));
  return { rows, skipped };
}

/** 서지 저널명에 남은 HTML 문자 참조(&amp; 등)를 푼다 */
function unescapeName(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .trim();
}

/** 확인 목록 구분 칸에 고를 값. 이 값은 scieStatus가 그대로 판정한다 */
export const STATUS_OPTIONS = ['SCIE', 'SCI', 'ESCI만', '미등재', '못 찾음'] as const;

/** 구분 칸 선택값이 엔진 판정과 맞는지 확인(시험용) */
export function statusOptionsConsistent(): boolean {
  const want: Record<string, string> = { SCIE: 'listed', SCI: 'listed', 'ESCI만': 'esci', 미등재: 'not_listed', '못 찾음': 'not_listed' };
  return STATUS_OPTIONS.every((s) => scieStatus({ issn: '', eissn: '', status: s }) === want[s]);
}
