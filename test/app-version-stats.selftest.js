/* ทดสอบ app-version-stats.js กับ MySQL/MariaDB สำหรับทดสอบ : npm run test:app-version-stats
 *
 *   TEST_DB_HOST TEST_DB_PORT TEST_DB_NAME TEST_DB_USER TEST_DB_PASSWORD   (ชื่อ database ต้องมีคำว่า test : ตารางถูก drop ทุกครั้ง)
 *   APP_VERSION_STATS_SQL   path ของ app_version_stats.sql (ค่าเริ่มต้น ../../appcode/mymoph-api/docs/app_version_stats.sql)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createAppVersionStats } = require('../app-version-stats');

const dbName = process.env.TEST_DB_NAME || '';
if (!/test/i.test(dbName)) {
  console.error('ตั้ง TEST_DB_NAME เป็น database สำหรับทดสอบ (ชื่อต้องมีคำว่า test) — ตาราง devices / app_version_stats จะถูก drop');
  process.exit(1);
}
const db = require('knex')({
  client: 'mysql',
  connection: {
    host: process.env.TEST_DB_HOST || '127.0.0.1',
    port: +(process.env.TEST_DB_PORT || 3306),
    database: dbName,
    user: process.env.TEST_DB_USER,
    password: process.env.TEST_DB_PASSWORD,
    multipleStatements: true,
  },
});
const sqlFile = process.env.APP_VERSION_STATS_SQL || path.join(__dirname, '../../../appcode/mymoph-api/docs/app_version_stats.sql');

let n = 0;
const device = (os, version, daysAgo, extra) => {
  n++;
  return db('devices').insert(Object.assign({
    device_id: `d${n}`, cid: `c${n}`, os, app_version: version, service: 'GMS', status: 'ONLINE',
    last_login: db.raw('NOW() - INTERVAL ? DAY', [daysAgo]),
  }, extra || {}));
};
const stats = async () => {
  const rows = await db('app_version_stats').select('platform', 'app_version', 'users_today', 'users_7d', 'users_30d');
  return Object.fromEntries(rows.map((r) => [`${r.platform} ${r.app_version}`, [r.users_today, r.users_7d, r.users_30d]]));
};

const run = async () => {
  const logs = [];
  const waits = [];
  const job = createAppVersionStats({ db, log: (event, data) => logs.push([event, data]), sleep: async (ms) => { waits.push(ms); } });

  await db.raw('DROP TABLE IF EXISTS app_version_stats; DROP TABLE IF EXISTS devices;');
  await db.raw(`CREATE TABLE devices (device_id VARCHAR(50), cid VARCHAR(13), os VARCHAR(20) NULL, app_version VARCHAR(50) NULL,
    service VARCHAR(10) NULL, status VARCHAR(10), last_login DATETIME, PRIMARY KEY (device_id, cid)) DEFAULT CHARSET = utf8mb4`);
  await device('iOS', '2.0.2', 0);

  // ยังไม่สร้างตาราง : ไม่ล้ม ไม่ลองซ้ำ
  assert.deepStrictEqual(await job.runOnce(), { failed: 'ER_NO_SUCH_TABLE' });
  assert.strictEqual(waits.length, 0);

  await db.raw(fs.readFileSync(sqlFile, 'utf8'));
  await device('iOS', '2.0.2', 3);
  await device('iPadOS', '2.0.2', 20);
  await device('iOS', '2.0.2', 40); // เกิน 30 วัน
  await device('iOS', '2.0.2', 0, { status: 'OFFLINE' });
  await device('Android', '2.0.2', 0);
  await device('Android', '2.0.2', 0, { cid: 'same' });
  await device('Android', '2.0.2', 0, { cid: 'same' }); // คนเดียวสองเครื่อง = 1 คน
  await device('Android', '2.0.2', 0, { service: 'HMS' });
  await device('Android', null, 0);
  await device('Android', 'Unknown', 0);
  await device('Android', '', 0, { service: null });
  await device('Android', '1.2.3.4.5.6.7.8.9.10.11.12', 0);
  await device(null, '2.0.2', 0, { service: null });
  const first = await job.runOnce();
  const expected = {
    'ios 2.0.2': [1, 2, 3],
    'android 2.0.2': [2, 2, 2],
    'android unknown': [4, 4, 4],
    'huawei 2.0.2': [1, 1, 1],
    'other 2.0.2': [1, 1, 1],
  };
  assert.deepStrictEqual(await stats(), expected);
  assert.strictEqual(first.rows, 5);
  assert.strictEqual(first.users30d, 11);
  const [[clock]] = await db.raw("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today, (SELECT COUNT(*) FROM app_version_stats WHERE stat_date = CURDATE() AND ABS(TIMESTAMPDIFF(SECOND, captured_at, NOW())) < 60) AS fresh");
  assert.strictEqual(first.date, clock.today);
  assert.strictEqual(clock.fresh, 5);

  // รันซ้ำวันเดิม : แทนที่ทั้งชุด (เวอร์ชันที่ไม่มีคนใช้แล้วหายไป) ; วันอื่นไม่ถูกแตะ
  await db.raw("INSERT INTO app_version_stats VALUES (CURDATE() - INTERVAL 1 DAY, 'ios', '1.0.0', 9, 9, 9, NOW())");
  await db('devices').where('os', 'iPadOS').del();
  await db('devices').whereNull('os').update({ os: 'Android', app_version: '2.1.0' });
  await job.runOnce();
  const again = Object.assign({}, expected, { 'ios 2.0.2': [1, 2, 2], 'android 2.1.0': [1, 1, 1], 'ios 1.0.0': [9, 9, 9] });
  delete again['other 2.0.2'];
  assert.deepStrictEqual(await stats(), again);

  // เขียนไม่สำเร็จ : ยอดเดิมยังอยู่ (transaction) และลองใหม่ครบ 3 ครั้ง
  await db.raw("CREATE TRIGGER app_version_stats_fail BEFORE INSERT ON app_version_stats FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'selftest'");
  logs.length = 0;
  assert.ok((await job.runOnce()).failed);
  assert.deepStrictEqual(waits, [60000, 60000]);
  assert.strictEqual(logs.filter((l) => l[0] === 'APP_VERSION_STATS_FAIL').length, 3);
  assert.deepStrictEqual(await stats(), again);
  await db.raw('DROP TRIGGER app_version_stats_fail');

  // devices ว่าง : ไม่ลบยอดเดิม
  await db('devices').del();
  assert.deepStrictEqual(await job.runOnce(), { rows: 0 });
  assert.deepStrictEqual(await stats(), again);

  // ตัวอย่าง query ในไฟล์ SQL รันได้จริง
  const examples = fs.readFileSync(sqlFile, 'utf8').split('ตัวอย่างการดูสถิติ')[1].split('\n')
    .filter((l) => /^--   /.test(l)).map((l) => l.slice(5)).join('\n').split(';').filter((q) => q.trim());
  assert.strictEqual(examples.length, 2);
  for (const q of examples) assert.ok((await db.raw(q))[0].length > 0);

  console.log('app-version-stats selftest : ผ่านทั้งหมด');
};

run().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => db.destroy());
