/**
 * Settings, Automations, and the tasks on Today.
 *
 *   GET   /v1/member-automations/settings/:school
 *   PATCH /v1/member-automations/settings/:school            only the owner
 *   GET   /v1/member-automations/words/:school/:message      as the family sees it
 *   GET   /v1/member-automations/preview/:school[?since=90]  who gets what in the next 14 days, and why
 *   POST  /v1/member-automations/pause | gear                { memberId, on }
 *   GET   /v1/member-automations/tasks[?locationId=]
 *   POST  /v1/member-automations/tasks/:id                   { action }
 *
 * Reading, pausing, and the tasks are for the owner, ops, and the lead of that school.
 */
import { phone10 } from './ads-leads.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { addDays } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { schoolsFor } from './first-class-desk.ts';
import { firstClassEmailFooter } from './first-class-messages.ts';
import { isFirstClassSchool, type FirstClassSchool } from './first-class-titles.ts';
import { featureOn } from './feature-flags.ts';
import { answersReady } from './member-answers.ts';
import { ANSWER_NAMES, GROUPS, GROUP_NAMES, htmlPage, MESSAGES, messageOf, samplesOf, wordsMark, type Answer, type Group } from './member-automation-words.ts';
import {
  afterHours, byText, factsFor, factsNow, firstDay, heardToday, holdOn, loadGearItem, loadPrices, loadPrograms, loadSells, loadStudents, loadSwitches, offered, PAUSED, pickFor, planFor, senderProblem, shortDay, startsOf, STOP_WORDS, TASK_MESSAGE, textsReady,
  type Due, type MemberAutomationEnv, type SchoolSwitches, type Starts, type Student,
} from './member-automations.ts';
import { emailChannelEnabled } from './outbound.ts';
import { deliveryRestricted } from './parked-access.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { canDiscount, platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

type Row = Record<string, any>;
type Input = { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Row; pool: SqlPool; env: MemberAutomationEnv; now?: Date };

export const isMemberAutomationPath = (parts: string[]) => parts[0] === 'v1' && parts[1] === 'member-automations';

/** The owner, ops, and school leads. */
const leads = (actor: Actor) => canDiscount(platformRoleOf(actor));
function leadAt(actor: Actor | null, locationId: string): FirstClassSchool {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!isFirstClassSchool(locationId) || !canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  if (!leads(actor)) throw new CrmError(403, 'forbidden', 'A school lead or the owner sees this.');
  return locationId;
}

async function switchesOf(db: Sql, school: string): Promise<SchoolSwitches> {
  let all: SchoolSwitches[];
  try { all = await loadSwitches(db); } catch (err) {
    if ((err as { code?: string }).code === '42P01') throw new CrmError(503, 'not_ready', 'Automatic messages are not set up in the database yet.');
    throw err;
  }
  const one = all.find(row => row.school === school);
  if (!one) throw new CrmError(404, 'not_found', 'Not found.');
  return one;
}

async function readSettings(pool: Sql, actor: Actor, env: MemberAutomationEnv, school: FirstClassSchool): Promise<Row> {
  const one = await switchesOf(pool, school);
  const flag = await featureOn(pool, 'member_automations');
  const prices = await loadPrices(pool, school);
  const sells = await loadSells(pool, school);
  return {
    locationId: school, version: Number(one.row.version), canChange: isOwnerActor(actor),
    master: { on: flag && !!one.masterAt, at: flag ? one.masterAt : null },
    on: !!one.onAt, onAt: one.onAt, onBy: one.row.on_by || '',
    gymdeskOff: one.gymdeskOffAt ? { at: one.gymdeskOffAt, by: one.row.gymdesk_off_by || '' } : null,
    sender: senderProblem(env, school),
    sending: { email: emailChannelEnabled(env) && env.AUTOMATION_DELIVERY_ENABLED === '1', text: textsReady(env, school), test: deliveryRestricted(env), answers: answersReady(env) },
    noPrice: !prices('standard') && !prices({ category: 'standard', family: 'standard:3x' }),
    noGear: !await loadGearItem(pool),
    groups: GROUPS.map(key => {
      const set = one.groups[key];
      const on = set?.on === true;
      return { key, name: GROUP_NAMES[key], on, at: on ? set?.at : null, by: on ? set?.by || '' : '', changed: on && set?.words !== wordsMark(key), messages: MESSAGES.filter(def => def.group === key).map(def => ({ key: def.key, name: def.name, when: def.when, off: !offered(def.key, { school, sells }) })) };
    }),
  };
}

