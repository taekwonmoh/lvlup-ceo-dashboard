// Dev seed for a LOCAL test instance. Generates a synthetic GymDesk-style member
// export and imports it through the real import path (importStaging), so families,
// members, memberships and plans are created exactly as a production migration would.
//
// NOT for production. Points only at CRM_DATABASE_URL (a local dev database).
// Run from crm/:  CRM_DATABASE_URL=postgres://you@127.0.0.1:5432/lvlup_crm_dev \
//                 node --experimental-strip-types scripts/seed-dev.mjs [memberCount]
import pg from 'pg';
import { parseStagingImport, importStaging } from '../src/import-job.ts';

const url = process.env.CRM_DATABASE_URL;
if (!url || /prod|supabase\.co|rds\.amazonaws/i.test(url)) {
  console.error('Refusing to seed: set CRM_DATABASE_URL to a LOCAL dev database.');
  process.exit(1);
}
const TARGET = Math.max(4, Number(process.argv[2] || 60));

const SCHOOLS = [
  { loc: 'Waunakee', w: 4, brand: 'lvlup' },
  { loc: 'Verona', w: 3, brand: 'lvlup' },
  { loc: 'East Madison', w: 2, brand: 'lvlup' },
  { loc: 'DeForest', w: 2, brand: 'lvlup' },
  { loc: 'Go Ninja Waunakee', w: 2, brand: 'goninja' },
  { loc: 'Go Ninja Verona', w: 1, brand: 'goninja' },
];
const LVLUP_PLANS = [
  { plan: 'Standard', amount: 209 },
  { plan: 'Leadership', amount: 299 },
  { plan: 'Mini-Tigers', amount: 119 },
];
const GONINJA_PLANS = [
  { plan: 'Movement Academy', amount: 189 },
  { plan: 'After School', amount: 349 },
];
const RANKS = ['White', 'Orange', 'Yellow', 'Camo', 'Green', 'Purple', 'Blue', 'Brown', 'Red', 'Red / Black', '1st Degree Black Belt'];
const FIRST = ['Avery', 'Blake', 'Casey', 'Drew', 'Emery', 'Finley', 'Gray', 'Hayden', 'Indy', 'Jules', 'Kai', 'Lane', 'Micah', 'Noa', 'Oakley', 'Parker', 'Quinn', 'Riley', 'Sage', 'Tatum', 'River', 'Rowan', 'Skyler', 'Sloane', 'Devon'];
const LAST = ['Sample', 'Rivera', 'Chen', 'Patel', 'Okafor', 'Nguyen', 'Brooks', 'Flores', 'Kim', 'Reyes', 'Hassan', 'Mori', 'Dubois', 'Costa', 'Ivanov', 'Adeyemi', 'Lindqvist', 'Haddad', 'Novak', 'Silva'];

let rng = 12345;
const rand = () => ((rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rand() * a.length)];
const weighted = (list) => {
  const total = list.reduce((s, x) => s + x.w, 0);
  let r = rand() * total;
  for (const x of list) { if ((r -= x.w) <= 0) return x; }
  return list[0];
};

const rows = ['member_id,first_name,last_name,status,joined,rank,email,location,plan,amount'];
let id = 10000001;
let fam = 0;
while (rows.length - 1 < TARGET) {
  fam += 1;
  const school = weighted(SCHOOLS);
  const last = pick(LAST);
  const famEmail = `${last.toLowerCase()}.${fam}@example.test`;
  const kids = 1 + (rand() < 0.35 ? 1 + (rand() < 0.3 ? 1 : 0) : 0); // ~35% have 2-3 members
  for (let k = 0; k < kids && rows.length - 1 < TARGET; k++) {
    const first = pick(FIRST);
    const roll = rand();
    const status = roll < 0.82 ? 'active' : roll < 0.92 ? 'hold' : 'inactive';
    const plan = school.brand === 'goninja' ? pick(GONINJA_PLANS) : pick(LVLUP_PLANS);
    const rank = school.brand === 'goninja' ? 'White' : pick(RANKS);
    const y = 2023 + Math.floor(rand() * 3);
    const m = String(1 + Math.floor(rand() * 12)).padStart(2, '0');
    const d = String(1 + Math.floor(rand() * 28)).padStart(2, '0');
    rows.push([String(id++), first, last, status, `${m}/${d}/${y}`, rank, famEmail, school.loc, plan.plan, plan.amount.toFixed(2)].join(','));
  }
}
const csv = rows.join('\n');

const pool = new pg.Pool({ connectionString: url });
const db = { query: (sql, params) => pool.query(sql, params) };
const parsed = parseStagingImport(csv);
const result = await importStaging(db, { members: parsed.members, profiles: [], holds: [], waivers: [] });
const n = async (t) => (await pool.query(`select count(*)::int c from ${t}`)).rows[0].c;
console.log(`Seeded from ${parsed.members.length} rows →`,
  `families=${await n('families')} members=${await n('members')} memberships=${await n('memberships')} plans=${await n('plans')}`);
console.log('matched active/hold:', result.matched ?? '(see summary)');
await pool.end();
