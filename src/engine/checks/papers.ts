/**
 * 논문(B-4-2) 검사.
 *  - 시트 안에서만 하는 검사(동기): 저널종류, 필수 칸, 저자 수, 기재 출판연도
 *  - 외부 서지 조회 검사(비동기, runPaperStage): 정식 출판·연도·형식·등재·공동 제1저자·부실 의심
 * 판정하지 않는다: 문구는 '확인 필요', '불인정될 수 있음'.
 */
import type { Context, Rule } from '../rules.ts';
import { makeFinding } from '../rules.ts';
import type { BiblioStats, Finding, PaperResult } from '../report.ts';
import { asText, isBlank, parseLooseDate, toNumber } from '../values.ts';
import { colToIndex, indexToCol } from '../xlsx/refs.ts';
import { formalDate, hasFormalEvidence, norm, normDoi, pageCount, validDoi } from '../biblio/match.ts';
import type { BiblioClient, LookupResult } from '../biblio/client.ts';
import type { BiblioRecord } from '../biblio/types.ts';
import { JournalIndex, mjlLink, normIssn, scieStatus, type JournalLists } from '../journals.ts';

export interface PapersConfig {
  sheet: string;
  header_row: number;
  first_row: number;
  last_row?: number;
  columns: Record<string, string>;
  doi_header?: string;
  claim_options: string[];
  claims: Record<string, string[]>;
  letter_types?: string[];
  non_original_types?: string[];
  predatory?: { journals: string[]; title_keywords: string[]; max_pages: number };
  journal_lists?: Record<string, string>;
  authors?: AuthorsConfig;
}

/** 주저자(제1저자·교신저자) 신분 검사 설정 */
export interface AuthorsConfig {
  /** 이 단어가 직위에 있으면 점수 대상 신분(전문의·전공의 등) */
  physician_role: string;
  /** 소속에 이 단어가 있고 eligible_dept가 없으면 다른 과(또는 기관) */
  other_dept: string;
  eligible_dept: string;
  /** 명단 대조에서 빼는 직위(명단 시트가 없는 신분, 예: 전공의) */
  roster_skip_role: string;
  /** 비고에 이 단어가 있으면 명단 대조에서 뺀다(퇴국·이직 표시) */
  left_note: string;
  /** 이름 명단: 시트·열·시작 행 */
  roster: { sheet: string; cols: string[]; first_row: number }[];
}

interface AuthorGroup {
  name: string;
  role: string;
  affil: string;
  total: string;
  local: string;
}

const AUTHOR_GROUPS: AuthorGroup[] = [
  { name: 'first_author', role: 'first_author_role', affil: 'first_author_affil', total: 'first_author_total', local: 'first_author_local' },
  { name: 'corr_author', role: 'corr_role', affil: 'corr_affil', total: 'corr_total', local: 'corr_local' },
];