/**
 * PATCH body: { version, master?, on?, gymdeskOff?, groups?: { checkins: true }, read? }.
 * A group turns on only with `read: true`: the owner read these exact words. Reading them again
 * after the words changed keeps the old start day, so nobody on the way is dropped.
 */
async function saveSettings(pool: SqlPool, actor: Actor, env: MemberAutomationEnv, school: FirstClassSchool, body: Row, now: Date): Promise<Row> {
  if (!isOwnerActor(actor)) throw new CrmError(403, 'forbidden', 'Only the owner changes this.');
  const by = actor.email || 'owner';
  const picked: Partial<Record<Group, boolean>> = {};
  for (const [key, value] of Object.entries(body.groups && typeof body.groups === 'object' ? body.groups as Row : {})) {
    if (!(GROUPS as readonly string[]).includes(key) || typeof value !== 'boolean') throw new CrmError(400, 'bad_group', 'That group is not on the list.');
    if (value && body.read !== true) throw new CrmError(409, 'not_read', 'Read the words first.');
    picked[key as Group] = value;
  }
  await withTx(pool, async db => {
    // The master switch is one for all four schools, so every row is held while it changes.
    await db.query(`select 1 from member_automation_settings order by location_id for update`);
    const before = await switchesOf(db, school);
    if (Number(body.version) !== Number(before.row.version)) throw new CrmError(409, 'changed', 'Somebody else changed this. Check it and try again.');
    const wasMaster = await featureOn(db, 'member_automations') && !!before.masterAt;
    const master = typeof body.master === 'boolean' ? body.master : wasMaster;
    if (master !== wasMaster) {
      await db.query(`update crm_feature_flags set enabled = $1 where key = 'member_automations'`, [master]);
      await db.query(`update member_automation_settings set master_at = $1::timestamptz, version = version + 1`, [master ? now.toISOString() : null]);
    }
    const off = typeof body.gymdeskOff === 'boolean' ? body.gymdeskOff : !!before.gymdeskOffAt;
    const on = typeof body.on === 'boolean' ? body.on : !!before.onAt;
    if (on && !off) throw new CrmError(409, 'gymdesk_on', before.onAt ? 'Turn this school off first.' : 'GymDesk still sends its own messages. Turn them off for this school first, and check the box.');
    if (on && !before.onAt && senderProblem(env, school)) throw new CrmError(409, 'no_sender', senderProblem(env, school));
    const groups = { ...before.groups };
    for (const [key, value] of Object.entries(picked) as Array<[Group, boolean]>) {
      const old = groups[key];
      groups[key] = value ? { on: true, at: old?.on && old.at ? old.at : now.toISOString(), by, words: wordsMark(key) } : { on: false };
    }
    await db.query(
      `update member_automation_settings set groups = $2::jsonb,
              on_by = case when not $3 then null when on_at is null then $5 else on_by end, on_at = case when $3 then coalesce(on_at, $6::timestamptz) end,
              gymdesk_off_by = case when $4 then coalesce(gymdesk_off_by, $5) end, gymdesk_off_at = case when $4 then coalesce(gymdesk_off_at, $6::timestamptz) end,
              version = version + 1, updated_by = $5, updated_at = now() where location_id = $1`,
      [school, JSON.stringify(groups), on, off, by, now.toISOString()],
    );
    const said = (all: boolean, here: boolean, list: SchoolSwitches['groups'], shut: boolean) =>
      ({ 'Automatic messages, all schools': all, 'Automatic messages here': here, ...Object.fromEntries(GROUPS.map(key => [GROUP_NAMES[key], list[key]?.on === true])), 'Turned off in GymDesk': shut });
    await recordSettingsChange(db, { locationId: school, section: 'automations', before: said(wasMaster, !!before.onAt, before.groups, !!before.gymdeskOffAt), after: said(master, on, groups, off), by });
  });
  return readSettings(pool, actor, env, school);
}

