// A small Excel (.xlsx) writer for our exports: text cells, column widths, a few styles (title, grey subtitle, white-on-
// blue header, bold, wrapped text), frozen rows and a filter on the header. An .xlsx file is a zip of XML files; fflate
// does the zipping. Written here instead of a big spreadsheet library, which carried server-side code with known
// security problems we never used.
import { strToU8, zipSync } from "fflate";

/** How a cell looks: plain, the sheet title, the grey line under it, the blue header, bold, or wrapped at the top. */
export type CellStyle = "plain" | "title" | "subtitle" | "header" | "bold" | "wrap";
export interface Cell {
  value: string | number | null | undefined;
  style?: CellStyle;
}
export interface Sheet {
  name: string;
  rows: (Cell | string | number | null | undefined)[][];
  /** Column widths in characters. */
  widths?: number[];
  /** Rows kept in view when scrolling (e.g. 3 = title, subtitle and header). */
  frozenRows?: number;
  /** 1-based row of a header that gets Excel's filter buttons. */
  filterRow?: number;
}

const STYLE_INDEX: Record<CellStyle, number> = { plain: 0, header: 1, title: 2, subtitle: 3, wrap: 4, bold: 5 };

// Fonts: 0 normal, 1 bold, 2 bold white, 3 bold 14, 4 grey. Fills: 0 none, 1 grey125 (Excel requires it), 2 blue.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="5"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font><font><sz val="11"/><color rgb="FF6A6A6A"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F5FD6"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="6">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

/** Characters XML can't hold (control characters) are dropped; the rest is escaped. */
const xml = (s: string) =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);

/** Column letters: 1 → A, 27 → AA. */
function col(n: number): string {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** Excel limits: sheet names up to 31 characters, without : \ / ? * [ ]. */
const sheetName = (s: string, i: number) => s.replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31) || `Sheet${i + 1}`;

function sheetXml(sh: Sheet): string {
  const width = Math.max(1, ...sh.rows.map((r) => r.length));
  const rows = sh.rows
    .map((r, ri) => {
      const cells = r
        .map((raw, ci) => {
          const c: Cell = raw !== null && typeof raw === "object" ? raw : { value: raw };
          const ref = `${col(ci + 1)}${ri + 1}`;
          const s = STYLE_INDEX[c.style ?? "plain"];
          const st = s ? ` s="${s}"` : "";
          if (c.value === null || c.value === undefined || c.value === "") return s ? `<c r="${ref}"${st}/>` : "";
          if (typeof c.value === "number" && Number.isFinite(c.value)) return `<c r="${ref}"${st}><v>${c.value}</v></c>`;
          // Text is written as text, never as a formula, so nothing a user typed can run in Excel.
          return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${xml(String(c.value).slice(0, 32_767))}</t></is></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  const frozen = sh.frozenRows
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${sh.frozenRows}" topLeftCell="A${sh.frozenRows + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
  const cols = sh.widths?.length
    ? `<cols>${sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(1, Math.min(255, w))}" customWidth="1"/>`).join("")}</cols>`
    : "";
  const filter = sh.filterRow ? `<autoFilter ref="A${sh.filterRow}:${col(width)}${sh.filterRow}"/>` : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${frozen}${cols}<sheetData>${rows}</sheetData>${filter}</worksheet>`;
}

/** The workbook as .xlsx bytes. */
export function writeXlsx(sheets: Sheet[]): Uint8Array {
  const names = sheets.map((s, i) => sheetName(s.name, i));
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets
        .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
        .join("")}</Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names
        .map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join("")}</sheets>${sheets
        .map((s, i) => (s.filterRow ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(names[i]).replace(/'/g, "''")}'!$A$${s.filterRow}:$${col(Math.max(1, ...s.rows.map((r) => r.length)))}$${s.filterRow}</definedName></definedNames>` : ""))
        .join("")
        .replace(/<\/definedNames><definedNames>/g, "")}</workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
        .join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ),
    "xl/styles.xml": strToU8(STYLES),
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s))));
  return zipSync(files, { level: 6 });
}
