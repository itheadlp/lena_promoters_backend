const crypto = require('crypto');
const { pool } = require('../config/db');
const { getManagedTeamIds } = require('../utils/teamScope');

let tablesEnsured = false;

async function ensureLedgerTables() {
  if (tablesEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`lead_followups\` (
      \`id\` VARCHAR(80) PRIMARY KEY,
      \`report_key\` VARCHAR(191) NULL,
      \`report_id\` VARCHAR(80) NULL,
      \`entry_key\` VARCHAR(191) NULL,
      \`opportunity_key\` VARCHAR(255) NULL,
      \`customer_phone\` VARCHAR(32) NOT NULL,
      \`customer_name\` VARCHAR(150) NULL,
      \`employee_id\` VARCHAR(64) NULL,
      \`assigned_employee_id\` VARCHAR(64) NULL,
      \`due_date\` VARCHAR(20) NOT NULL,
      \`due_time\` VARCHAR(16) NULL,
      \`followup_type\` VARCHAR(40) NULL,
      \`agenda_notes\` TEXT NULL,
      \`status\` VARCHAR(24) NOT NULL DEFAULT 'PENDING',
      \`cancel_reason\` TEXT NULL,
      \`source\` VARCHAR(64) NULL,
      \`source_key\` VARCHAR(191) NULL,
      \`created_by\` VARCHAR(64) NULL,
      \`created_at\` VARCHAR(40) NULL,
      \`updated_at\` VARCHAR(40) NULL,
      \`completed_at\` VARCHAR(40) NULL,
      \`completed_activity_id\` VARCHAR(80) NULL,
      \`original_due_date\` VARCHAR(20) NULL,
      \`reschedule_count\` INT NOT NULL DEFAULT 0,
      \`reschedule_log\` JSON NULL,
      \`rescheduled_from_id\` VARCHAR(80) NULL,
      \`rescheduled_to_id\` VARCHAR(80) NULL,
      \`staff_id\` INT NULL,
      KEY \`ix_lfu_emp_status\` (\`employee_id\`, \`status\`),
      KEY \`ix_lfu_assigned\` (\`assigned_employee_id\`, \`status\`),
      KEY \`ix_lfu_due\` (\`due_date\`, \`status\`),
      KEY \`ix_lfu_phone\` (\`customer_phone\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`lead_activities\` (
      \`id\` VARCHAR(80) PRIMARY KEY,
      \`report_key\` VARCHAR(191) NULL,
      \`report_id\` VARCHAR(80) NULL,
      \`entry_key\` VARCHAR(191) NULL,
      \`opportunity_key\` VARCHAR(255) NULL,
      \`customer_phone\` VARCHAR(32) NOT NULL,
      \`customer_name\` VARCHAR(150) NULL,
      \`employee_id\` VARCHAR(64) NULL,
      \`call_status\` VARCHAR(80) NULL,
      \`outcome\` VARCHAR(80) NULL,
      \`notes\` TEXT NULL,
      \`activity_at\` VARCHAR(40) NULL,
      \`followup_id\` VARCHAR(80) NULL,
      \`created_by\` VARCHAR(64) NULL,
      \`created_at\` VARCHAR(40) NULL,
      \`staff_id\` INT NULL,
      KEY \`ix_lact_emp\` (\`employee_id\`),
      KEY \`ix_lact_phone\` (\`customer_phone\`),
      KEY \`ix_lact_entry\` (\`entry_key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`lead_opportunities\` (
      \`id\` VARCHAR(120) PRIMARY KEY,
      \`opportunity_key\` VARCHAR(255) NOT NULL UNIQUE,
      \`entry_key\` VARCHAR(191) NULL,
      \`customer_phone\` VARCHAR(32) NULL,
      \`customer_name\` VARCHAR(150) NULL,
      \`employee_id\` VARCHAR(64) NULL,
      \`opportunity_name\` VARCHAR(255) NULL,
      \`stage\` VARCHAR(64) NOT NULL DEFAULT 'OPEN',
      \`status\` VARCHAR(64) NOT NULL DEFAULT 'OPEN',
      \`notes\` TEXT NULL,
      \`updated_by\` VARCHAR(64) NULL,
      \`created_at\` VARCHAR(40) NULL,
      \`updated_at\` VARCHAR(40) NULL,
      KEY \`ix_lopp_emp\` (\`employee_id\`),
      KEY \`ix_lopp_phone\` (\`customer_phone\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  tablesEnsured = true;
}

const uid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;

function parsePerms(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw || '[]'); } catch (_) { return []; }
  }
  return [];
}

async function getScopeFilter(req, empCol) {
  const callerId = req.staff?.id;
  const callerEmpId = String(req.staff?.employeeId || '');
  const roleUpper = String(req.staff?.role || '').toUpperCase();
  const perms = parsePerms(req.staff?.permissions);
  const isAll =
    callerId === 'admin-api' ||
    ['MD', 'ADMIN', 'SUPER_ADMIN', 'HR', 'GENERAL_MANAGER', 'SALES_HEAD'].includes(roleUpper) ||
    perms.includes('*') ||
    perms.includes('reports_all') ||
    perms.includes('reports_employee');

  if (isAll) return { sql: '', params: [] };

  const managedTeamIds = await getManagedTeamIds(callerId);
  if (managedTeamIds.length > 0 || ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || perms.includes('reports_own_team')) {
    if (managedTeamIds.length > 0) {
      const [teamStaff] = await pool.query(
        'SELECT employee_id FROM staff_users WHERE team_id IN (?) AND employee_id IS NOT NULL',
        [managedTeamIds]
      );
      const empIds = [...new Set([callerEmpId, ...teamStaff.map((s) => String(s.employee_id)).filter(Boolean)])];
      return { sql: `${empCol} IN (?)`, params: [empIds] };
    }
  }
  return { sql: `${empCol} = ?`, params: [callerEmpId || String(callerId)] };
}

function formatFollowup(r) {
  let log = [];
  if (Array.isArray(r.reschedule_log)) log = r.reschedule_log;
  else if (typeof r.reschedule_log === 'string') {
    try { log = JSON.parse(r.reschedule_log || '[]'); } catch (_) { log = []; }
  }
  return {
    id: r.id,
    reportKey: r.report_key || '',
    reportId: r.report_id || '',
    entryKey: r.entry_key || '',
    opportunityKey: r.opportunity_key || '',
    customerPhone: r.customer_phone || '',
    customerName: r.customer_name || '',
    employeeId: r.employee_id || '',
    assignedEmployeeId: r.assigned_employee_id || r.employee_id || '',
    dueDate: r.due_date || '',
    dueTime: r.due_time || '',
    followupType: r.followup_type || '',
    agendaNotes: r.agenda_notes || '',
    status: r.status || 'PENDING',
    cancelReason: r.cancel_reason || '',
    source: r.source || '',
    sourceKey: r.source_key || '',
    createdBy: r.created_by || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || '',
    completedAt: r.completed_at || '',
    completedActivityId: r.completed_activity_id || '',
    originalDueDate: r.original_due_date || r.due_date || '',
    rescheduleCount: Number(r.reschedule_count || 0),
    rescheduleLog: log,
    rescheduledFromId: r.rescheduled_from_id || '',
    rescheduledToId: r.rescheduled_to_id || '',
  };
}

function formatActivity(r) {
  return {
    id: r.id,
    reportKey: r.report_key || '',
    reportId: r.report_id || '',
    entryKey: r.entry_key || '',
    opportunityKey: r.opportunity_key || '',
    customerPhone: r.customer_phone || '',
    customerName: r.customer_name || '',
    employeeId: r.employee_id || '',
    callStatus: r.call_status || '',
    outcome: r.outcome || '',
    notes: r.notes || '',
    activityAt: r.activity_at || '',
    followupId: r.followup_id || '',
    createdBy: r.created_by || '',
    createdAt: r.created_at || '',
  };
}

function formatOpportunity(r) {
  return {
    id: r.id,
    opportunityKey: r.opportunity_key,
    entryKey: r.entry_key || '',
    customerPhone: r.customer_phone || '',
    customerName: r.customer_name || '',
    employeeId: r.employee_id || '',
    opportunityName: r.opportunity_name || '',
    stage: r.stage || 'OPEN',
    status: r.status || 'OPEN',
    notes: r.notes || '',
    updatedBy: r.updated_by || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || '',
  };
}

async function listFollowups(req, res, next) {
  try {
    await ensureLedgerTables();
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '200'), 10) || 200));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const scope = await getScopeFilter(req, 'COALESCE(assigned_employee_id, employee_id)');

    const where = [];
    const params = [];
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    if (req.query.status && req.query.status !== 'ALL') {
      where.push('status = ?');
      params.push(String(req.query.status).toUpperCase());
    }
    if (req.query.employeeId && req.query.employeeId !== 'ALL') {
      where.push('(employee_id = ? OR assigned_employee_id = ?)');
      params.push(String(req.query.employeeId), String(req.query.employeeId));
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT * FROM lead_followups ${whereSql} ORDER BY due_date ASC, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset]
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return res.status(200).json({
      success: true,
      data: slice.map(formatFollowup),
      hasMore,
    });
  } catch (err) {
    next(err);
  }
}

async function createLedgerFollowup(req, res, next) {
  try {
    await ensureLedgerTables();
    const b = req.body || {};
    const id = String(b.id || '').trim().slice(0, 80) || uid('fu');
    const nowIso = new Date().toISOString();

    const [[existing]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    if (existing) {
      return res.status(200).json({ success: true, data: formatFollowup(existing) });
    }

    const staffId = Number(req.staff?.id) || null;
    const empId = String(b.employeeId || req.staff?.employeeId || '');
    const assignedEmpId = String(b.assignedEmployeeId || empId);

    await pool.query(
      `INSERT IGNORE INTO lead_followups
       (id, report_key, report_id, entry_key, opportunity_key, customer_phone, customer_name,
        employee_id, assigned_employee_id, due_date, due_time, followup_type, agenda_notes,
        status, source, source_key, created_by, created_at, updated_at, original_due_date,
        reschedule_count, reschedule_log, rescheduled_from_id, rescheduled_to_id, staff_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        b.reportKey || null,
        b.reportId || null,
        b.entryKey || null,
        b.opportunityKey || null,
        String(b.customerPhone || ''),
        b.customerName || null,
        empId,
        assignedEmpId,
        String(b.dueDate || nowIso.slice(0, 10)),
        b.dueTime || null,
        b.followupType || null,
        b.agendaNotes || null,
        String(b.status || 'PENDING').toUpperCase(),
        b.source || null,
        b.sourceKey || null,
        String(b.createdBy || req.staff?.employeeId || req.staff?.id || ''),
        b.createdAt || nowIso,
        b.updatedAt || nowIso,
        b.originalDueDate || b.dueDate || nowIso.slice(0, 10),
        Number(b.rescheduleCount || 0),
        JSON.stringify(Array.isArray(b.rescheduleLog) ? b.rescheduleLog : []),
        b.rescheduledFromId || null,
        b.rescheduledToId || null,
        staffId,
      ]
    );

    const [[saved]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    return res.status(201).json({ success: true, data: formatFollowup(saved) });
  } catch (err) {
    next(err);
  }
}