async function words(pool: Sql, env: MemberAutomationEnv, school: FirstClassSchool, key: string): Promise<Row> {
  const def = messageOf(key);
  if (!def) throw new CrmError(404, 'not_found', 'Not found.');
  if (!offered(key, { school, sells: await loadSells(pool, school) })) return { missing: 'This membership is not offered at this school, so this message never goes out here.', samples: [] };
  const look = await loadPrices(pool, school);
  const prices = look('standard') || look({ category: 'standard', family: 'standard:3x' });
  if (key === 'plan' && !prices) return { missing: 'This school has no single price for every 4 weeks, 6 months, and a year in Settings, Memberships. Until then a person gets a task, and nothing goes to the family.', samples: [] };
  const footer = firstClassEmailFooter(env, 'dana@example.test');
  return { samples: samplesOf(def, school, { prices: prices || undefined, gear: await loadGearItem(pool), ...await loadPrograms(pool, school) }).map(({ mail, ...row }) => ({ ...row, html: mail ? htmlPage(mail, school, footer) : undefined })) };
}

/**
 * The next 14 days, one day at a time, with the same rules the sender uses. `since` pretends that
 * everything at this school had been on for that many days, so the owner can see it work before
 * turning it on. Brothers and sisters at the other schools count, because a family gets one a day.
 * Two family records with one email are one family for that rule. After the last hour of today the
 * list starts tomorrow.
 */
async function preview(pool: Sql, env: MemberAutomationEnv, school: FirstClassSchool, since: number, now: Date): Promise<Row> {
  const today = chicagoToday(now);
  const one = await switchesOf(pool, school);
  const live = await featureOn(pool, 'member_automations') ? startsOf(one) : {};
  const pretend = since > 0;
  const back = new Date(now.getTime() - since * 86_400_000);
  const starts: Starts = pretend ? Object.fromEntries(GROUPS.map(key => [key, back])) : live;
  if (!Object.keys(starts).length) return { on: false, pretend, rows: [], stopped: [], sent: await lately(pool, school) };
  const facts = await factsFor(pool, env, school, starts, today);
  const all = (await featureOn(pool, 'member_automations') ? await factsNow(pool, env, today) : new Map()).set(school, facts);
  const everybody = await loadStudents(pool, [...all.keys()], firstDay(all, today), now);
  const students = everybody.filter(row => row.school === school);
  // In the order the sender goes through them.
  const families = new Map<string, Student[]>();
  for (const row of everybody) families.set(row.familyId, [...(families.get(row.familyId) || []), row]);
  // The sender reads what the whole family got, so a planned message is written on every child.
  const plan = (due: Due, day: string) => {
    for (const one of families.get(due.student.familyId) || []) for (const copy of due.student.copies) one.sent.push({ key: due.def.key, day, status: 'sent', memberId: due.student.id, track: due.student.track, sentTo: copy.email });
  };
  const from = afterHours(now) ? 1 : 0;
  const real = new Map<Student, Student['stop']>(students.map(row => [row, row.stop]));
  if (pretend) for (const student of students) for (const due of planFor(student, today, facts)) if (due.due < today) plan(due, due.due);
  const rows: Row[] = [];
  const stopped: Row[] = [];
  for (const student of students) {
    const next = Array.from({ length: 14 }, (_, at) => planFor({ ...student, track: student.track || 'beginners' }, addDays(today, from + at), facts)[0]).find(Boolean);
    if (real.get(student) && next) stopped.push({ memberId: student.id, name: student.name, why: STOP_WORDS[real.get(student) as 'hold'], paused: PAUSED.includes(student.stop) });
    if (real.get(student)) continue;
    const held = Array.from({ length: 14 }, (_, at) => addDays(today, from + at)).find(day => holdOn(student.holds, day) && planFor(student, day, facts).length);
    const hold = held && holdOn(student.holds, held);
    if (hold) stopped.push({ memberId: student.id, name: student.name, why: `On hold from ${shortDay(hold.from)}${hold.to ? ` to ${shortDay(hold.to)}` : ''}. Nothing goes on those days`, paused: false });
  }
  for (let at = from; at < from + 14; at += 1) {
    const day = addDays(today, at);
    const got = new Set<string>();
    for (const family of families.values()) {
      const pick = pickFor(family, day, all);
      if (!pick) continue;
      const { student } = pick.dues[0];
      const text = byText(pick, env);
      if ([...student.addresses.emails, student.email.toLowerCase(), ...student.addresses.phones].some(to => got.has(to)) || (!at && await heardToday(pool, student, today))) continue;
      got.add(text ? phone10(student.phone) : student.email.toLowerCase());
      if (pick.reader.school === school) rows.push({
        day, memberId: pick.dues[0].student.id, name: pick.dues.map(due => due.student.name).join(' and '), message: pick.def.name, key: pick.def.key, group: pick.def.group,
        why: [...new Set(pick.dues.map(due => due.why))].join('. '), maybe: pick.dues[0].maybe, channel: text ? 'sms' : 'email',
      });
      for (const due of pick.dues) plan(due, day);
    }
  }
  rows.sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name));
  return { on: true, pretend, rows, stopped, sent: await lately(pool, school) };
}

