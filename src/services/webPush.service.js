const { pool } = require('../config/db');
const { sendHighPriorityDataPush } = require('./fcm.service');

const CRM_BASE_URL = String(process.env.CRM_BASE_URL || 'https://crm.lenapromoterspvtltd.com').replace(/\/+$/, '');
let tablesEnsured = false;

async function ensurePushTables() {
  if (tablesEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`push_tokens\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`token\` VARCHAR(512) NOT NULL UNIQUE,
      \`user_id\` INT NOT NULL,
      \`platform\` VARCHAR(32) NOT NULL DEFAULT 'web',
      \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY \`ix_push_user\` (\`user_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`push_sent\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`event_key\` VARCHAR(191) NOT NULL UNIQUE,
      \`sent_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tablesEnsured = true;
}

function roleSlugForUser(role) {
  const r = String(role || '').trim().toUpperCase();
  if (r === 'MD') return 'md';
  if (r === 'ADMIN' || r === 'SUPER_ADMIN') return 'admin';
  if (r === 'TEAM_LEAD' || r === 'LEAD') return 'lead';
  if (r === 'HR') return 'hr';
  if (r === 'GENERAL_MANAGER' || r === 'GM') return 'gm';
  if (r === 'SALES_HEAD') return 'saleshead';
  return 'employee';
}

function buildCrmUrl(role, tab) {
  return `${CRM_BASE_URL}/#${roleSlugForUser(role)}-${tab}`;
}

async function registerPushToken(userId, token, platform = 'web') {
  await ensurePushTables();
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return;
  await pool.query(
    `INSERT INTO push_tokens (token, user_id, platform, updated_at)
     VALUES (?, ?, ?, NOW(3))
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), platform = VALUES(platform), updated_at = NOW(3)`,
    [cleanToken, Number(userId), String(platform || 'web').slice(0, 32)]
  );
}

async function unregisterPushToken(token) {
  await ensurePushTables();
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return;
  await pool.query('DELETE FROM push_tokens WHERE token = ?', [cleanToken]);
}

async function deleteTokensForUser(userId) {
  await ensurePushTables();
  if (!userId) return;
  await pool.query('DELETE FROM push_tokens WHERE user_id = ?', [Number(userId)]);
}

async function claimEventKey(eventKey) {
  if (!eventKey) return true;
  await ensurePushTables();
  const [res] = await pool.query(
    'INSERT IGNORE INTO push_sent (event_key, sent_at) VALUES (?, NOW(3))',
    [String(eventKey).slice(0, 191)]
  );
  return res.affectedRows > 0;
}

async function sendWebPushToUserIds(userIds, payloadOrBuilder, options = {}) {
  try {
    await ensurePushTables();
    const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).map(Number).filter((n) => n > 0))];
    if (ids.length === 0) return { sent: 0 };

    if (options.eventKey) {
      const claimed = await claimEventKey(options.eventKey);
      if (!claimed) return { sent: 0, skipped: 'duplicate_event' };
    }

    const [rows] = await pool.query(
      `SELECT pt.token, pt.user_id, s.role
       FROM push_tokens pt
       JOIN staff_users s ON s.id = pt.user_id
       WHERE pt.user_id IN (?) AND s.is_active = 1`,
      [ids]
    );
    if (!rows || rows.length === 0) return { sent: 0 };

    let sentCount = 0;
    for (const r of rows) {
      const data = typeof payloadOrBuilder === 'function'
        ? payloadOrBuilder({ userId: r.user_id, role: r.role })
        : payloadOrBuilder;
      const strPayload = {
        title: String(data?.title || 'Lena CRM'),
        body: String(data?.body || ''),
        tag: String(data?.tag || ''),
        url: String(data?.url || buildCrmUrl(r.role, 'home')),
        contact: String(data?.contact || ''),
      };
      try {
        const res = await sendHighPriorityDataPush(r.token, strPayload);
        if (res.sent) {
          sentCount += 1;
        } else if (res.unregistered) {
          await pool.query('DELETE FROM push_tokens WHERE token = ?', [r.token]);
        }
      } catch (_) {}
    }
    return { sent: sentCount };
  } catch (err) {
    console.error('[WebPush] sendWebPushToUserIds error:', err.message);
    return { sent: 0 };
  }
}

function getIstParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${parts.hour}:${parts.minute}`;
  return { dateStr, timeStr, hour: Number(parts.hour) };
}

async function runTimedNotificationChecks() {
  try {
    await ensurePushTables();
    const { dateStr: todayIst, timeStr: nowTimeIst, hour: istHour } = getIstParts();

    // 1. Follow-up due alerts (lead_followups ledger + legacy crm_followups)
    try {
      const [fuRows] = await pool.query(
        `SELECT f.id, f.customer_name, f.customer_phone, f.agenda_notes, f.due_date, f.due_time,
                COALESCE(s2.id, s1.id) AS target_user_id
         FROM lead_followups f
         LEFT JOIN staff_users s1 ON s1.employee_id = f.employee_id
         LEFT JOIN staff_users s2 ON s2.employee_id = f.assigned_employee_id
         WHERE f.status = 'PENDING'
           AND (f.due_date < ? OR (f.due_date = ? AND (f.due_time IS NULL OR f.due_time = '' OR LEFT(f.due_time, 5) <= ?)))
         LIMIT 100`,
        [todayIst, todayIst, nowTimeIst]
      );
      for (const f of fuRows) {
        if (!f.target_user_id) continue;
        await sendWebPushToUserIds(
          [f.target_user_id],
          ({ role }) => ({
            title: 'Follow-up is due',
            body: `${f.customer_name || f.customer_phone || 'Customer'}${f.agenda_notes ? ' - ' + f.agenda_notes : ''}`.slice(0, 180),
            tag: `fu-${f.id}`,
            url: buildCrmUrl(role, 'fu_all'),
            contact: f.customer_phone || '',
          }),
          { eventKey: `fu:${f.id}:${f.due_date}:${f.due_time || ''}` }
        );
      }
    } catch (_) {}

    // 2. Site visit overdue alerts
    try {
      const [svRows] = await pool.query(
        `SELECT id, customer_name, phone_number, visit_date, visit_time, assigned_staff_id
         FROM site_visits
         WHERE assigned_staff_id IS NOT NULL
           AND UPPER(COALESCE(status, 'PENDING')) IN ('PENDING', 'SCHEDULED', 'APPROVED')
           AND (DATE(visit_date) < ? OR (DATE(visit_date) = ? AND visit_time IS NOT NULL AND LEFT(visit_time, 5) < ?))
         LIMIT 100`,
        [todayIst, todayIst, nowTimeIst]
      );
      for (const sv of svRows) {
        await sendWebPushToUserIds(
          [sv.assigned_staff_id],
          ({ role }) => ({
            title: 'Site visit overdue',
            body: `${sv.customer_name || sv.phone_number || 'Customer'} (${sv.visit_date || ''})`.slice(0, 180),
            tag: `sv-${sv.id}`,
            url: buildCrmUrl(role, 'sitevisits'),
            contact: sv.phone_number || '',
          }),
          { eventKey: `sv_overdue:${sv.id}` }
        );
      }
    } catch (_) {}

    // 3. Task due morning (09:00 IST onwards on due_date)
    if (istHour >= 9) {
      try {
        const [tRows] = await pool.query(
          `SELECT id, title, employee_id, due_date
           FROM tasks
           WHERE status IN ('Pending', 'Ongoing')
             AND due_date = ?
             AND employee_id IS NOT NULL
           LIMIT 100`,
          [todayIst]
        );
        for (const t of tRows) {
          await sendWebPushToUserIds(
            [t.employee_id],
            ({ role }) => ({
              title: 'Task due today',
              body: String(t.title || 'Task').slice(0, 180),
              tag: `task-due-${t.id}-${todayIst}`,
              url: buildCrmUrl(role, 'tasks'),
              contact: '',
            }),
            { eventKey: `task_due:${t.id}:${todayIst}` }
          );
        }
      } catch (_) {}
    }
  } catch (err) {
    console.error('[WebPushCron] Error:', err.message);
  }
}

function initWebPushCron() {
  setTimeout(() => { runTimedNotificationChecks(); }, 20 * 1000);
  setInterval(() => { runTimedNotificationChecks(); }, 60 * 1000);
}

module.exports = {
  ensurePushTables,
  registerPushToken,
  unregisterPushToken,
  deleteTokensForUser,
  sendWebPushToUserIds,
  buildCrmUrl,
  initWebPushCron,
};
