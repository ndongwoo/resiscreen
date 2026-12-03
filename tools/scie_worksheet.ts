/**
 * SCIE 직접 확인용 엑셀 만들기.
 *   npm run scie:worksheet -- [파일·폴더...] --out <확인목록.xlsx> [--cache <서지 캐시, 기본 ~/.cache/resiscreen/biblio.json>] [--no-biblio] [--previous <이전 확인목록.xlsx>]
 *
 * 실태조사서에서 저널 종류가 SCI/SCIE인 논문의 저널만 모아(서지 조회로 ISSN을 받아 같은 저널을 합침)
 * MJL 검색 링크와 '구분' 선택 칸이 있는 엑셀을 만든다. 확인한 사람이 구분을 채우면
 * 그 파일을 그대로 SCIE 목록으로 불러온다(CLI --scie, 웹 'SCIE 목록 불러오기').
 * 만든 파일과 확인 결과는 저장소에 넣지 않는다(docs/private 등).
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import ExcelJS from 'exceljs';
import { checkWorkbook } from '../src/engine/index.ts';
import { resolveReference, type FormFormulas, type RuleSet } from '../src/engine/rules.ts';
import { BiblioClient } from '../src/engine/biblio/client.ts';
import { BiblioCache } from '../src/engine/biblio/cache.ts';
import type { BiblioSettings } from '../src/engine/biblio/types.ts';
import type { FetchLike } from '../src/engine/biblio/throttle.ts';
import { applyAliases, parseJournalListFile, type JournalLists } from '../src/engine/journals.ts';
import { groupJournals, mjlLink, STATUS_OPTIONS, type JournalMention } from '../src/engine/scie_worksheet.ts';
import { FileCache } from '../src/cli/filecache.ts';

const root = process.cwd();
const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const out = opt('--out');
if (!out) {
  console.error('사용법: npm run scie:worksheet -- [파일·폴더...] --out <확인목록.xlsx> [--cache <서지 캐시>] [--no-biblio] [--previous <이전 확인목록.xlsx>]');
  process.exit(2);
}
const valued = new Set(['--out', '--cache', '--previous']);
const inputs = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1] ?? ''));
const files = (inputs.length ? inputs : [join(root, 'tests/fixtures/private')]).flatMap((p) =>
  statSync(p).isDirectory()
    ? readdirSync(p)
        .filter((f) => f.endsWith('.xlsx') && !f.includes('평가전') && !f.startsWith('~$'))
        .sort()
        .map((f) => join(p, f))
    : [p],
);

const rules = JSON.parse(readFileSync(join(root, 'rules/2026.json'), 'utf8')) as RuleSet;
const formulas = JSON.parse(readFileSync(join(root, 'data/forms/2026_formulas.json'), 'utf8')) as FormFormulas;
const settings = rules.biblio as unknown as BiblioSettings;
const cachePath = opt('--cache') ?? join(homedir(), '.cache/resiscreen/biblio.json');
const useBiblio = !argv.includes('--no-biblio');
const fileCache = useBiblio ? new FileCache(cachePath) : null;
const biblio = fileCache ? new BiblioClient(fetch as unknown as FetchLike, settings, new BiblioCache(fileCache, settings.cache_ttl_days), resolveReference(rules).paper_year) : null;
const journals: JournalLists = {
  kci: applyAliases(JSON.parse(readFileSync(join(root, 'data/journals/kci.json'), 'utf8')), JSON.parse(readFileSync(join(root, 'data/journals/kci_aliases.json'), 'utf8')).aliases),
  related: JSON.parse(readFileSync(join(root, 'data/journals/kci_related.json'), 'utf8')),
};
const prevPath = opt('--previous');
const previous = prevPath ? await parseJournalListFile(new Uint8Array(readFileSync(prevPath)), prevPath) : undefined;

const scieClaims = new Set((rules.papers as { claims: Record<string, string[]> } | undefined)?.claims['scie'] ?? []);
const mentions: JournalMention[] = [];
let papers = 0;
for (const f of files) {
  const report = await checkWorkbook({ bytes: new Uint8Array(readFileSync(f)), fileName: 'input.xlsx', rules, formulas, biblio, journals });
  fileCache?.flush();
  const ps = (report.papers ?? []).filter((p) => scieClaims.has(p.claim));
  papers += ps.length;
  for (const p of ps) mentions.push({ journal: p.journal, issn: p.issn ?? [], matched_journal: p.matched_journal });
  process.stderr.write(`${f.split('/').pop()}: SCI/SCIE 논문 ${ps.length}편\n`);
}
const { rows, skipped } = groupJournals(mentions, previous);

const wb = new ExcelJS.Workbook();
wb.creator = 'resiscreen';
wb.created = new Date(0);
wb.modified = new Date(0);
const ws = wb.addWorksheet('확인 목록', { views: [{ state: 'frozen', ySplit: 1 }] });
ws.columns = [
  { header: '번호', width: 6 },
  { header: '저널명', width: 44 },
  { header: '조사서 표기', width: 40 },
  { header: 'ISSN', width: 11 },
  { header: 'eISSN', width: 11 },
  { header: '논문 수', width: 8 },
  { header: 'MJL 검색', width: 12 },
  { header: '구분', width: 10 },
  { header: '확인일', width: 12 },
  { header: '확인자', width: 10 },
  { header: '비고', width: 30 },
];
ws.getRow(1).font = { bold: true };
const fmt = (i: string) => (i ? `${i.slice(0, 4)}-${i.slice(4)}` : '');
rows.forEach((r, k) => {
  const row = ws.addRow([k + 1, r.name, r.variants.join(' / '), fmt(r.issn), fmt(r.eissn), r.papers, { text: 'MJL 열기', hyperlink: mjlLink(r) }, r.previous_status ?? '', '', '', r.issn || r.eissn ? '' : 'ISSN 모름: 저널명으로 검색'] );
  row.getCell(7).font = { color: { argb: 'FF0563C1' }, underline: true };
  row.getCell(8).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${STATUS_OPTIONS.join(',')}"`], showErrorMessage: true, errorTitle: '구분', error: `${STATUS_OPTIONS.join(', ')} 중에서 고르세요.` };
  row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
});
const guide = wb.addWorksheet('안내');
guide.columns = [{ width: 110 }];
for (const line of [
  'SCIE 등재 확인 방법',
  '1. 각 행의 "MJL 열기"를 눌러 Clarivate Master Journal List(mjl.clarivate.com)에서 저널을 엽니다. 안 열리면 ISSN을 MJL 검색창에 붙여 넣습니다.',
  '2. 저널 화면의 Web of Science Core Collection 항목을 봅니다.',
  '   - Science Citation Index Expanded → SCIE',
  '   - Emerging Sources Citation Index만 있음 → ESCI만 (SCIE로 인정하지 않음)',
  '   - 저널은 나오지만 위 두 가지가 없음(SSCI·AHCI만 등) → 미등재',
  '   - 검색해도 저널이 없음 → 못 찾음',
  '   저널명은 서지 조회 결과입니다. 조사서 표기와 전혀 다른 저널이면 조사서 표기로 다시 찾고 비고에 적습니다.',
  '3. 구분 칸은 목록에서 고르고, 확인일·확인자를 적습니다. 판단이 어려우면 비고에 적고 구분은 비워 둡니다(빈칸은 미확인으로 처리됩니다).',
  '4. ISSN이 ISSN과 eISSN 중 어느 것인지는 구분하지 않았습니다. 둘 중 하나로 찾으면 됩니다.',
  '',
  `만든 날: ${new Date().toISOString().slice(0, 10)} · 대상: 저널 종류가 SCI/SCIE인 논문 ${papers}편 · 저널 ${rows.length}종${skipped ? ` (이전 확인 목록에 있어 뺀 저널 ${skipped}종)` : ''}`,
  'MJL은 확인한 날 기준의 등재 상태를 보여 줍니다. 판정 기준일은 확인일입니다.',
  '이 파일에는 저널 정보만 있습니다. 확인을 마친 파일은 ResiScreen에서 SCIE 목록으로 불러옵니다(첫 시트를 읽음). 저장소에는 올리지 않습니다.',
])
  guide.addRow([line]);
guide.getRow(1).font = { bold: true };
writeFileSync(out, new Uint8Array(await wb.xlsx.writeBuffer()));
console.log(`SCI/SCIE 논문 ${papers}편 → 저널 ${rows.length}종${skipped ? `, 이전 확인으로 뺀 저널 ${skipped}종` : ''} (ISSN 있음 ${rows.filter((r) => r.issn).length}종). 저장: ${out}`);