async function lately(db: Sql, school: string): Promise<Row[]> {
  return (await db.query(
    `select s.message_key, s.channel, case when s.reason = 'unknown' then 'unknown' else s.status end as status, s.answer, s.answer_words, (s.created_at at time zone 'America/Chicago')::date::text as day, btrim(concat_ws(' ', m.first_name, m.last_name)) as name
       from member_automation_sends s join members m on m.id = s.member_id where s.location_id = $1 order by s.created_at desc limit 40`, [school],
  )).rows.map(row => ({ name: row.name, day: row.day, message: messageOf(row.message_key)?.name || row.message_key, channel: row.channel, status: row.status, answer: row.answer ? ANSWER_NAMES[row.answer as Answer] : '', words: row.answer_words || '' }));
}

/** One LVLUP student this person may look after. */
async function studentAt(db: Sql, actor: Actor | null, memberId: unknown): Promise<{ id: string; familyId: string; school: string; name: string }> {
  if (typeof memberId !== 'string' || !isUuid(memberId)) throw new CrmError(404, 'not_found', 'Not found.');
  const row = (await db.query(
    `select m.id::text as id, m.family_id::text as family_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name,
            coalesce((select ms.location_id from memberships ms join membership_members mm on mm.membership_id = ms.id where mm.member_id = m.id and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') order by ms.started_on desc limit 1), m.location_id) as school
       from members m where m.id = $1`, [memberId],
  )).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  leadAt(actor, row.school);
  return { id: row.id, familyId: row.family_id, school: row.school, name: row.name };
}
const audit = (db: Sql, actor: Actor, action: string, memberId: string, school: string) =>
  db.query(`insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, $2, 'member', $3, $4)`, [actor.email || null, action, memberId, school]);

async function mark(db: Sql, actor: Actor, kind: 'has_gear' | 'skip' | 'yes', memberId: string, key: string | null, on = true): Promise<void> {
  if (on) await db.query(`insert into member_automation_marks (kind, member_id, message_key, created_by) values ($1, $2, $3, $4) on conflict do nothing`, [kind, memberId, key, actor.email || null]);
  else await db.query(`update member_automation_marks set cleared_at = now(), cleared_by = $4 where kind = $1 and member_id = $2 and message_key is not distinct from $3 and cleared_at is null`, [kind, memberId, key, actor.email || null]);
}
async function pause(db: Sql, actor: Actor, familyId: string, on: boolean): Promise<void> {
  if (on) await db.query(`insert into member_automation_marks (kind, family_id, reason, created_by) values ('pause', $1, 'staff', $2) on conflict do nothing`, [familyId, actor.email || null]);
  // With no pause to end, one that is over is written. The sender looks only at replies after it.
  else await db.query(
    `with ended as (update member_automation_marks set cleared_at = now(), cleared_by = $2 where kind = 'pause' and family_id = $1 and cleared_at is null returning id)
     insert into member_automation_marks (kind, family_id, reason, created_by, cleared_at, cleared_by) select 'pause', $1, 'staff', $2, now(), $2 where not exists (select 1 from ended)`, [familyId, actor.email || null],
  );
}

/** What the buttons of a task are, besides Done. */
const BUTTONS: Record<string, Array<[string, string]>> = {
  gear: [['has_gear', 'Has gear']], tiger_leaders: [['skip', 'Not yet']], adp: [['skip', 'Not yet']], replied: [['keep_going', 'Keep going'], ['has_gear', 'Has gear, keep going']],
};
/** `paused`: this family is paused, whatever the reason. Any answer task can start them again. */
const buttonsOf = (kind: string, paused: boolean) => BUTTONS[kind] || (paused && kind.startsWith('answer_') ? [['keep_going', 'Keep going']] : []);
const IS_PAUSED = `exists (select 1 from member_automation_marks k where k.family_id = m.family_id and k.kind = 'pause' and k.cleared_at is null) as paused`;

