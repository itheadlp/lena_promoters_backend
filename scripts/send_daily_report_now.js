require('dotenv').config();
const { pool } = require('../src/config/db');
const { sendDailyMdReportEmail } = require('../src/services/dailyReportEmail.service');

async function main() {
  const dateArg = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2]) ? process.argv[2] : undefined;
  const result = await sendDailyMdReportEmail({ dateYmd: dateArg });
  console.log(JSON.stringify(result, null, 2));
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
