const zlib = require('zlib');
let cron = null;
try {
  cron = require('node-cron');
} catch (_) {
  cron = null;
}

const { pool } = require('../config/db');
const { getTransporter } = require('./email.service');

const DEFAULT_RECIPIENTS = [
  'lenacommunications@gmail.com',
  'lenapromotersit@gmail.com',
];

const FIXED_TEAM_HEADS = [
  { key: 'vijaya', first: 'vijaya', label: "Mrs. Vijaya's team" },
  { key: 'saravanan', first: 'saravanan', label: "Mr. Saravanan's team" },
];

function todayIstYmd() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function toMySqlDateTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

function istDayStartUtcSql(ymd, addDays = 0) {
  const baseMs = Date.parse(`${String(ymd).trim()}T00:00:00+05:30`);
  if (Number.isNaN(baseMs)) return null;
  return toMySqlDateTime(baseMs + addDays * 86400000);
}

function normalizePhone10(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

function formatHms(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
}

function formatIstStamp(date = new Date()) {
  return date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function shortDesignation(d, role) {
  const ROLE_TITLE = {
    md: 'Managing Director',
    sales_head: 'Sales Head',
    hr: 'HR Manager',
    lead: 'Team Lead',
    emp: 'Sales Executive',
    general_manager: 'General Manager',
    coupon_head: 'Coupon Head',
    doc_head: 'Documentation Head',
    non_sales: 'Staff',
  };
  const raw = String(d || '').trim() || ROLE_TITLE[String(role || '').toLowerCase()] || '';
  if (!raw) return '';
  const br = raw.match(/\(([A-Za-z]{2,6})\)/);
  if (br) return br[1].toUpperCase();
  if (/managing director|^md\b/i.test(raw)) return 'MD';
  return raw
    .replace(/\bExecutive\b/gi, 'Exec')
    .replace(/\bManager\b/gi, 'Mgr')
    .replace(/\bDocumentation\b/gi, 'Docs')
    .replace(/\bCoordinator\b/gi, 'Coord.')
    .replace(/\bAssistant\b/gi, 'Asst.');
}

function rankOfEmployee(e) {
  const r = String(e.role || '').toLowerCase();
  const d = String(e.designation || '').toLowerCase();
  if (r === 'sales_head' || /sales head|sales manager|business development manager|\bbdm\b/.test(d)) return 1;
  if (r === 'lead' || /team lead/.test(d)) return 2;
  if (r === 'emp' || /sales|telecaller|business development|\bbde\b|relationship officer/.test(d)) return 3;
  if (r === 'md' || /managing director|\bmd\b/.test(d)) return 10;
  if (/manager/.test(d)) return 11;
  if (r === 'hr' || /\bhr\b|human resource/.test(d)) return 12;
  return 20;
}

function parseJsonArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function escapeHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getRecipients() {
  const raw = process.env.DAILY_REPORT_EMAILS || '';
  const list = raw
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter((x) => x && x.includes('@'));
  return list.length > 0 ? list : DEFAULT_RECIPIENTS;
}

/**
 * Fetches all data needed for the daily MD report for a given IST date (YYYY-MM-DD).
 */
async function collectDailyReportData(dateYmd = todayIstYmd()) {
  const fromTs = istDayStartUtcSql(dateYmd, 0);
  const toTsExclusive = istDayStartUtcSql(dateYmd, 1);

  const [staffRows] = await pool.query(`
    SELECT s.id, s.employee_id AS employeeId, s.full_name AS name,
           COALESCE(s.designation, '') AS designation,
           COALESCE(s.role, '') AS role,
           COALESCE(s.phone_number, '') AS phone,
           s.team_id AS teamId,
           s.managed_teams AS managedTeams,
           COALESCE(t.name, '') AS teamName
    FROM staff_users s
    LEFT JOIN teams t ON s.team_id = t.id
    WHERE s.is_active = 1
    ORDER BY s.full_name ASC
  `);

  const [teamRows] = await pool.query('SELECT id, name, lead_id AS leadId FROM teams');
  const teamById = new Map(teamRows.map((t) => [String(t.id), t]));
  const staffById = new Map(staffRows.map((s) => [String(s.id), s]));

  // Build office phone set (10 digits)
  const officePhoneSet = new Set();
  for (const s of staffRows) {
    const p10 = normalizePhone10(s.phone);
    if (p10.length >= 10) officePhoneSet.add(p10);
  }

  // Resolve fixed team heads (Mrs. Vijaya's team, Mr. Saravanan's team)
  const tokensOf = (name) => String(name || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const heads = FIXED_TEAM_HEADS.map((h) => {
    const match =
      staffRows.find((s) => tokensOf(s.name).includes(h.first)) ||
      staffRows.find((s) => tokensOf(s.name).some((t) => t.startsWith(h.first)));
    if (!match) return { ...h, id: null, managed: new Set(), found: false };
    const managed = new Set(parseJsonArray(match.managedTeams).map((x) => String(x)));
    for (const t of teamRows) {
      if (String(t.leadId) === String(match.id)) managed.add(String(t.id));
    }
    if (match.teamId) managed.add(String(match.teamId));
    return { ...h, id: String(match.id), managed, found: true };
  }).filter((h) => h.found);

  function resolveTeamKey(staff) {
    if (!staff) return 'OTHER';
    let cur = staff;
    for (let hop = 0; cur && hop < 6; hop++) {
      const hit = heads.find(
        (h) => h.id === String(cur.id) || (cur.teamId && h.managed.has(String(cur.teamId)))
      );
      if (hit) return hit.key;
      const team = cur.teamId ? teamById.get(String(cur.teamId)) : null;
      const nextId = team && team.leadId ? String(team.leadId) : '';
      if (!nextId || nextId === String(cur.id)) break;
      cur = staffById.get(nextId) || null;
    }
    return 'OTHER';
  }

  // Fetch today's call logs
  const [callRows] = await pool.query(
    `SELECT cl.id, cl.staff_id AS staffId, cl.phone_number AS phoneNumber,
            cl.call_type AS callType, cl.duration_seconds AS durationSeconds,
            cl.is_added_to_entry AS isAddedToEntry
     FROM staff_call_logs cl
     WHERE cl.call_timestamp >= ? AND cl.call_timestamp < ?`,
    [fromTs, toTsExclusive]
  );

  // Fetch reconnect cycles for today
  const [cycleRows] = await pool.query(
    `SELECT rc.staff_id AS staffId,
            SUM(CASE WHEN rc.status = 'OPEN' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN rc.status = 'CLOSED' AND rc.closed_at >= ? AND rc.closed_at < ? THEN 1 ELSE 0 END) AS successful
     FROM reconnect_cycles rc
     WHERE rc.status = 'OPEN' OR (rc.status = 'CLOSED' AND rc.closed_at >= ? AND rc.closed_at < ?)
     GROUP BY rc.staff_id`,
    [fromTs, toTsExclusive, fromTs, toTsExclusive]
  );
  const rcByStaff = new Map(
    cycleRows.map((r) => [
      String(r.staffId),
      { successful: Number(r.successful || 0), pending: Number(r.pending || 0) },
    ])
  );

  // Aggregate call logs per staff (matching CallLogs.jsx rules: Total = Office + Client; other metrics = Client calls only)
  const callAggByStaff = new Map();
  const ensureAgg = (sid) => {
    if (!callAggByStaff.has(sid)) {
      callAggByStaff.set(sid, {
        total: 0,
        officeCalls: 0,
        clientCalls: 0,
        incoming: 0,
        outgoing: 0,
        missed: 0,
        rejected: 0,
        over30: 0,
        over30NoEntry: 0,
        zero: 0,
        talkSec: 0,
      });
    }
    return callAggByStaff.get(sid);
  };

  for (const c of callRows) {
    const sid = String(c.staffId);
    const agg = ensureAgg(sid);
    agg.total += 1;
    const p10 = normalizePhone10(c.phoneNumber);
    const isOffice = p10.length >= 10 && officePhoneSet.has(p10);
    if (isOffice) {
      agg.officeCalls += 1;
      continue;
    }
    agg.clientCalls += 1;
    const type = String(c.callType || '').toUpperCase();
    const dur = Number(c.durationSeconds || 0);
    const logged = Number(c.isAddedToEntry || 0) === 1;

    if (type === 'INCOMING') agg.incoming += 1;
    else if (type === 'OUTGOING') agg.outgoing += 1;
    else if (type === 'MISSED') agg.missed += 1;
    else if (type === 'REJECTED') agg.rejected += 1;

    if (dur > 30) {
      agg.over30 += 1;
      if (!logged) agg.over30NoEntry += 1;
    }
    if ((type === 'INCOMING' || type === 'OUTGOING') && dur === 0) {
      agg.zero += 1;
    }
    if (type !== 'MISSED' && type !== 'REJECTED') {
      agg.talkSec += dur;
    }
  }

  // Build employee summary rows
  const employeeRows = staffRows
    .map((s) => {
      const sid = String(s.id);
      const agg = ensureAgg(sid);
      const rc = rcByStaff.get(sid) || { successful: 0, pending: 0 };
      const teamKey = resolveTeamKey(s);
      const desig = shortDesignation(s.designation, s.role);
      return {
        id: sid,
        employeeId: s.employeeId || '',
        name: s.name || 'Staff',
        designation: desig,
        role: s.role || '',
        teamName: s.teamName || '',
        teamKey,
        rank: rankOfEmployee(s),
        total: agg.total,
        officeCalls: agg.officeCalls,
        clientCalls: agg.clientCalls,
        incoming: agg.incoming,
        outgoing: agg.outgoing,
        missed: agg.missed,
        successful: rc.successful,
        pending: rc.pending,
        rejected: agg.rejected,
        over30: agg.over30,
        over30NoEntry: agg.over30NoEntry,
        zero: agg.zero,
        talkSec: agg.talkSec,
      };
    })
    .sort((a, b) => a.rank - b.rank || b.total - a.total || a.name.localeCompare(b.name));

  const sumRows = (rows, label, strong = false) => {
    const numKeys = [
      'total', 'officeCalls', 'clientCalls', 'incoming', 'outgoing', 'missed',
      'successful', 'pending', 'rejected', 'over30', 'over30NoEntry', 'zero', 'talkSec',
    ];
    const acc = { label, strong };
    for (const k of numKeys) {
      acc[k] = rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    }
    return acc;
  };

  const teamRowsSummary = [
    ...heads.map((h) => sumRows(employeeRows.filter((r) => r.teamKey === h.key), h.label, false)),
    ...(heads.length > 0
      ? [sumRows(employeeRows.filter((r) => r.teamKey !== 'OTHER'), 'Both Teams – Total', true)]
      : []),
    sumRows(employeeRows.filter((r) => r.teamKey === 'OTHER'), 'Other staff (MD, HR, others)', false),
    sumRows(employeeRows, 'Overall Total (All Staff)', true),
  ];

  // Fetch today's work_reports for Call History Overview Report
  const [workReportRows] = await pool.query(
    `SELECT wr.id, wr.employee_id AS employeeId, wr.customer_name AS customerName,
            wr.contact_phone AS contactPhone, wr.call_type AS callType,
            wr.call_status AS callStatus, wr.project, wr.budget,
            wr.site_visit AS siteVisit, wr.work_status AS workStatus,
            wr.follow_up_date AS followUpDate, wr.calls, wr.call_time AS callTime,
            wr.remarks,
            COALESCE(s.full_name, 'Staff') AS staffName,
            COALESCE(t.name, 'Unassigned') AS teamName
     FROM work_reports wr
     LEFT JOIN staff_users s ON wr.employee_id = s.id
     LEFT JOIN teams t ON s.team_id = t.id
     WHERE wr.report_date = ?
     ORDER BY s.full_name ASC, wr.id DESC`,
    [dateYmd]
  );

  const noAnswerStatuses = new Set([
    'Switched Off', 'Not Answering', 'Busy', 'Out of Service', 'Wrong Number',
  ]);
  const followUpStatuses = new Set([
    'Follow Up Calls', 'WhatsApp Follow-up', 'Call Back Requested',
  ]);

  const historyOverview = {
    totalEntries: workReportRows.length,
    totalCallsLogged: 0,
    willing: 0,
    notWilling: 0,
    followUps: 0,
    noAnswer: 0,
    siteVisitsPlanned: 0,
    pipelineValue: 0,
  };

  const historyByEmpMap = new Map();
  for (const wr of workReportRows) {
    const eid = String(wr.employeeId || wr.staffName);
    if (!historyByEmpMap.has(eid)) {
      historyByEmpMap.set(eid, {
        staffName: wr.staffName || 'Staff',
        teamName: wr.teamName || 'Unassigned',
        entries: 0,
        callsLogged: 0,
        willing: 0,
        notWilling: 0,
        followUps: 0,
        noAnswer: 0,
        siteVisitsPlanned: 0,
      });
    }
    const emp = historyByEmpMap.get(eid);
    const cCount = Number(wr.calls) || 1;
    const status = String(wr.callStatus || '').trim();
    const sv = String(wr.siteVisit || '').trim();

    historyOverview.totalCallsLogged += cCount;
    emp.entries += 1;
    emp.callsLogged += cCount;

    if (status === 'Connected - Willing') {
      historyOverview.willing += 1;
      emp.willing += 1;
      if (wr.budget) {
        const b = parseFloat(String(wr.budget).replace(/[^0-9.]/g, ''));
        if (!Number.isNaN(b) && b > 0) historyOverview.pipelineValue += b;
      }
    } else if (status === 'Connected - Not Willing') {
      historyOverview.notWilling += 1;
      emp.notWilling += 1;
    } else if (followUpStatuses.has(status) || wr.followUpDate) {
      historyOverview.followUps += 1;
      emp.followUps += 1;
    }
    if (noAnswerStatuses.has(status)) {
      historyOverview.noAnswer += 1;
      emp.noAnswer += 1;
    }
    if (sv && sv !== 'Not Planned') {
      historyOverview.siteVisitsPlanned += 1;
      emp.siteVisitsPlanned += 1;
    }
  }

  const historyByEmployee = Array.from(historyByEmpMap.values()).sort(
    (a, b) => b.entries - a.entries || a.staffName.localeCompare(b.staffName)
  );

  return {
    dateYmd,
    generatedAt: formatIstStamp(),
    teamRowsSummary,
    employeeRows,
    overallTotal: teamRowsSummary[teamRowsSummary.length - 1],
    historyOverview,
    historyByEmployee,
    workReportRows,
  };
}

/* ---------- Minimal Zero-Dependency XLSX Generator ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const files = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    files.push({ lh, nameBuf, comp, crc, rawLen: raw.length, offset });
    offset += lh.length + nameBuf.length + comp.length;
  }

  const parts = [];
  const cds = [];
  let cdSize = 0;
  for (const f of files) {
    parts.push(f.lh, f.nameBuf, f.comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(f.crc, 16);
    cd.writeUInt32LE(f.comp.length, 20);
    cd.writeUInt32LE(f.rawLen, 24);
    cd.writeUInt16LE(f.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(f.offset, 42);
    cds.push(cd, f.nameBuf);
    cdSize += cd.length + f.nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, ...cds, eocd]);
}

function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colRef(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * Builds a worksheet XML from rows: [{ cells: [{ v, s }], height }]
 * Styles:
 *   0 = default
 *   1 = title (bold 14pt #0A4871)
 *   2 = header (bold white on #0A4871, centered)
 *   3 = text cell (bordered)
 *   4 = number cell (bordered, centered)
 *   5 = bold total text (bordered, #E2E8F0)
 *   6 = bold total number (bordered, #E2E8F0, centered)
 */
function buildWorksheetXml(rows, colWidths) {
  const colsXml = colWidths
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const rowsXml = rows
    .map((row, rIdx) => {
      const rNum = rIdx + 1;
      const cellsXml = (row.cells || [])
        .map((c, cIdx) => {
          const ref = `${colRef(cIdx + 1)}${rNum}`;
          const style = c.s || 0;
          if (typeof c.v === 'number' && Number.isFinite(c.v)) {
            return `<c r="${ref}" s="${style}"><v>${c.v}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr" s="${style}"><is><t>${xmlEsc(c.v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rNum}"${row.height ? ` ht="${row.height}" customHeight="1"` : ''}>${cellsXml}</row>`;
    })
    .join('');

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml}</sheetData>` +
    '</worksheet>'
  );
}

function buildDailyReportXlsxBuffer(report) {
  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="4">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="14"/><color rgb="FF0A4871"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="4">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF0A4871"/></patternFill></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="7">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
    '</cellXfs>' +
    '</styleSheet>';

  const metricHeads = [
    'Total Calls', 'Office Calls', 'Client Calls', 'Incoming Calls', 'Outgoing Calls',
    'Total Missed Calls', 'Successful Missed Call Reconnects', 'Pending Missed Call Reconnects',
    'Rejected Calls', 'Calls Above 30 Seconds', 'More Than 30 Sec - Call Entry Pending',
    'Zero-Second Calls', 'Total Talk Time (h:m:s)',
  ];
  const metricValues = (r) => [
    r.total, r.officeCalls, r.clientCalls, r.incoming, r.outgoing,
    r.missed, r.successful, r.pending, r.rejected, r.over30,
    r.over30NoEntry, r.zero, formatHms(r.talkSec),
  ];

  // Sheet 1: Team & Employee Summary
  const s1Rows = [
    { cells: [{ v: "SUMMARY OF LENA'S DAILY CALL LOGS REPORT", s: 1 }], height: 24 },
    { cells: [{ v: `Date: ${report.dateYmd}   |   Generated: ${report.generatedAt} IST   |   Source: Lena's CRM Application`, s: 0 }] },
    { cells: [] },
    { cells: [{ v: 'Team Total Summary', s: 1 }] },
    {
      height: 30,
      cells: ['Team', ...metricHeads].map((h) => ({ v: h, s: 2 })),
    },
    ...report.teamRowsSummary.map((t) => ({
      cells: [
        { v: t.label, s: t.strong ? 5 : 3 },
        ...metricValues(t).map((v) => ({ v, s: t.strong ? 6 : 4 })),
      ],
    })),
    { cells: [] },
    { cells: [{ v: 'Employee Details', s: 1 }] },
    {
      height: 30,
      cells: ['#', 'Employee Name', 'Designation', ...metricHeads].map((h) => ({ v: h, s: 2 })),
    },
    ...report.employeeRows.map((r, i) => ({
      cells: [
        { v: i + 1, s: 4 },
        { v: r.name, s: 3 },
        { v: r.designation, s: 3 },
        ...metricValues(r).map((v) => ({ v, s: 4 })),
      ],
    })),
    {
      cells: [
        { v: '', s: 6 },
        { v: 'Total', s: 5 },
        { v: '', s: 5 },
        ...metricValues(report.overallTotal).map((v) => ({ v, s: 6 })),
      ],
    },
  ];
  const sheet1Xml = buildWorksheetXml(
    s1Rows,
    [24, 24, 18, 12, 12, 12, 13, 13, 14, 18, 18, 13, 15, 20, 14, 18]
  );

  // Sheet 2: Call History Overview
  const ho = report.historyOverview;
  const s2Rows = [
    { cells: [{ v: "LENA'S CALL HISTORY OVERVIEW REPORT", s: 1 }], height: 24 },
    { cells: [{ v: `Date: ${report.dateYmd}   |   Generated: ${report.generatedAt} IST`, s: 0 }] },
    { cells: [] },
    {
      height: 26,
      cells: [
        'Total Entries', 'Total Calls Logged', 'Connected - Willing',
        'Connected - Not Willing', 'Follow-ups', 'No Answer', 'Site Visits Planned',
      ].map((h) => ({ v: h, s: 2 })),
    },
    {
      cells: [
        ho.totalEntries, ho.totalCallsLogged, ho.willing, ho.notWilling,
        ho.followUps, ho.noAnswer, ho.siteVisitsPlanned,
      ].map((v) => ({ v, s: 6 })),
    },
    { cells: [] },
    { cells: [{ v: 'Employee-wise Call History Overview', s: 1 }] },
    {
      height: 26,
      cells: [
        '#', 'Employee Name', 'Team', 'Entries', 'Calls Logged',
        'Willing', 'Not Willing', 'Follow-ups', 'No Answer', 'Site Visits',
      ].map((h) => ({ v: h, s: 2 })),
    },
    ...report.historyByEmployee.map((e, i) => ({
      cells: [
        { v: i + 1, s: 4 },
        { v: e.staffName, s: 3 },
        { v: e.teamName, s: 3 },
        { v: e.entries, s: 4 },
        { v: e.callsLogged, s: 4 },
        { v: e.willing, s: 4 },
        { v: e.notWilling, s: 4 },
        { v: e.followUps, s: 4 },
        { v: e.noAnswer, s: 4 },
        { v: e.siteVisitsPlanned, s: 4 },
      ],
    })),
    { cells: [] },
    { cells: [{ v: 'Detailed Call History Entries', s: 1 }] },
    {
      height: 26,
      cells: [
        '#', 'Employee', 'Team', 'Customer', 'Phone',
        'Call Type', 'Call Status', 'Project', 'Budget', 'Site Visit', 'Remarks',
      ].map((h) => ({ v: h, s: 2 })),
    },
    ...report.workReportRows.map((w, i) => ({
      cells: [
        { v: i + 1, s: 4 },
        { v: w.staffName || '', s: 3 },
        { v: w.teamName || '', s: 3 },
        { v: w.customerName || '', s: 3 },
        { v: w.contactPhone || '', s: 3 },
        { v: w.callType || '', s: 4 },
        { v: w.callStatus || '', s: 3 },
        { v: w.project || '', s: 3 },
        { v: w.budget || '', s: 3 },
        { v: w.siteVisit || '', s: 3 },
        { v: w.remarks || '', s: 3 },
      ],
    })),
  ];
  const sheet2Xml = buildWorksheetXml(
    s2Rows,
    [8, 22, 18, 20, 16, 14, 22, 18, 14, 16, 30]
  );

  return buildZip([
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets>' +
        '<sheet name="Team &amp; Employee Summary" sheetId="1" r:id="rId1"/>' +
        '<sheet name="Call History Overview" sheetId="2" r:id="rId2"/>' +
        '</sheets>' +
        '</workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
    },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2Xml },
  ]);
}

function buildDailyReportHtml(report) {
  const ot = report.overallTotal;
  const ho = report.historyOverview;

  const teamTableRows = report.teamRowsSummary
    .map(
      (t) => `
      <tr style="${t.strong ? 'background:#e2e8f0;font-weight:700;' : ''}">
        <td style="padding:7px 10px;border:1px solid #cbd5e1;text-align:left;">${escapeHtml(t.label)}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.total}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.officeCalls}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.clientCalls}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.incoming}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.outgoing}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.missed}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.successful}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.pending}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.rejected}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.over30}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.over30NoEntry}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${t.zero}</td>
        <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${formatHms(t.talkSec)}</td>
      </tr>`
    )
    .join('');

  const empTableRows = report.employeeRows
    .map(
      (r, idx) => `
      <tr>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${idx + 1}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:left;">${escapeHtml(r.name)}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:left;">${escapeHtml(r.designation)}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.total}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.officeCalls}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.clientCalls}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.incoming}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.outgoing}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.missed}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.successful}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.pending}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.rejected}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.over30}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.over30NoEntry}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${r.zero}</td>
        <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${formatHms(r.talkSec)}</td>
      </tr>`
    )
    .join('');

  const historyEmpRows =
    report.historyByEmployee.length > 0
      ? report.historyByEmployee
          .map(
            (e, idx) => `
          <tr>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${idx + 1}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:left;">${escapeHtml(e.staffName)}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:left;">${escapeHtml(e.teamName)}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.entries}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.callsLogged}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.willing}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.notWilling}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.followUps}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.noAnswer}</td>
            <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">${e.siteVisitsPlanned}</td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="10" style="padding:10px;border:1px solid #cbd5e1;text-align:center;color:#64748b;">No CRM call entries submitted for ${escapeHtml(report.dateYmd)} yet.</td></tr>`;

  const th = (label) =>
    `<th style="padding:7px 8px;background:#0A4871;color:#fff;border:1px solid #0A4871;font-size:11px;text-align:center;">${escapeHtml(label)}</th>`;

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family:'Segoe UI',Roboto,Arial,sans-serif;background:#f6f8fb;margin:0;padding:18px;color:#0f172a;">
  <div style="max-width:1100px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:linear-gradient(135deg,#0A1627,#142B4A);padding:20px 24px;color:#fff;">
      <h1 style="margin:0 0 4px 0;font-size:20px;color:#C89B3C;">SUMMARY OF LENA'S DAILY CALL LOGS &amp; CALL HISTORY REPORT</h1>
      <p style="margin:0;font-size:13px;color:#E8EEF5;">Report Date: <strong>${escapeHtml(report.dateYmd)}</strong> &bull; Generated: ${escapeHtml(report.generatedAt)} IST &bull; Source: Lena's CRM Application</p>
    </div>

    <div style="padding:20px 24px;">
      <div style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:18px;">
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;min-width:140px;">
          <div style="font-size:11px;color:#475569;text-transform:uppercase;">Total Calls</div>
          <div style="font-size:20px;font-weight:700;color:#0A4871;">${ot.total}</div>
          <div style="font-size:11px;color:#64748b;">Client: ${ot.clientCalls} &bull; Office: ${ot.officeCalls}</div>
        </div>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;min-width:140px;">
          <div style="font-size:11px;color:#475569;text-transform:uppercase;">Total Talk Time</div>
          <div style="font-size:20px;font-weight:700;color:#0A4871;">${formatHms(ot.talkSec)}</div>
          <div style="font-size:11px;color:#64748b;">&gt;30s Calls: ${ot.over30}</div>
        </div>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;min-width:140px;">
          <div style="font-size:11px;color:#475569;text-transform:uppercase;">Missed Reconnects</div>
          <div style="font-size:20px;font-weight:700;color:#0A4871;">${ot.successful} / ${ot.successful + ot.pending}</div>
          <div style="font-size:11px;color:#64748b;">Pending: ${ot.pending}</div>
        </div>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;min-width:140px;">
          <div style="font-size:11px;color:#475569;text-transform:uppercase;">Call History Entries</div>
          <div style="font-size:20px;font-weight:700;color:#0A4871;">${ho.totalEntries}</div>
          <div style="font-size:11px;color:#64748b;">Willing: ${ho.willing} &bull; Site Visits: ${ho.siteVisitsPlanned}</div>
        </div>
      </div>

      <h2 style="font-size:15px;color:#0A4871;margin:16px 0 8px;">1. Teamwise Call Logs Summary</h2>
      <p style="font-size:12px;color:#64748b;margin:0 0 8px;">Total Calls = Office Calls + Client Calls. Other columns count client calls only.</p>
      <div style="overflow-x:auto;">
        <table style="border-collapse:collapse;width:100%;font-size:12px;">
          <thead>
            <tr>
              ${th('Team')}${th('Total')}${th('Office')}${th('Client')}${th('Incoming')}${th('Outgoing')}${th('Missed')}${th('Reconnect Done')}${th('Reconnect Pending')}${th('Rejected')}${th('>30s')}${th('>30s No Entry')}${th('0s Calls')}${th('Talk Time')}
            </tr>
          </thead>
          <tbody>${teamTableRows}</tbody>
        </table>
      </div>

      <h2 style="font-size:15px;color:#0A4871;margin:22px 0 8px;">2. Employee-wise Call Logs Summary</h2>
      <div style="overflow-x:auto;">
        <table style="border-collapse:collapse;width:100%;font-size:12px;">
          <thead>
            <tr>
              ${th('#')}${th('Employee Name')}${th('Designation')}${th('Total')}${th('Office')}${th('Client')}${th('Incoming')}${th('Outgoing')}${th('Missed')}${th('Reconnect Done')}${th('Reconnect Pending')}${th('Rejected')}${th('>30s')}${th('>30s No Entry')}${th('0s Calls')}${th('Talk Time')}
            </tr>
          </thead>
          <tbody>
            ${empTableRows}
            <tr style="background:#e2e8f0;font-weight:700;">
              <td style="padding:7px 8px;border:1px solid #cbd5e1;"></td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:left;">Total</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;"></td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.total}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.officeCalls}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.clientCalls}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.incoming}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.outgoing}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.missed}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.successful}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.pending}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.rejected}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.over30}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.over30NoEntry}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${ot.zero}</td>
              <td style="padding:7px 8px;border:1px solid #cbd5e1;text-align:center;">${formatHms(ot.talkSec)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2 style="font-size:15px;color:#0A4871;margin:22px 0 8px;">3. Call History Overview (All Employees Work Reports)</h2>
      <div style="overflow-x:auto;">
        <table style="border-collapse:collapse;width:100%;font-size:12px;">
          <thead>
            <tr>
              ${th('#')}${th('Employee Name')}${th('Team')}${th('Entries')}${th('Calls Logged')}${th('Willing')}${th('Not Willing')}${th('Follow-ups')}${th('No Answer')}${th('Site Visits')}
            </tr>
          </thead>
          <tbody>${historyEmpRows}</tbody>
        </table>
      </div>

      <p style="font-size:12px;color:#475569;margin-top:18px;">
        Three separate PDF reports are attached to this email:
        <strong>1. Total Call Report PDF</strong>,
        <strong>2. Teamwise Report PDF</strong>, and
        <strong>3. Overall Call History Report PDF</strong>.
      </p>
    </div>
  </div>
</body>
</html>`;
}

/* ---------- Pure-Node Landscape A4 PDF Generator (Zero Dependencies) ---------- */
function sanitizePdfText(v) {
  return String(v == null ? '' : v)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pdfEsc(v) {
  return sanitizePdfText(v)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function fitPdfText(text, maxWidthPt, fontSize, isBold = false) {
  const clean = sanitizePdfText(text);
  if (!clean) return '';
  const charW = fontSize * (isBold ? 0.56 : 0.52);
  const maxChars = Math.max(1, Math.floor((maxWidthPt - 6) / charW));
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return clean.slice(0, maxChars - 2) + '..';
}

function approxTextWidth(text, fontSize, isBold = false) {
  return text.length * fontSize * (isBold ? 0.56 : 0.52);
}

/**
 * Generates a multi-page Landscape A4 PDF Buffer from structured table sections.
 */
function buildPdfDocument({ title, subtitle, metaLine, sections }) {
  const PW = 842;
  const PH = 595;
  const M = 24;
  const CONTENT_W = PW - 2 * M; // 794
  const BOTTOM_Y = 38;

  const pages = [];
  let ops = [];
  let y = PH - M;

  const newPage = (isFirst) => {
    if (ops.length > 0) pages.push(ops.join('\n'));
    ops = [];
    y = PH - M;

    if (isFirst) {
      // Navy header banner
      ops.push('0.039 0.282 0.443 rg');
      ops.push(`${M} ${y - 44} ${CONTENT_W} 44 re f`);
      ops.push('1 1 1 rg');
      ops.push(`BT /F2 13 Tf ${M + 10} ${y - 18} Td (${pdfEsc(title)}) Tj ET`);
      ops.push(`BT /F1 9 Tf ${M + 10} ${y - 33} Td (${pdfEsc(subtitle + '  |  ' + metaLine)}) Tj ET`);
      y -= 56;
    } else {
      ops.push('0.039 0.282 0.443 rg');
      ops.push(`BT /F2 10 Tf ${M} ${y - 10} Td (${pdfEsc(title)}) Tj ET`);
      ops.push('0.39 0.45 0.55 rg');
      ops.push(`BT /F1 8 Tf ${PW - M - 180} ${y - 10} Td (${pdfEsc(metaLine)}) Tj ET`);
      y -= 20;
    }
  };

  const drawRow = (cols, cells, rowH, { header = false, shade = false, bold = false, fontSize = 7.5 } = {}) => {
    let x = M;
    const textY = y - rowH / 2 - fontSize * 0.32;
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      const w = col.width;
      if (header) {
        ops.push('0.039 0.282 0.443 rg');
        ops.push(`${x} ${y - rowH} ${w} ${rowH} re f`);
        ops.push('0.039 0.282 0.443 RG 0.5 w');
        ops.push(`${x} ${y - rowH} ${w} ${rowH} re S`);
      } else {
        if (shade) {
          ops.push('0.886 0.910 0.941 rg');
          ops.push(`${x} ${y - rowH} ${w} ${rowH} re f`);
        }
        ops.push('0.796 0.835 0.882 RG 0.4 w');
        ops.push(`${x} ${y - rowH} ${w} ${rowH} re S`);
      }

      const useBold = header || bold;
      const fitted = fitPdfText(cells[i], w, fontSize, useBold);
      if (fitted) {
        const tw = approxTextWidth(fitted, fontSize, useBold);
        let tx = x + 3;
        if (col.align === 'center') tx = x + Math.max(2, (w - tw) / 2);
        else if (col.align === 'right') tx = x + Math.max(2, w - tw - 3);
        ops.push(header ? '1 1 1 rg' : '0.06 0.09 0.16 rg');
        ops.push(`BT ${useBold ? '/F2' : '/F1'} ${fontSize} Tf ${tx.toFixed(1)} ${textY.toFixed(1)} Td (${pdfEsc(fitted)}) Tj ET`);
      }
      x += w;
    }
    y -= rowH;
  };

  newPage(true);

  for (const sec of sections) {
    const headerH = 22;
    const rowH = sec.rowH || 17;
    const needHeading = sec.heading ? 18 : 0;

    if (y - needHeading - headerH - rowH < BOTTOM_Y) {
      newPage(false);
    }

    if (sec.heading) {
      ops.push('0.039 0.282 0.443 rg');
      ops.push(`BT /F2 10 Tf ${M} ${y - 11} Td (${pdfEsc(sec.heading)}) Tj ET`);
      y -= 17;
    }

    const headCells = sec.columns.map((c) => c.label);
    drawRow(sec.columns, headCells, headerH, { header: true, fontSize: sec.headerFontSize || 7.2 });

    const dataRows = sec.rows || [];
    if (dataRows.length === 0) {
      if (y - rowH < BOTTOM_Y) {
        newPage(false);
        drawRow(sec.columns, headCells, headerH, { header: true, fontSize: sec.headerFontSize || 7.2 });
      }
      const emptyCells = sec.columns.map((_, idx) => (idx === 0 ? 'No records' : ''));
      drawRow(sec.columns, emptyCells, rowH, { fontSize: sec.fontSize || 7.3 });
    } else {
      for (const r of dataRows) {
        if (y - rowH < BOTTOM_Y) {
          newPage(false);
          if (sec.heading) {
            ops.push('0.039 0.282 0.443 rg');
            ops.push(`BT /F2 9.5 Tf ${M} ${y - 10} Td (${pdfEsc(sec.heading + ' (cont.)')}) Tj ET`);
            y -= 15;
          }
          drawRow(sec.columns, headCells, headerH, { header: true, fontSize: sec.headerFontSize || 7.2 });
        }
        drawRow(sec.columns, r.cells, rowH, {
          shade: Boolean(r.shade),
          bold: Boolean(r.bold),
          fontSize: sec.fontSize || 7.3,
        });
      }
    }
    y -= 12;
  }

  if (ops.length > 0) pages.push(ops.join('\n'));

  // Add footers with Page X of Y
  const totalPages = pages.length;
  const finalPages = pages.map((content, idx) => {
    const footer = [
      '0.39 0.45 0.55 rg',
      `BT /F1 8 Tf ${M} 18 Td (${pdfEsc("Source: Lena's CRM Application")}) Tj ET`,
      `BT /F1 8 Tf ${PW - M - 60} 18 Td (${pdfEsc(`Page ${idx + 1} of ${totalPages}`)}) Tj ET`,
    ].join('\n');
    return content + '\n' + footer;
  });

  // Assemble PDF objects
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds = [];
  const pagesObjPlaceholderIdx = objects.length;
  objects.push(''); // reserved for /Pages

  for (const streamStr of finalPages) {
    const streamBytes = Buffer.from(streamStr, 'latin1');
    const contentId = addObj(`<< /Length ${streamBytes.length} >>\nstream\n${streamStr}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesObjPlaceholderIdx + 1} 0 R /MediaBox [0 0 ${PW} ${PH}] ` +
      `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[pagesObjPlaceholderIdx] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesObjPlaceholderIdx + 1} 0 R >>`);

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let byteLen = Buffer.byteLength(chunks[0], 'latin1');

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    byteLen += Buffer.byteLength(entry, 'latin1');
  }

  const xrefOffset = byteLen;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(xref);

  return Buffer.from(chunks.join(''), 'latin1');
}

const EMP_PDF_COLS = [
  { label: '#', width: 24, align: 'center' },
  { label: 'Employee Name', width: 120, align: 'left' },
  { label: 'Designation', width: 86, align: 'left' },
  { label: 'Total', width: 38, align: 'center' },
  { label: 'Office', width: 38, align: 'center' },
  { label: 'Client', width: 38, align: 'center' },
  { label: 'In', width: 34, align: 'center' },
  { label: 'Out', width: 34, align: 'center' },
  { label: 'Missed', width: 40, align: 'center' },
  { label: 'RC Done', width: 46, align: 'center' },
  { label: 'RC Pend', width: 46, align: 'center' },
  { label: 'Rej', width: 34, align: 'center' },
  { label: '>30s', width: 38, align: 'center' },
  { label: '>30s NE', width: 48, align: 'center' },
  { label: '0s', width: 34, align: 'center' },
  { label: 'Talk Time', width: 96, align: 'center' },
];

const empMetricCells = (r) => [
  r.total, r.officeCalls, r.clientCalls, r.incoming, r.outgoing,
  r.missed, r.successful, r.pending, r.rejected, r.over30,
  r.over30NoEntry, r.zero, formatHms(r.talkSec),
];

function buildTotalCallPdfBuffer(report) {
  const ot = report.overallTotal;
  return buildPdfDocument({
    title: "LENA PROMOTERS - TOTAL CALL LOGS REPORT",
    subtitle: 'Employee-wise Total Call Logs Summary',
    metaLine: `Date: ${report.dateYmd}  |  Generated: ${report.generatedAt} IST`,
    sections: [
      {
        heading: 'Employee-wise Call Summary (Total Calls = Office + Client; other columns = Client calls only)',
        columns: EMP_PDF_COLS,
        rows: [
          ...report.employeeRows.map((r, i) => ({
            cells: [i + 1, r.name, r.designation, ...empMetricCells(r)],
          })),
          {
            shade: true,
            bold: true,
            cells: ['', 'Total', '', ...empMetricCells(ot)],
          },
        ],
      },
    ],
  });
}

function buildTeamwisePdfBuffer(report) {
  const teamSummaryCols = [
    { label: 'Team', width: 200, align: 'left' },
    { label: 'Total', width: 42, align: 'center' },
    { label: 'Office', width: 42, align: 'center' },
    { label: 'Client', width: 42, align: 'center' },
    { label: 'In', width: 38, align: 'center' },
    { label: 'Out', width: 38, align: 'center' },
    { label: 'Missed', width: 44, align: 'center' },
    { label: 'RC Done', width: 50, align: 'center' },
    { label: 'RC Pend', width: 50, align: 'center' },
    { label: 'Rej', width: 38, align: 'center' },
    { label: '>30s', width: 42, align: 'center' },
    { label: '>30s NE', width: 52, align: 'center' },
    { label: '0s', width: 38, align: 'center' },
    { label: 'Talk Time', width: 78, align: 'center' },
  ];

  const sumBucket = (rows) => {
    const keys = [
      'total', 'officeCalls', 'clientCalls', 'incoming', 'outgoing', 'missed',
      'successful', 'pending', 'rejected', 'over30', 'over30NoEntry', 'zero', 'talkSec',
    ];
    const out = {};
    for (const k of keys) out[k] = rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    return out;
  };

  const teamBuckets = [
    { key: 'vijaya', label: "Mrs. Vijaya's team" },
    { key: 'saravanan', label: "Mr. Saravanan's team" },
    { key: 'OTHER', label: 'Other staff (MD, HR, others)' },
  ];

  const sections = [
    {
      heading: '1. Team Total Summary',
      columns: teamSummaryCols,
      rows: report.teamRowsSummary.map((t) => ({
        shade: t.strong,
        bold: t.strong,
        cells: [t.label, ...empMetricCells(t)],
      })),
    },
  ];

  for (const b of teamBuckets) {
    const part = report.employeeRows.filter((r) => r.teamKey === b.key);
    if (!part.length) continue;
    const sub = sumBucket(part);
    sections.push({
      heading: b.label,
      columns: EMP_PDF_COLS,
      rows: [
        ...part.map((r, i) => ({
          cells: [i + 1, r.name, r.designation, ...empMetricCells(r)],
        })),
        {
          shade: true,
          bold: true,
          cells: ['', `${b.label} - Total`, '', ...empMetricCells(sub)],
        },
      ],
    });
  }

  return buildPdfDocument({
    title: "LENA PROMOTERS - TEAMWISE CALL LOGS REPORT",
    subtitle: 'Team Totals & Team-wise Employee Breakdown',
    metaLine: `Date: ${report.dateYmd}  |  Generated: ${report.generatedAt} IST`,
    sections,
  });
}

function buildOverallOverviewPdfBuffer(report) {
  const ho = report.historyOverview;
  return buildPdfDocument({
    title: "LENA PROMOTERS - OVERALL CALL HISTORY REPORT",
    subtitle: 'All Employees Work Reports & Call History Overview',
    metaLine: `Date: ${report.dateYmd}  |  Generated: ${report.generatedAt} IST`,
    sections: [
      {
        heading: '1. Overall Call History Summary',
        columns: [
          { label: 'Total Entries', width: 113, align: 'center' },
          { label: 'Calls Logged', width: 113, align: 'center' },
          { label: 'Connected - Willing', width: 113, align: 'center' },
          { label: 'Not Willing', width: 113, align: 'center' },
          { label: 'Follow-ups', width: 113, align: 'center' },
          { label: 'No Answer', width: 113, align: 'center' },
          { label: 'Site Visits Planned', width: 116, align: 'center' },
        ],
        rows: [
          {
            shade: true,
            bold: true,
            cells: [
              ho.totalEntries, ho.totalCallsLogged, ho.willing,
              ho.notWilling, ho.followUps, ho.noAnswer, ho.siteVisitsPlanned,
            ],
          },
        ],
      },
      {
        heading: '2. Employee-wise Call History Overview',
        columns: [
          { label: '#', width: 28, align: 'center' },
          { label: 'Employee Name', width: 150, align: 'left' },
          { label: 'Team', width: 130, align: 'left' },
          { label: 'Entries', width: 62, align: 'center' },
          { label: 'Calls', width: 62, align: 'center' },
          { label: 'Willing', width: 68, align: 'center' },
          { label: 'Not Willing', width: 76, align: 'center' },
          { label: 'Follow-ups', width: 74, align: 'center' },
          { label: 'No Answer', width: 72, align: 'center' },
          { label: 'Site Visits', width: 72, align: 'center' },
        ],
        rows: report.historyByEmployee.map((e, i) => ({
          cells: [
            i + 1, e.staffName, e.teamName, e.entries, e.callsLogged,
            e.willing, e.notWilling, e.followUps, e.noAnswer, e.siteVisitsPlanned,
          ],
        })),
      },
      {
        heading: '3. Detailed Call History Entries',
        columns: [
          { label: '#', width: 26, align: 'center' },
          { label: 'Employee', width: 90, align: 'left' },
          { label: 'Customer', width: 96, align: 'left' },
          { label: 'Phone', width: 78, align: 'left' },
          { label: 'Type', width: 56, align: 'center' },
          { label: 'Status', width: 106, align: 'left' },
          { label: 'Project', width: 86, align: 'left' },
          { label: 'Budget', width: 62, align: 'center' },
          { label: 'Site Visit', width: 74, align: 'center' },
          { label: 'Remarks', width: 120, align: 'left' },
        ],
        rows: report.workReportRows.map((w, i) => ({
          cells: [
            i + 1, w.staffName || '', w.customerName || '', w.contactPhone || '',
            w.callType || '', w.callStatus || '', w.project || '',
            w.budget || '', w.siteVisit || '', w.remarks || '',
          ],
        })),
      },
    ],
  });
}

/**
 * Generates and emails the daily MD report for dateYmd (defaults to today IST).
 */
async function sendDailyMdReportEmail({ dateYmd = todayIstYmd(), recipients = getRecipients() } = {}) {
  const transporter = getTransporter();
  if (!transporter) {
    return {
      success: false,
      message: 'EMAIL_USER or EMAIL_PASS not configured in .env.',
    };
  }

  const report = await collectDailyReportData(dateYmd);
  const totalCallPdf = buildTotalCallPdfBuffer(report);
  const teamwisePdf = buildTeamwisePdfBuffer(report);
  const overallPdf = buildOverallOverviewPdfBuffer(report);
  const html = buildDailyReportHtml(report);
  const senderUser = process.env.EMAIL_USER;

  const totalFile = `Lena_Total_Call_Report_${report.dateYmd}.pdf`;
  const teamFile = `Lena_Teamwise_Report_${report.dateYmd}.pdf`;
  const overallFile = `Lena_Overall_Report_${report.dateYmd}.pdf`;

  const info = await transporter.sendMail({
    from: `"Lena Promoters CRM" <${senderUser}>`,
    to: recipients.join(', '),
    subject: `Lena Daily Call Logs & Overview Reports (PDF) - ${report.dateYmd}`,
    text:
      `Lena Promoters Daily Reports (${report.dateYmd})\n` +
      `Total Calls: ${report.overallTotal.total} (Client: ${report.overallTotal.clientCalls}, Office: ${report.overallTotal.officeCalls})\n` +
      `Total Talk Time: ${formatHms(report.overallTotal.talkSec)}\n` +
      `Call History Entries: ${report.historyOverview.totalEntries} (Willing: ${report.historyOverview.willing}, Site Visits: ${report.historyOverview.siteVisitsPlanned})\n` +
      `Attached PDFs:\n1. ${totalFile}\n2. ${teamFile}\n3. ${overallFile}`,
    html,
    attachments: [
      {
        filename: totalFile,
        content: totalCallPdf,
        contentType: 'application/pdf',
      },
      {
        filename: teamFile,
        content: teamwisePdf,
        contentType: 'application/pdf',
      },
      {
        filename: overallFile,
        content: overallPdf,
        contentType: 'application/pdf',
      },
    ],
  });

  console.log(`✅ [Daily MD Report] Sent 3 PDFs (${totalFile}, ${teamFile}, ${overallFile}) to ${recipients.join(', ')} (MessageId: ${info.messageId})`);
  return {
    success: true,
    dateYmd: report.dateYmd,
    recipients,
    messageId: info.messageId,
    summary: {
      totalCalls: report.overallTotal.total,
      employees: report.employeeRows.length,
      workReportEntries: report.historyOverview.totalEntries,
    },
  };
}

let lastSentDate = null;

function initDailyReportEmailScheduler() {
  if (cron) {
    cron.schedule(
      '0 21 * * *',
      async () => {
        const today = todayIstYmd();
        console.log(`⏰ [Daily MD Report Scheduler] Triggering 09:00 PM IST report for ${today}...`);
        try {
          await sendDailyMdReportEmail({ dateYmd: today });
          lastSentDate = today;
        } catch (err) {
          console.error('❌ [Daily MD Report Scheduler] Failed:', err.message);
        }
      },
      { timezone: 'Asia/Kolkata' }
    );
    console.log('📊 [Daily MD Report Scheduler] Active at 09:00 PM IST (21:00 Asia/Kolkata)');
  } else {
    setInterval(async () => {
      const now = new Date();
      const istHours = (now.getUTCHours() + 5 + Math.floor((now.getUTCMinutes() + 30) / 60)) % 24;
      const today = todayIstYmd();
      if (istHours === 21 && lastSentDate !== today) {
        lastSentDate = today;
        try {
          await sendDailyMdReportEmail({ dateYmd: today });
        } catch (err) {
          console.error('❌ [Daily MD Report Scheduler] Fallback failed:', err.message);
        }
      }
    }, 15 * 60 * 1000);
    console.log('📊 [Daily MD Report Scheduler] Active at 09:00 PM IST (timer fallback)');
  }
}

module.exports = {
  collectDailyReportData,
  buildDailyReportXlsxBuffer,
  buildTotalCallPdfBuffer,
  buildTeamwisePdfBuffer,
  buildOverallOverviewPdfBuffer,
  buildDailyReportHtml,
  sendDailyMdReportEmail,
  initDailyReportEmailScheduler,
};
