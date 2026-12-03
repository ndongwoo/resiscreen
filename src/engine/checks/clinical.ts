/** 진료실적(A-6) 검사: 행 수·총 건수, 과락, 같은 환자 중복 가능성, 이름 가림 */
import type { Context, Rule } from '../rules.ts';
import { makeFinding } from '../rules.ts';
import type { Finding } from '../report.ts';
import { asText, dataRows, getQualified, isBlank, splitRef, toNumber } from '../values.ts';
import { colToIndex } from '../xlsx/refs.ts';
import type { Sheet } from '../xlsx/workbook.ts';

export function rowsVsTotal(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const out: Finding[] = [];
  for (const s of ctx.rules.surgery_sheets) {
    const sheet = ctx.wb.sheetByName.get(s.sheet);
    if (!sheet) continue;
    const totalCell = sheet.cells.get(s.total);
    const total = toNumber(totalCell);
    const rows = dataRows(sheet, t.count_col, t.first_row).length;
    if (total === null) {
      if (rows > 0 || !isBlank(totalCell))
        out.push(makeFinding(rule, { sheet: s.sheet, cell: s.total, message: '총 건수 칸이 비었거나 숫자가 아닙니다. 숫자만 입력하세요.', level: 'ERROR', detail: { rows } }));
      continue;
    }
    if (s.side_sum_col) continue; // ESS는 쪽수 기준이라 sideSum 규칙에서 본다
    if (rows !== total) out.push(makeFinding(rule, { sheet: s.sheet, cell: s.total, detail: { rows, total } }));
  }
  return out;
}

/** ESS: 소계(R+L) 열 합 = 총 건수 */
export function sideSum(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const sheet = ctx.wb.sheetByName.get(t.sheet);
  if (!sheet) return [];
  const total = toNumber(sheet.cells.get(t.total));
  if (total === null) return [];
  const ci = colToIndex(t.sum_col);
  let sum = 0;
  for (const c of sheet.cells.values()) {
    if (c.col === ci && c.row >= t.first_row) sum += toNumber(c) ?? 0;
  }
  if (Math.abs(sum - total) > 1e-6) return [makeFinding(rule, { sheet: t.sheet, cell: t.total, detail: { side_sum: sum, total } })];
  return [];
}

export function threshold(ctx: Context, rule: Rule): Finding[] {
  const out: Finding[] = [];
  for (const chk of rule.target.checks as { cell: string; label: string; min: number }[]) {
    const [sheet, ref] = splitRef(chk.cell);
    const n = toNumber(getQualified(ctx.wb, chk.cell));
    if (n === null) continue;
    if (n < chk.min) {
      out.push(makeFinding(rule, { sheet, cell: ref, message: `${chk.label} ${n}건(기준 ${chk.min}건): ${rule.message}`, detail: { value: n, min: chk.min } }));
    }
  }
  return out;
}

/** 이름(가림)·수술 날짜 열쇠. 둘 중 하나라도 비면 null */
function nameDateKey(sheet: Sheet, row: number, nameCol: string, dateCol: string): string | null {
  const name = asText(sheet.cells.get(`${nameCol}${row}`)).replace(/\s/g, '');
  const date = asText(sheet.cells.get(`${dateCol}${row}`)).replace(/\s/g, '');
  return name && date ? `${name}|${date}` : null;
}

/**
 * 같은 환자 중복(두 시트 사이): 환자 식별 열이 있으면 그 값으로, 없으면 가린 이름 + 수술 날짜로 비교한다.
 * 이름은 가려져 있어 다른 환자가 같은 열쇠를 가질 수 있으므로 '확인 권장'으로만 안내한다.
 * 결과에는 이름을 넣지 않는다.
 */
export function samePatientPairs(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const re = new RegExp(t.patient_id_header);
  const out: Finding[] = [];
  for (const [a, b] of t.pairs as [string, string][]) {
    const sa = ctx.wb.sheetByName.get(a);
    const sb = ctx.wb.sheetByName.get(b);
    if (!sa || !sb) continue;
    const idCol = (s: typeof sa) => [...s.cells.values()].find((c) => c.row === t.header_row && re.test(asText(c).replace(/\s/g, '')))?.col;
    const ca = idCol(sa);
    const cb = idCol(sb);
    if (ca === undefined || cb === undefined) {
      if (!t.name_col || !t.date_col) {
        out.push(makeFinding(rule, { sheet: a, message: `${rule.message} ('${a}' ↔ '${b}')` }));
        continue;
      }
      const first = t.header_row + 1;
      const keys = new Map<string, number>();
      for (const row of dataRows(sa, t.name_col, first)) {
        const k = nameDateKey(sa, row, t.name_col, t.date_col);
        if (k && !keys.has(k)) keys.set(k, row);
      }
      for (const row of dataRows(sb, t.name_col, first)) {
        const k = nameDateKey(sb, row, t.name_col, t.date_col);
        const hit = k ? keys.get(k) : undefined;
        if (hit === undefined) continue;
        out.push(
          makeFinding(rule, {
            sheet: b,
            cell: `${t.name_col}${row}`,
            row,
            level: 'WARNING',
            message: `같은 이름(가림)·수술 날짜가 '${a}' ${hit}행에도 있습니다. 같은 날 함께 한 수술은 한쪽 시트에만 넣어야 합니다(중복 산정 불인정). 다른 환자라면 그대로 두세요.`,
            detail: { linked: `${a}!${t.name_col}${hit}`, match: 'name_date' },
          }),
        );
      }
      continue;
    }
    const ids = new Map<string, number>();
    for (const c of sa.cells.values()) if (c.col === ca && c.row > t.header_row && !isBlank(c)) ids.set(asText(c).trim(), c.row);
    for (const c of sb.cells.values()) {
      if (c.col !== cb || c.row <= t.header_row || isBlank(c)) continue;
      const hit = ids.get(asText(c).trim());
      if (hit !== undefined)
        out.push(
          makeFinding(rule, {
            sheet: b,
            cell: c.ref,
            row: c.row,
            level: 'WARNING',
            message: `같은 환자 식별값이 '${a}' ${hit}행에도 있습니다. 한 환자당 한쪽만 인정되니 확인하세요.`,
          }),
        );
    }
  }
  return out;
}

