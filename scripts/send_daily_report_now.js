require('dotenv').config();
const { pool } = require('../src/config/db');
const { sendDailyMdReportEmail } = require('../src/services/dailyReportEmail.service');

async function main() {
  const args = process.argv.slice(2);
  let recipients;
  const dates = [];

  for (const a of args) {
    if (a.startsWith('--to=')) {
      const list = a
        .slice(5)
        .split(/[,;\s]+/)
        .map((x) => x.trim())
        .filter((x) => x && x.includes('@'));
      if (list.length > 0) recipients = list;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(a)) {
      dates.push(a);
    }
  }

  if (dates.length === 0) {
    dates.push(undefined);
  }

  const results = [];
  for (const d of dates) {
    const res = await sendDailyMdReportEmail({ dateYmd: d, recipients });
    results.push(res);
  }
  console.log(JSON.stringify(results, null, 2));
}

main()
  .catch((err) => {
    console.error('❌ Failed to send daily MD report:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await pool.end();
    } catch (_) {}
  });