async function completeLedgerFollowup(req, res, next) {
  try {
    await ensureLedgerTables();
    const id = req.params.id;
    const [[row]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    if (!row) return res.status(404).json({ success: false, message: 'Follow-up not found.' });

    const b = req.body || {};
    const nowIso = new Date().toISOString();
    await pool.query(
      `UPDATE lead_followups
       SET status = 'COMPLETED',
           completed_at = ?,
           completed_activity_id = COALESCE(?, completed_activity_id),
           updated_at = ?
       WHERE id = ?`,
      [b.completedAt || nowIso, b.completedActivityId || null, nowIso, id]
    );
    const [[updated]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    return res.status(200).json({ success: true, data: formatFollowup(updated) });
  } catch (err) {
    next(err);
  }
}

async function rescheduleLedgerFollowup(req, res, next) {
  try {
    await ensureLedgerTables();
    const id = req.params.id;
    const [[oldRow]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    if (!oldRow) return res.status(404).json({ success: false, message: 'Follow-up not found.' });

    const b = req.body || {};
    const newId = String(b.newId || b.rescheduledToId || b.id || '').trim().slice(0, 80) || uid('fu');
    const nowIso = new Date().toISOString();

    let prevLog = [];
    try {
      prevLog = Array.isArray(oldRow.reschedule_log)
        ? oldRow.reschedule_log
        : JSON.parse(oldRow.reschedule_log || '[]');
    } catch (_) { prevLog = []; }

    const logEntry = {
      fromDate: oldRow.due_date,
      fromTime: oldRow.due_time || '',
      toDate: b.dueDate || oldRow.due_date,
      toTime: b.dueTime ?? oldRow.due_time ?? '',
      reason: b.reason || b.agendaNotes || '',
      at: nowIso,
      by: String(req.staff?.employeeId || req.staff?.id || ''),
    };
    const nextLog = Array.isArray(b.rescheduleLog) ? b.rescheduleLog : [...prevLog, logEntry];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `UPDATE lead_followups
         SET status = 'RESCHEDULED',
             rescheduled_to_id = ?,
             updated_at = ?
         WHERE id = ?`,
        [newId, nowIso, id]
      );
      await conn.query(
        `INSERT IGNORE INTO lead_followups
         (id, report_key, report_id, entry_key, opportunity_key, customer_phone, customer_name,
          employee_id, assigned_employee_id, due_date, due_time, followup_type, agenda_notes,
          status, source, source_key, created_by, created_at, updated_at, original_due_date,
          reschedule_count, reschedule_log, rescheduled_from_id, staff_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId,
          oldRow.report_key,
          oldRow.report_id,
          oldRow.entry_key,
          oldRow.opportunity_key,
          oldRow.customer_phone,
          oldRow.customer_name,
          oldRow.employee_id,
          b.assignedEmployeeId || oldRow.assigned_employee_id,
          String(b.dueDate || oldRow.due_date),
          b.dueTime ?? oldRow.due_time ?? null,
          b.followupType || oldRow.followup_type,
          b.agendaNotes ?? oldRow.agenda_notes,
          oldRow.source,
          oldRow.source_key,
          String(req.staff?.employeeId || req.staff?.id || ''),
          nowIso,
          nowIso,
          oldRow.original_due_date || oldRow.due_date,
          Number(oldRow.reschedule_count || 0) + 1,
          JSON.stringify(nextLog),
          id,
          oldRow.staff_id,
        ]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const [[newRow]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [newId]);
    return res.status(200).json({ success: true, data: formatFollowup(newRow) });
  } catch (err) {
    next(err);
  }
}

async function cancelLedgerFollowup(req, res, next) {
  try {
    await ensureLedgerTables();
    const id = req.params.id;
    const [[row]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    if (!row) return res.status(404).json({ success: false, message: 'Follow-up not found.' });

    const b = req.body || {};
    const nowIso = new Date().toISOString();
    await pool.query(
      `UPDATE lead_followups
       SET status = 'CANCELLED',
           cancel_reason = ?,
           updated_at = ?
       WHERE id = ?`,
      [b.cancelReason || b.reason || null, nowIso, id]
    );
    const [[updated]] = await pool.query('SELECT * FROM lead_followups WHERE id = ? LIMIT 1', [id]);
    return res.status(200).json({ success: true, data: formatFollowup(updated) });
  } catch (err) {
    next(err);
  }
}

async function listActivities(req, res, next) {
  try {
    await ensureLedgerTables();
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '200'), 10) || 200));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const scope = await getScopeFilter(req, 'employee_id');

    const where = [];
    const params = [];
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    if (req.query.entryKey) {
      where.push('entry_key = ?');
      params.push(String(req.query.entryKey));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT * FROM lead_activities ${whereSql} ORDER BY activity_at DESC, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset]
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return res.status(200).json({ success: true, data: slice.map(formatActivity), hasMore });
  } catch (err) {
    next(err);
  }
}

async function createActivity(req, res, next) {
  try {
    await ensureLedgerTables();
    const b = req.body || {};
    const id = String(b.id || '').trim().slice(0, 80) || uid('act');
    const nowIso = new Date().toISOString();

    const [[existing]] = await pool.query('SELECT * FROM lead_activities WHERE id = ? LIMIT 1', [id]);
    if (existing) {
      return res.status(200).json({ success: true, data: formatActivity(existing) });
    }

    await pool.query(
      `INSERT IGNORE INTO lead_activities
       (id, report_key, report_id, entry_key, opportunity_key, customer_phone, customer_name,
        employee_id, call_status, outcome, notes, activity_at, followup_id, created_by, created_at, staff_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        b.reportKey || null,
        b.reportId || null,
        b.entryKey || null,
        b.opportunityKey || null,
        String(b.customerPhone || ''),
        b.customerName || null,
        String(b.employeeId || req.staff?.employeeId || ''),
        b.callStatus || null,
        b.outcome || null,
        b.notes || null,
        b.activityAt || nowIso,
        b.followupId || null,
        String(b.createdBy || req.staff?.employeeId || req.staff?.id || ''),
        b.createdAt || nowIso,
        Number(req.staff?.id) || null,
      ]
    );
    const [[saved]] = await pool.query('SELECT * FROM lead_activities WHERE id = ? LIMIT 1', [id]);
    return res.status(201).json({ success: true, data: formatActivity(saved) });
  } catch (err) {
    next(err);
  }
}

async function listOpportunities(req, res, next) {
  try {
    await ensureLedgerTables();
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '200'), 10) || 200));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
    const scope = await getScopeFilter(req, 'employee_id');

    const where = [];
    const params = [];
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT * FROM lead_opportunities ${whereSql} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [...params, limit + 1, offset]
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return res.status(200).json({ success: true, data: slice.map(formatOpportunity), hasMore });
  } catch (err) {
    next(err);
  }
}