/** 한 칸에 여러 명을 줄바꿈·쉼표·슬래시·세미콜론으로 적은 경우 나눈다 */
export function splitList(text: string): string[] {
  return text
    .split(/[\n,;/·]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 이름 비교용: 공백·괄호 내용 제거 */
export function normName(text: string): string {
  return text.replace(/\([^)]*\)/g, '').replace(/\s+/g, '');
}

/** 저자별 점수 대상 여부. 이름·직위·소속 줄 수가 같으면 한 줄씩 짝짓고, 다르면 칸 전체로 본다 */
export function eligibleAuthors(names: string[], roles: string[], affils: string[], a: AuthorsConfig): { name: string; eligible: boolean; role: string }[] {
  const phys = new RegExp(a.physician_role, 'i');
  const other = new RegExp(a.other_dept, 'i');
  const ent = new RegExp(a.eligible_dept, 'i');
  const n = names.length;
  // 한 사람에 직위를 '연구원/전문의'처럼 함께 적은 경우: 이름이 1명이면 직위 칸 전체를 그 사람 것으로 본다
  const roleOf = (i: number) => (n === 1 ? roles.join(' ') : roles.length === n ? roles[i]! : '');
  const affilOf = (i: number) => (n === 1 ? affils.join(' ') : affils.length === n ? affils[i]! : '');
  return names.map((name, i) => {
    const role = roleOf(i);
    const affil = affilOf(i);
    const okRole = role === '' ? true : phys.test(role);
    const otherDept = affil !== '' && other.test(affil) && !ent.test(affil);
    return { name, role, eligible: okRole && !otherDept };
  });
}

export interface PaperRow {
  row: number;
  title: string;
  journal: string;
  claim: string;
  doi: string;
  doiRef?: string;
  claimedYear: number | null;
  firstAuthorTotal: number | null;
}

const LOCAL = new Set(['claim_type', 'required_cols', 'author_counts', 'claimed_year', 'author_role', 'author_roster']);

function cfg(ctx: Context): PapersConfig | undefined {
  return ctx.rules.papers;
}

export function paperRows(ctx: Context): PaperRow[] {
  const c = cfg(ctx);
  const sheet = c && ctx.wb.sheetByName.get(c.sheet);
  if (!c || !sheet) return [];
  const col = c.columns;
  let doiCol: string | undefined;
  if (c.doi_header) {
    const re = new RegExp(c.doi_header, 'i');
    for (const cell of sheet.cells.values()) if (cell.row === c.header_row && re.test(asText(cell).trim())) doiCol = indexToCol(cell.col);
  }
  const out: PaperRow[] = [];
  const titleCol = colToIndex(col['title']!);
  for (const cell of sheet.cells.values()) {
    if (cell.col !== titleCol || cell.row < c.first_row || cell.row > (c.last_row ?? 1e9) || isBlank(cell)) continue;
    const r = cell.row;
    const get = (k: string) => sheet.cells.get(`${col[k]}${r}`);
    const d = parseLooseDate(get('published'), ctx.wb.date1904);
    out.push({
      row: r,
      title: asText(cell).trim(),
      journal: asText(get('journal')).trim(),
      claim: asText(get('claim_type')).trim(),
      doi: doiCol ? asText(sheet.cells.get(`${doiCol}${r}`)).trim() : '',
      doiRef: doiCol ? `${doiCol}${r}` : undefined,
      claimedYear: d.invalid || d.year === undefined ? null : d.year,
      firstAuthorTotal: toNumber(get('first_author_total')),
    });
  }
  return out.sort((a, b) => a.row - b.row);
}

/** 동기 규칙 진입점(시트 안 검사). 외부 조회 규칙은 여기서 아무것도 내지 않는다 */
export function paperRule(ctx: Context, rule: Rule): Finding[] {
  const check = rule.target.check as string;
  if (!LOCAL.has(check)) return [];
  const c = cfg(ctx);
  const sheet = c && ctx.wb.sheetByName.get(c.sheet);
  if (!c || !sheet) return [];
  const col = c.columns;
  const out: Finding[] = [];
  if (check === 'author_role' || check === 'author_roster') return authorChecks(ctx, rule, c, check);
  for (const p of paperRows(ctx)) {
    const at = (k: string) => `${col[k]}${p.row}`;
    const cell = (k: string) => sheet.cells.get(at(k));
    if (check === 'claim_type' && !c.claim_options.includes(p.claim)) {
      out.push(makeFinding(rule, { sheet: c.sheet, cell: at('claim_type'), row: p.row, detail: { options: c.claim_options } }));
    } else if (check === 'required_cols') {
      const blanks = ['journal', 'published'].filter((k) => isBlank(cell(k)));
      if (blanks.length) out.push(makeFinding(rule, { sheet: c.sheet, cell: at(blanks[0]!), row: p.row, detail: { blank: blanks.map(at) } }));
    } else if (check === 'author_counts') {
      const n = (k: string) => toNumber(cell(k));
      const isInt = (v: number | null, min: number) => v !== null && Number.isInteger(v) && v >= min;
      const [I, J, N, O] = [n('first_author_total'), n('first_author_local'), n('corr_total'), n('corr_local')];
      const issues: string[] = [];
      if (!isInt(I, 1)) issues.push(at('first_author_total'));
      if (!isInt(N, 1)) issues.push(at('corr_total'));
      if (!isInt(J, 0) || (I !== null && J !== null && J > I)) issues.push(at('first_author_local'));
      if (!isInt(O, 0) || (N !== null && O !== null && O > N)) issues.push(at('corr_local'));
      if (issues.length) out.push(makeFinding(rule, { sheet: c.sheet, cell: issues[0], row: p.row, detail: { cells: issues } }));
    } else if (check === 'claimed_year' && p.claimedYear !== null && p.claimedYear !== ctx.rules.reference.paper_year) {
      out.push(makeFinding(rule, { sheet: c.sheet, cell: at('published'), row: p.row, message: `${rule.message} (기재 ${p.claimedYear}년, 기준 ${ctx.rules.reference.paper_year}년)`, detail: { claimed_year: p.claimedYear, paper_year: ctx.rules.reference.paper_year } }));
    }
  }
  return out;
}

/** 이 병원 소속 전문의 이름 명단(A-2-1·A-2-5 등) */
function rosterNames(ctx: Context, a: AuthorsConfig): Set<string> {
  const names = new Set<string>();
  for (const r of a.roster) {
    const sheet = ctx.wb.sheetByName.get(r.sheet);
    if (!sheet) continue;
    const cols = new Set(r.cols.map(colToIndex));
    for (const cell of sheet.cells.values()) {
      if (!cols.has(cell.col) || cell.row < r.first_row) continue;
      for (const n of splitList(asText(cell))) names.add(normName(n));
    }
  }
  names.delete('');
  return names;
}

/**
 * author_role: 해당 병원 저자 수(J·O)가 점수 대상 신분(전문의·전공의, 이비인후과)인 저자 수보다 크면 경고.
 * author_roster: 해당 병원 저자로 센 전문의가 명단(A-2-1·A-2-5)에 없으면 안내. 전공의는 이름 명단이 없어 보지 않는다.
 */
function authorChecks(ctx: Context, rule: Rule, c: PapersConfig, check: string): Finding[] {
  const a = c.authors;
  const sheet = ctx.wb.sheetByName.get(c.sheet);
  if (!a || !sheet) return [];
  const col = c.columns;
  const roster = check === 'author_roster' ? rosterNames(ctx, a) : new Set<string>();
  if (check === 'author_roster' && roster.size === 0) return [];
  const skip = new RegExp(a.roster_skip_role, 'i');
  const left = new RegExp(a.left_note, 'i');
  const out: Finding[] = [];
  for (const p of paperRows(ctx)) {
    const text = (k: string) => (col[k] ? asText(sheet.cells.get(`${col[k]}${p.row}`)).trim() : '');
    for (const g of AUTHOR_GROUPS) {
      const local = toNumber(sheet.cells.get(`${col[g.local]}${p.row}`));
      if (!col[g.name] || local === null || local < 1) continue;
      const names = splitList(text(g.name));
      if (!names.length) continue;
      const authors = eligibleAuthors(names, splitList(text(g.role)), splitList(text(g.affil)), a);
      const ok = authors.filter((x) => x.eligible);
      const cell = `${col[g.local]}${p.row}`;
      if (check === 'author_role') {
        // 이름을 덜 적은 경우(총 2명인데 1명만 기재)는 신분 문제가 아니므로, 대상이 아닌 저자가 적혀 있을 때만 본다
        const not = authors.filter((x) => !x.eligible).map((x) => x.name);
        if (not.length && local > ok.length) {
          out.push(makeFinding(rule, { sheet: c.sheet, cell, row: p.row, message: `${rule.message} (${col[g.name]}${p.row}: ${not.join(', ')})`, detail: { local, eligible: ok.length, authors: not } }));
        }
      } else {
        if (left.test(text('note'))) continue;
        // 공동 저자 칸은 순서·표기가 제각각이라, 이름 하나라도 명단에 있으면 넘어간다
        const targets = ok.filter((x) => !skip.test(x.role));
        if (!targets.length || targets.some((x) => roster.has(normName(x.name)))) continue;
        out.push(makeFinding(rule, { sheet: c.sheet, cell: `${col[g.name]}${p.row}`, row: p.row, message: `${rule.message} (${targets.map((x) => x.name).join(', ')})`, detail: { names: targets.map((x) => x.name) } }));
      }
    }
  }
  return out;
}

export interface PaperStageOptions {
  client: BiblioClient | null;
  journals: JournalLists;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** 이 행만 다시 검사(다시 조회). 시트 전체 안내(조회 끔·SCIE 생략)는 내지 않는다 */
  onlyRows?: number[];
  /** 캐시를 무시하고 다시 조회 */
  bypassCache?: boolean;
}

export interface PaperStageResult {
  findings: Finding[];
  attempted: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  papers: PaperResult[];
  bySource?: BiblioStats['bySource'];
}

const HANGUL = /[가-힣]/;

function hasType(records: BiblioRecord[], words: string[]): string[] {
  const found = new Set<string>();
  for (const r of records) for (const t of r.types) if (words.some((w) => norm(t).includes(norm(w)))) found.add(t);
  return [...found];
}

function summarize(r: BiblioRecord): Record<string, unknown> {
  return {
    source: r.source,
    title: r.title,
    journal: r.journal,
    doi: r.doi,
    pmid: r.pmid,
    volume: r.volume,
    issue: r.issue,
    pages: r.pages || r.articleNumber,
    formal_date: formalDate(r).date,
    online_date: r.onlineDate,
    types: r.types,
  };
}

/** 작업 n개를 동시에 최대 limit개까지 */
async function pool<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

/** 외부 조회·저널 목록 검사. 조회가 꺼져 있어도 저널 목록 검사(이름 기준)는 한다 */
export async function runPaperStage(ctx: Context, opts: PaperStageOptions): Promise<PaperStageResult> {
  const c = cfg(ctx);
  const res: PaperStageResult = { findings: [], attempted: 0, succeeded: 0, failed: 0, cancelled: false, papers: [] };
  if (!c || !ctx.wb.sheetByName.has(c.sheet)) return res;
  const rules = new Map(ctx.rules.rules.filter((r) => r.type === 'paper' && r.enabled).map((r) => [r.target.check as string, r]));
  const emit = (check: string, f: Omit<Finding, 'ruleId' | 'basis' | 'level' | 'message'> & Partial<Pick<Finding, 'level' | 'message' | 'basis'>>) => {
    const rule = rules.get(check);
    if (rule) res.findings.push(makeFinding(rule, f));
  };
  const only = opts.onlyRows ? new Set(opts.onlyRows) : null;
  const papers = paperRows(ctx).filter((p) => !only || only.has(p.row));
  if (!papers.length) return res;
  const at = (p: PaperRow) => `${c.columns['title']}${p.row}`;
  const claims = c.claims;
  const kci = opts.journals.kci ? new JournalIndex(opts.journals.kci) : null;
  const related = opts.journals.related ? new JournalIndex(opts.journals.related) : null;
  const scie = opts.journals.scie ? new JournalIndex(opts.journals.scie) : null;
  const isKciClaim = (p: PaperRow) => (claims['kci'] ?? []).includes(p.claim) || (claims['related'] ?? []).includes(p.claim);
  /** 국내지: KCI 등재(후보)지·유관학회지로 기재했거나 목록에서 저널명이 찾아지는 경우 */
  const isDomestic = (p: PaperRow) => isKciClaim(p) || Boolean(related?.find([], [p.journal]) ?? kci?.find([], [p.journal]));

  if (!only && !opts.client) emit('lookup_off', { sheet: c.sheet });

  // 1단계: 외부 조회(출처별 요청 간격 안에서 여러 논문을 동시에)
  const looks: (LookupResult | null)[] = papers.map(() => null);
  const domesticListed = papers.map((p) => isDomestic(p)); // 저널 목록 대조는 논문마다 한 번만
  const domestic = papers.map((p, i) => domesticListed[i]! || HANGUL.test(p.title + p.journal));
  if (opts.client) {
    let done = 0;
    opts.onProgress?.(0, papers.length);
    await pool(papers, opts.client.settings.paper_concurrency ?? 3, async (p, i) => {
      res.attempted++;
      const look = await opts.client!.lookup(
        { title: p.title, journal: p.journal, doi: p.doi, claimedYear: p.claimedYear, domestic: domestic[i]!, paperYear: ctx.rules.reference.paper_year },
        opts.signal,
        { bypassCache: opts.bypassCache },
      );
      looks[i] = look;
      if (look.status === 'cancelled') res.cancelled = true;
      if (look.status === 'failed' || look.status === 'cancelled') res.failed++;
      else res.succeeded++;
      opts.onProgress?.(++done, papers.length);
    });
    res.bySource = opts.client.snapshot();
    // 항목 수 상한을 넘으면 오래된 것부터 지운다
    await opts.client.cache.prune(opts.client.settings.cache_max_entries ?? 2000);
  }

  // 2단계: 논문별 판단(입력 순서대로)
  for (let i = 0; i < papers.length; i++) {
    const p = papers[i]!;
    const look = looks[i];
    const before = res.findings.length;
    if (p.doiRef && p.doi && !validDoi(p.doi)) emit('doi_format', { sheet: c.sheet, cell: p.doiRef, row: p.row });
    if (look) {
      const failedSources = look.sources.filter((s) => s.status === 'error').map((s) => `${s.source}:${s.error}`);
      if (look.status === 'failed' || look.status === 'cancelled') {
        emit('lookup_failed', { sheet: c.sheet, cell: at(p), row: p.row, detail: { errors: failedSources, cancelled: look.status === 'cancelled' } });
      } else if (look.status === 'uncertain' || look.status === 'not_found') {
        const cand = look.best;
        const rule = rules.get('lookup_uncertain');
        const dom = domesticListed[i]!;
        emit('lookup_uncertain', {
          sheet: c.sheet,
          cell: at(p),
          row: p.row,
          level: dom && rule?.target['domestic_level'] ? rule.target['domestic_level'] : undefined,
          message:
            (rule?.message ?? '') +
            (dom ? ' 국내지는 국문 제목 색인이 약해 찾지 못하는 경우가 많습니다.' : '') +
            (cand
              ? ` (후보: "${cand.record.title}", ${cand.record.journal}, ${cand.record.doi || cand.record.pmid}; 제목 유사도 ${cand.similarity.toFixed(2)}, 연도 ${cand.yearOk ? '일치' : '불일치'}, 저널 ${cand.journalOk ? '일치' : '불일치'})`
              : ' (후보 없음)'),
          detail: { candidate: cand ? summarize(cand.record) : null, similarity: cand?.similarity, partial_errors: failedSources, domestic: dom },
        });
        if (p.doiRef && validDoi(p.doi) && !look.sources.some((s) => s.source === 'crossref' && s.records.some((r) => r.doi === normDoi(p.doi))))
          emit('doi_format', { sheet: c.sheet, cell: p.doiRef, row: p.row });
      }
      if (look.doiTitleMismatch && p.doiRef) emit('doi_title', { sheet: c.sheet, cell: p.doiRef, row: p.row });
    }
    const matched = look?.matched.map((m) => m.record) ?? [];
    if (matched.length) {
      const detail = { records: matched.map(summarize) };
      if (!matched.some(hasFormalEvidence)) emit('epub', { sheet: c.sheet, cell: at(p), row: p.row, detail });
      // 권호(인쇄·권호 발행일)가 확인되면 그 연도로만 판단한다. 온라인 게재일은 권호 날짜가 없을 때만 쓴다
      // (위원 판정: 온라인 2025년·권호 2026년 논문은 2026년 실적으로 보아 0점, 익명화 K·O·U병원 2026-12-04)
      const fds = matched.map(formalDate).filter((f) => f.date);
      const issueLevel = fds.filter((f) => f.kind === '인쇄일' || f.kind === '권호 발행일');
      const formals = (issueLevel.length ? issueLevel : fds).map((f) => f.date);
      const py = ctx.rules.reference.paper_year;
      if (formals.length && !formals.some((d) => Number(d.slice(0, 4)) === py))
        emit('formal_year', { sheet: c.sheet, cell: `${c.columns['published']}${p.row}`, row: p.row, message: `${rules.get('formal_year')?.message ?? ''} (정식 출판일 ${formals.join(', ')}, 기준 ${py}년)`, detail });
      const letters = hasType(matched, c.letter_types ?? []);
      if (letters.length) emit('letter', { sheet: c.sheet, cell: at(p), row: p.row, detail: { types: letters } });
      const nonOrig = hasType(matched, c.non_original_types ?? []);
      if ((claims['original'] ?? []).includes(p.claim) && nonOrig.length)
        emit('claim_original', { sheet: c.sheet, cell: `${c.columns['claim_type']}${p.row}`, row: p.row, detail: { types: nonOrig } });
      const eq = Math.max(...matched.map((r) => r.equalContribCount));
      if (eq >= 2 && p.firstAuthorTotal === 1)
        emit('co_first', { sheet: c.sheet, cell: `${c.columns['first_author_total']}${p.row}`, row: p.row, detail: { equal_contrib_authors: eq } });
    }
    // 부실 의심(서지가 있으면 쪽수까지, 없으면 저널·제목만)
    if (c.predatory) {
      const pj = c.predatory.journals.map(norm);
      const journals = [p.journal, ...matched.flatMap((r) => [r.journal, ...r.journalAliases])].map(norm);
      if (journals.some((j) => pj.includes(j))) {
        const pages = matched.map((r) => pageCount(r.pages)).filter((n): n is number => n !== null);
        const shortPaper = pages.length > 0 && Math.min(...pages) <= c.predatory.max_pages;
        const kw = c.predatory.title_keywords.some((k) => norm(p.title).includes(norm(k)) || matched.some((r) => norm(r.title).includes(norm(k))));
        if (shortPaper || kw) emit('predatory', { sheet: c.sheet, cell: at(p), row: p.row, detail: { pages: pages[0] ?? null } });
      }
    }
    // 저널 등재 목록
    const issns = matched.flatMap((r) => r.issn);
    const names = [p.journal, ...matched.flatMap((r) => [r.journal, ...r.journalAliases])];
    if (isKciClaim(p) && (kci || related)) {
      const hit = related?.find(issns, names) ?? kci?.find(issns, names);
      if (!hit) emit('kci', { sheet: c.sheet, cell: `${c.columns['journal']}${p.row}`, row: p.row, detail: { kci_as_of: opts.journals.kci?.as_of, searched_by: issns.length ? 'issn+name' : 'name' } });
    }
    // 더 발행되지 않는 학술지로 적은 논문(유관학회지 목록의 discontinued, 기재한 학술지명으로 대조)
    const gone = related?.find([], [p.journal])?.entry.discontinued;
    if (gone) {
      const into = gone.merged_into_short || gone.merged_into;
      const lead = `${gone.since.slice(0, 4)}년부터 ${into ? `${into}로 통합되어 ` : ''}`;
      emit('discontinued_journal', {
        sheet: c.sheet,
        cell: `${c.columns['journal']}${p.row}`,
        row: p.row,
        message: lead + (rules.get('discontinued_journal')?.message ?? ''),
        detail: { journal: p.journal, ...gone },
      });
    }
    // SCIE 목록이 없으면(병원 담당자) 판정하지 않고 논문마다 MJL 확인 링크를 준다
    if (!scie && (claims['scie'] ?? []).includes(p.claim)) {
      const issn = issns.map(normIssn).find(Boolean) ?? '';
      const name = matched[0]?.journal || p.journal;
      emit('scie_skip', {
        sheet: c.sheet,
        cell: `${c.columns['journal']}${p.row}`,
        row: p.row,
        message: `${rules.get('scie_skip')?.message ?? ''}${issn ? ` (ISSN ${issn.slice(0, 4)}-${issn.slice(4)})` : ' (ISSN을 찾지 못해 저널명으로 검색합니다)'}`,
        detail: { link: mjlLink(issn, name), issn: issn || null },
      });
    }
    if (scie && (claims['scie'] ?? []).includes(p.claim)) {
      const hit = scie.find(issns, names);
      const st = hit ? scieStatus(hit.entry) : 'not_listed';
      if (st !== 'listed')
        emit('scie', {
          sheet: c.sheet,
          cell: `${c.columns['journal']}${p.row}`,
          row: p.row,
          detail: {
            esci_only: st === 'esci',
            ...(hit ? { list_status: hit.entry.status ?? '' } : {}),
            searched_by: issns.length ? 'issn+name' : 'name',
            list: opts.journals.scie?.source,
          },
        });
    }
    res.papers.push({
      row: p.row,
      journal: p.journal,
      claim: p.claim,
      domestic: domesticListed[i]!,
      status: look ? look.status : 'skipped',
      sources: Object.fromEntries(
        (look?.sources ?? []).map((s) => [s.source, { status: s.status, ...(s.error ? { error: s.error } : {}), cache: s.cache ?? 'fresh', ...(s.fetchedAt ? { fetchedAt: s.fetchedAt } : {}) }]),
      ),
      similarity: look?.best?.similarity,
      ...(matched.length ? { issn: [...new Set(issns.map(normIssn).filter(Boolean))], matched_journal: matched[0]!.journal } : {}),
      rules: [...new Set(res.findings.slice(before).map((f) => f.ruleId))],
    });
  }
  return res;
}