/**
 * 같은 시트 안의 중복 산정: 가린 이름 + 날짜가 같은 두 번째 이후 행.
 * 서식 3행 산정기준(같은 날 한 환자 1건, 양측도 1건 등)이 있는 시트에만 쓴다.
 */
export function sameSheetDuplicates(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const out: Finding[] = [];
  for (const s of t.sheets as { sheet: string; label: string }[]) {
    const sheet = ctx.wb.sheetByName.get(s.sheet);
    if (!sheet) continue;
    const seen = new Map<string, number>();
    for (const row of dataRows(sheet, t.name_col, t.first_row)) {
      const k = nameDateKey(sheet, row, t.name_col, t.date_col);
      if (!k) continue;
      const prev = seen.get(k);
      if (prev === undefined) {
        seen.set(k, row);
        continue;
      }
      out.push(
        makeFinding(rule, {
          sheet: s.sheet,
          cell: `${t.name_col}${row}`,
          row,
          message: `${s.label}: 같은 이름(가림)·날짜가 ${prev}행에도 있습니다. ${rule.message}`,
          detail: { linked: `${s.sheet}!${t.name_col}${prev}` },
        }),
      );
    }
  }
  return out;
}

/**
 * 서식 3행 제외 기준에 해당할 수 있는 행: 진단명·수술명(·병리) 글자에 제외 단어가 있으면 WARNING.
 * unless 단어가 함께 있으면(예: 비용절제술 + 부비동 수술) 경고하지 않는다. 결과에는 걸린 단어만 넣는다.
 * blank 칸이 있으면 그 칸이 모두 비었을 때만 경고한다(예: 병리 결과 칸이 빈 종물 절제).
 * 한 행에 여러 기준이 걸려도 경고는 처음 걸린 기준 하나만 낸다(규칙 파일의 순서).
 */
export function exclusionKeywords(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const out: Finding[] = [];
  const flagged = new Set<string>();
  for (const e of t.sheets as { sheet: string; label: string; cols: string[]; pattern: string; unless?: string; blank?: string[]; reason: string }[]) {
    const sheet = ctx.wb.sheetByName.get(e.sheet);
    if (!sheet) continue;
    const re = new RegExp(e.pattern, 'i');
    const unless = e.unless ? new RegExp(e.unless, 'i') : null;
    for (const row of dataRows(sheet, t.key_col, t.first_row)) {
      const text = e.cols.map((c) => asText(sheet.cells.get(`${c}${row}`))).join(' ');
      const m = re.exec(text);
      if (!m || unless?.test(text) || flagged.has(`${e.sheet}|${row}`)) continue;
      if (e.blank?.some((c) => !isBlank(sheet.cells.get(`${c}${row}`)))) continue;
      flagged.add(`${e.sheet}|${row}`);
      out.push(
        makeFinding(rule, {
          sheet: e.sheet,
          cell: `${e.cols[e.cols.length > 1 ? 1 : 0]}${row}`,
          row,
          message: `${e.label}: '${m[0].trim()}' — ${e.reason} ${rule.message}`,
          detail: { keyword: m[0].trim().toLowerCase() },
        }),
      );
    }
  }
  return out;
}

const MASK = /[*＊○●◯]/;

/** 환자 이름 가림 처리: 가운데가 가려지지 않은 이름이 있는 시트마다 1건(이름 자체는 결과에 넣지 않음) */
export function nameMasked(ctx: Context, rule: Rule): Finding[] {
  const t = rule.target;
  const out: Finding[] = [];
  for (const s of ctx.rules.surgery_sheets) {
    const sheet = ctx.wb.sheetByName.get(s.sheet);
    if (!sheet) continue;
    const rows: number[] = [];
    for (const row of dataRows(sheet, t.name_col, t.first_row)) {
      const v = asText(sheet.cells.get(`${t.name_col}${row}`)).trim();
      if (v.length >= 2 && !MASK.test(v)) rows.push(row);
    }
    if (rows.length > 0) {
      out.push(
        makeFinding(rule, {
          sheet: s.sheet,
          cell: `${t.name_col}${rows[0]}`,
          row: rows[0],
          message: `${rule.message} (${rows.length}행)`,
          detail: { rows: rows.slice(0, 50), count: rows.length },
        }),
      );
    }
  }
  return out;
}