async function upsertOpportunity(req, res, next) {
  try {
    await ensureLedgerTables();
    const keyOrId = decodeURIComponent(String(req.params.id || '')).trim();
    const b = req.body || {};
    const oppKey = String(b.opportunityKey || keyOrId).trim().slice(0, 255);
    const id = String(b.id || keyOrId || oppKey).trim().slice(0, 120);
    const nowIso = new Date().toISOString();

    await pool.query(
      `INSERT INTO lead_opportunities
       (id, opportunity_key, entry_key, customer_phone, customer_name, employee_id,
        opportunity_name, stage, status, notes, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         stage = COALESCE(VALUES(stage), stage),
         status = COALESCE(VALUES(status), status),
         notes = COALESCE(VALUES(notes), notes),
         updated_by = VALUES(updated_by),
         updated_at = VALUES(updated_at)`,
      [
        id,
        oppKey,
        b.entryKey || null,
        b.customerPhone || null,
        b.customerName || null,
        String(b.employeeId || req.staff?.employeeId || ''),
        b.opportunityName || null,
        String(b.stage || b.status || 'OPEN'),
        String(b.status || b.stage || 'OPEN'),
        b.notes || null,
        String(req.staff?.employeeId || req.staff?.id || ''),
        b.createdAt || nowIso,
        nowIso,
      ]
    );
    const [[saved]] = await pool.query(
      'SELECT * FROM lead_opportunities WHERE id = ? OR opportunity_key = ? LIMIT 1',
      [id, oppKey]
    );
    return res.status(200).json({ success: true, data: formatOpportunity(saved) });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  ensureLedgerTables,
  listFollowups,
  createLedgerFollowup,
  completeLedgerFollowup,
  rescheduleLedgerFollowup,
  cancelLedgerFollowup,
  listActivities,
  createActivity,
  listOpportunities,
  upsertOpportunity,
};