async function listTasks(pool: Sql, actor: Actor | null, locationId: string | null): Promise<Row> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (!leads(actor)) return { tasks: [] };
  const schools = schoolsFor(actor, locationId || 'all');
  const rows = (await pool.query(
    `select t.id, t.member_id, t.location_id, t.kind, t.title, t.detail, ${IS_PAUSED}, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, (t.created_at at time zone 'America/Chicago')::date::text as day
       from member_automation_tasks t join members m on m.id = t.member_id
      where t.status = 'open' and t.kind <> 'legacy' and ($1::text[] is null or t.location_id = any($1::text[])) and t.created_at > now() - interval '30 days'
      order by (t.kind like 'answer%' or t.kind = 'replied') desc, t.created_at, t.id limit 200`, [schools],
  )).rows;
  return { tasks: rows.map(row => ({ id: row.id, memberId: row.member_id, name: row.name, locationId: row.location_id, kind: row.kind, title: row.title, detail: row.detail, day: row.day, urgent: /^answer|^replied/.test(row.kind), buttons: buttonsOf(row.kind, row.paused) })) };
}

async function closeTask(pool: SqlPool, actor: Actor | null, id: string, action: string): Promise<Row> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const row = isUuid(id) ? (await pool.query(`select t.*, m.family_id, ${IS_PAUSED} from member_automation_tasks t join members m on m.id = t.member_id where t.id = $1`, [id])).rows[0] : null;
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  leadAt(actor, row.location_id);
  if (action !== 'done' && !buttonsOf(row.kind, row.paused).some(button => button[0] === action)) throw new CrmError(400, 'bad_action', 'That is not a button of this task.');
  await withTx(pool, async db => {
    if (action === 'skip') await mark(db, actor, 'skip', row.member_id, TASK_MESSAGE[row.kind]);
    if (action === 'has_gear') await mark(db, actor, 'has_gear', row.member_id, null);
    if (action === 'keep_going' || (row.kind === 'replied' && action === 'has_gear')) await pause(db, actor, row.family_id, false);
    await db.query(`update member_automation_tasks set status = 'done', closed_at = now(), closed_by = $2 where id = $1 and status = 'open'`, [id, actor.email || null]);
    await audit(db, actor, `automation_task_${action}`, row.member_id, row.location_id);
  });
  return { ok: true };
}

export async function handleMemberAutomations(input: Input): Promise<{ status: number; body: unknown }> {
  const { method, parts, actor, body, pool, env } = input;
  const now = input.now || new Date();
  const [, , what, id, extra] = parts;
  const ok = (value: unknown) => ({ status: 200, body: value });
  if (what === 'settings' && parts.length === 4) {
    const school = leadAt(actor, id);
    if (method === 'GET') return ok(await readSettings(pool, actor!, env, school));
    if (method === 'PATCH') return ok(await saveSettings(pool, actor!, env, school, body, now));
  }
  if (method === 'GET' && what === 'words' && parts.length === 5) return ok(await words(pool, env, leadAt(actor, id), extra));
  if (method === 'GET' && what === 'preview' && parts.length === 4) {
    const since = Number(input.search.get('since') || 0);
    if (!Number.isInteger(since) || since < 0 || since > 120) throw new CrmError(400, 'bad_since', 'Pick up to 120 days.');
    return ok(await preview(pool, env, leadAt(actor, id), since, now));
  }
  if (method === 'POST' && (what === 'pause' || what === 'gear') && parts.length === 3) {
    const student = await studentAt(pool, actor, body.memberId);
    if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_value', 'Say on or off.');
    await withTx(pool, async db => {
      if (what === 'pause') await pause(db, actor!, student.familyId, body.on); else await mark(db, actor!, 'has_gear', student.id, null, body.on);
      await audit(db, actor!, `automation_${what}_${body.on ? 'on' : 'off'}`, student.id, student.school);
    });
    return ok({ ok: true });
  }
  if (what === 'tasks' && method === 'GET' && parts.length === 3) return ok(await listTasks(pool, actor, input.search.get('locationId')));
  if (what === 'tasks' && method === 'POST' && parts.length === 4) return ok(await closeTask(pool, actor, id, String(body.action || '')));
  throw new CrmError(404, 'not_found', 'Not found.');
}
