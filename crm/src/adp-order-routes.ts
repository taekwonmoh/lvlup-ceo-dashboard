/**
 * The staff routes of the Free ADP items card on Pro Shop, Orders.
 *
 *   GET  /v1/pro-shop/adp-orders?school=&show=     the forms, newest first
 *   POST /v1/pro-shop/adp-orders/:id/match         { memberId }
 *   POST /v1/pro-shop/adp-orders/:id/details       { uniformSize, nameOnUniform, weaponSize, adidas, sizeChecked, useForm }
 *   POST /v1/pro-shop/adp-orders/:id/approve       { approve }
 *   POST /v1/pro-shop/adp-orders/:id/fee           { note }
 *   POST /v1/pro-shop/adp-orders/:id/hold          { on, note }
 *   POST /v1/pro-shop/adp-orders/:id/order         {}
 *   POST /v1/pro-shop/adp-orders/:id/decline       { note } or { reopen: true }
 *   POST /v1/pro-shop/adp-orders/:id/hand-over     {}
 *   PUT  /v1/pro-shop/adp-orders/settings          the settings, in camel case
 *
 * Every route needs a register login. Approve, the fee, taking a hold off, Decline and Open again
 * need a school lead or an owner whose role was given. Settings need an owner or a discount manager.
 * Take back is the built route of the discount record and stays with the short list.
 *
 * A form on hold is not approved and its fee is not confirmed until a school lead takes the hold off.
 * A Tiger Leaders form of a DeForest student is never approved, confirmed or ordered: Tiger Leaders
 * is not offered at DeForest. A school lead declines it, or another student is picked.
 *
 * No route reads a price, a value or a state from the page. A write answers the fresh form.
 * Off until crm_feature_flags.adp_auto_orders and shop_discounts are both on.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import {
  adpOff, adpOn, audit, bundles, FORM_COLS, handOver, isLead, loadCtx, lockForm, lookAt, notFound, placedWords, placeItems, priceUniform, readSettings, WORDS,
  type Bundle, type Ctx, type FormRow, type ItemName, type ItemRow, type Look, type PlaceResult, type Settings,
} from './adp-orders.ts';
import { isLvlupSchool } from './class-access.ts';
import { CrmError } from './errors.ts';
import { FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertShopStaff } from './sale-returns.ts';
import { cleanReason } from './shop-discounts.ts';
import type { FamilyStudent } from './program-applications.ts';

type Answer = { status: number; body: unknown };
type Input = { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool };
/** The login, and what the two lists say about it. Asked once per request. `families` keeps the students found for an email during this request. */
type Who = { actor: Actor; boss: boolean; hand: boolean; families: Map<string, Promise<FamilyStudent[]>> };

const PRESSES = ['match', 'details', 'approve', 'fee', 'hold', 'order', 'decline', 'hand-over'];
const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];

export function isAdpOrderPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'pro-shop' || parts[2] !== 'adp-orders') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts.length === 4) return method === 'PUT' && parts[3] === 'settings';
  return parts.length === 5 && method === 'POST' && PRESSES.includes(parts[4]);
}

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
const leadOnly = () => refuse(403, 'forbidden', WORDS.leadOnly);
const placedAlready = () => refuse(409, 'already_placed', WORDS.alreadyPlaced);
const by = (who: Who) => who.actor.email || null;

/** A form shows to a login that can see its school. A form with no school shows to owners and discount managers. */
const sees = (who: Who, schoolId: string | null) => (schoolId ? canSeeLocation(who.actor, schoolId) : who.boss);

/** The current LVLUP students of the families with this email. Asked once per email in a request. */
function familyOf(db: Sql, who: Who, email: string): Promise<FamilyStudent[]> {
  let found = who.families.get(email);
  if (!found) {
    found = import('./program-applications.ts').then(file => file.familyStudents(db, email));
    who.families.set(email, found);
  }
  return found;
}

/**
 * A form nobody matched to a student yet also shows to the staff of every school where the family
 * has a student. A parent who ticked the wrong school, or has children at two schools, would else
 * leave the form where nobody can pick the student: the school on the form cannot pick a student of
 * another school, and the student's school would never see the form.
 */
async function seesForm(db: Sql, who: Who, form: FormRow, schoolId: string | null): Promise<boolean> {
  if (sees(who, schoolId)) return true;
  if (form.member_id) return false;
  return (await familyOf(db, who, form.email)).some(student => canSeeLocation(who.actor, student.locationId));
}

// ---------------------------------------------------------------------------------------------
// One form, as the page gets it
// ---------------------------------------------------------------------------------------------

const ITEM_LABEL = (item: ItemName, look: Look, row: ItemRow) => {
  if (item === 'uniform') return 'Custom uniform';
  const size = row.state === 'waiting' ? look.weapon.size : row.weapon_size || look.weapon.size;
  return size === 'youth' ? 'Dragon combat weapon, Youth' : size === 'adult' ? 'Dragon combat weapon, Adult' : 'Dragon combat weapon';
};

type Extra = {
  shelf: Map<string, number | null>;
  /** The free weapons whose catalog item comes in sizes. The shelf count is for the item, so Youth and Adult are counted together. */
  sized: Set<string>;
  suggestions: Array<{ id: string; name: string; schoolId: string }>; uniformCents: number | null;
  /** For a form with no student. 'here': this login sees it only because the family has a student at its school. 'elsewhere': the family's students are all at schools this login does not have. */
  familySchool: 'here' | 'elsewhere' | null;
};

function present(bundle: Bundle, look: Look, ctx: Ctx, who: Who, extra: Extra) {
  const { form, items, student, seconds } = bundle;
  const waiting = items.filter(row => row.state === 'waiting');
  const placed = items.filter(row => row.state === 'placed');
  const moved = items.some(row => row.state === 'placed' || row.state === 'had_before' || row.state === 'taken_back');
  const lead = isLead(who.actor, look.schoolId);
  const notOffered = look.blockers.includes('not_offered');
  const open = (row: ItemRow) => row.state === 'placed' && !!row.line_status && row.line_status !== 'picked_up' && row.line_status !== 'canceled';
  const unsettled = seconds.filter(second => !second.settled);
  const newest = unsettled[unsettled.length - 1];
  const late = seconds.filter(second => second.settled && second.settled_by === 'system:late');
  return {
    id: form.id, program: form.program, receivedOn: form.received_on, formSchoolId: form.location_id, schoolId: look.schoolId,
    applicantName: form.applicant_name, email: form.email,
    student: student ? { id: student.id, name: student.name } : null, matchedBy: form.matched_by, suggestions: student ? [] : extra.suggestions,
    familySchool: student ? null : extra.familySchool,
    uniformSize: form.uniform_size, nameOnUniform: form.name_on_uniform, weaponSize: look.weapon.size, weaponSizeFrom: look.weapon.from, adidas: form.adidas === true,
    approved: form.approved_on ? { by: form.approved_by, on: form.approved_on } : null,
    hold: form.hold_on ? { by: form.hold_by, on: form.hold_on, note: form.hold_note || '' } : null,
    fee: look.fee, feeNote: form.fee_note || '',
    twoForms: newest ? { receivedOn: newest.received_on, uniformSize: newest.uniform_size, nameOnUniform: newest.name_on_uniform, weaponSize: newest.weapon_size_form } : null,
    sentTwice: seconds.some(second => second.settled && second.settled_by === 'system:same'),
    secondFormOn: late.length ? late[late.length - 1].received_on : null,
    leftProgram: !!student && !student.onProgram && items.some(row => row.state === 'placed' && row.line_status !== 'picked_up'),
    headline: look.headline, blockers: look.blockers, checkSize: look.stale, notOffered,
    items: items.map(row => ({
      item: row.item, state: row.state, label: ITEM_LABEL(row.item, look, row),
      // The value on the day it was placed, else today's price. Worked out here, never read from a page.
      valueCents: row.list_cents != null ? Number(row.list_cents) : row.item === 'uniform' ? look.uniform?.priceCents ?? extra.uniformCents : look.weapon.item?.priceCents ?? null,
      problem: row.state === 'waiting' ? row.problem : null, note: row.note || '', closedBy: row.closed_by, closedOn: row.closed_on,
      saleKey: row.state === 'placed' ? row.sale_key : null,
      line: row.desk_line_id && row.line_status ? { id: row.desk_line_id, status: row.line_status } : null,
      freeOnShelf: row.item === 'weapon' && open(row) ? extra.shelf.get(row.id) ?? null : null,
      shelfAllSizes: row.item === 'weapon' && open(row) && extra.sized.has(row.id),
      mayHandOver: row.item === 'weapon' && open(row),
    })),
    may: {
      match: waiting.length > 0 && !moved,
      details: waiting.length > 0,
      // Approve is not offered on a held form or on one that is not offered. Taking an approval back is.
      approve: lead && !!student && waiting.length > 0 && (form.approved_on ? !placed.length : !form.hold_on && !notOffered),
      fee: lead && !!student && waiting.length > 0 && look.fee === 'unknown' && !form.hold_on && !notOffered,
      hold: waiting.length > 0 && !form.hold_on,
      holdOff: lead && !!form.hold_on,
      order: waiting.length > 0 && !look.form.length && (look.ready.uniform || look.ready.weapon),
      decline: lead && waiting.length > 0,
      reopen: lead && items.some(row => row.state === 'declined'),
      takeBack: who.hand && placed.length > 0,
    },
  };
}

/**
 * The pieces of each open free weapon that are free on its school's shelf. Null for an item nobody counts.
 * `sized`: the weapons whose catalog item comes in more than one size. The shelf is counted for the item,
 * not for each size, so the card says the count is for every size together.
 */
async function shelfOf(db: Sql, all: Bundle[]): Promise<{ shelf: Map<string, number | null>; sized: Set<string> }> {
  const out = new Map<string, number | null>();
  const sized = new Set<string>();
  const rows = all.flatMap(bundle => bundle.items).filter(row => row.item === 'weapon' && row.state === 'placed' && row.line_item_id && row.line_location
    && row.line_status !== 'picked_up' && row.line_status !== 'canceled');
  if (!rows.length) return { shelf: out, sized };
  const many = new Set((await db.query(
    `select id::text as id from pro_shop_items where id = any($1::uuid[]) and jsonb_typeof(variants) = 'array' and jsonb_array_length(variants) > 1 ${FRESH}`,
    [[...new Set(rows.map(row => row.line_item_id!))]])).rows.map(row => String(row.id)));
  const { freeAt } = await import('./pos-fulfillment.ts');
  const asked = new Map<string, number | null>();
  for (const row of rows) {
    const key = `${row.line_item_id}:${row.line_location}`;
    if (!asked.has(key)) asked.set(key, await freeAt(db, row.line_item_id!, row.line_location!));
    const free = asked.get(key)!;
    const own = row.line_status === 'received' || row.line_status === 'ready_for_pickup' ? Number(row.line_added) || 0 : 0;
    out.set(row.id, free == null ? null : free + own);
    if (many.has(row.line_item_id!)) sized.add(row.id);
  }
  return { shelf: out, sized };
}

async function suggest(db: Sql, who: Who, form: FormRow, schoolId: string | null): Promise<Pick<Extra, 'suggestions' | 'familySchool'>> {
  if (form.member_id) return { suggestions: [], familySchool: null };
  const all = await familyOf(db, who, form.email);
  const mine = all.filter(student => canSeeLocation(who.actor, student.locationId));
  return {
    suggestions: mine.slice(0, 12).map(student => ({ id: student.id, name: student.name, schoolId: student.locationId })),
    familySchool: mine.length ? (sees(who, schoolId) ? null : 'here') : all.length ? 'elsewhere' : null,
  };
}

function baseUniformCents(ctx: Ctx): number | null {
  try { return priceUniform(ctx.prices, ctx.settings, ctx.sizes[0] || '', '').priceCents; } catch { return null; }
}

/** The fresh form after a press. 404 when this login may not see it. */
async function freshForm(pool: SqlPool, who: Who, id: string) {
  const form = isUuid(id) ? (await pool.query(`select ${FORM_COLS} from program_applications a where a.id = $1 and a.same_as is null ${FRESH}`, [id])).rows[0] as FormRow | undefined : undefined;
  if (!form) throw notFound();
  const ctx = await loadCtx(pool);
  const bundle = (await bundles(pool, [form], ctx))[0];
  const look = lookAt(bundle, ctx);
  if (!await seesForm(pool, who, form, look.schoolId)) throw notFound();
  return present(bundle, look, ctx, who, { ...(await shelfOf(pool, [bundle])), ...(await suggest(pool, who, form, look.schoolId)), uniformCents: baseUniformCents(ctx) });
}

// ---------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------

/** How many forms with no student from other schools one list looks through. */
const OTHER_SCHOOL_LIMIT = 40;

const OPEN_SQL = `exists (select 1 from adp_free_items i left join pro_shop_desk_lines l on l.id = i.desk_line_id
  where i.application_id = a.id and (i.state = 'waiting' or (i.state = 'placed' and l.id is not null and l.status <> 'picked_up')))`;

async function weaponChoices(db: Sql, ctx: Ctx): Promise<Array<{ itemId: string; variant: string; label: string }>> {
  const rule = ctx.rules.weapon;
  const ids = [...new Set((rule?.targets || []).flatMap(target => ((target.target === 'item' || target.target === 'variant') && target.itemId ? [target.itemId] : [])))];
  if (!rule || !ids.length) return [];
  const rows = (await db.query(`select id::text as id, name, variants from pro_shop_items where id = any($1::uuid[]) and active order by name, id`, [ids])).rows;
  const out: Array<{ itemId: string; variant: string; label: string }> = [];
  for (const row of rows) {
    const sizes = Array.isArray(row.variants) ? row.variants.map((one: unknown) => (one && typeof one === 'object' ? String((one as Record<string, unknown>).label ?? '') : String(one))).filter(Boolean) : [];
    for (const target of rule.targets.filter(one => one.itemId === String(row.id))) {
      const variants = target.target === 'variant' ? [String(target.variant || '')] : sizes.length ? sizes : [''];
      for (const variant of variants) {
        if (!out.some(one => one.itemId === String(row.id) && one.variant === variant)) out.push({ itemId: String(row.id), variant, label: variant ? `${row.name}, ${variant}` : String(row.name) });
      }
    }
  }
  return out.slice(0, 60);
}

function settingsOut(ctx: Ctx, settings: Settings) {
  const named = (size: 'youth' | 'adult') => {
    const weapon = ctx.weapons[size];
    const itemId = size === 'youth' ? settings.weaponYouthItemId : settings.weaponAdultItemId;
    return itemId ? { itemId, variant: size === 'youth' ? settings.weaponYouthVariant : settings.weaponAdultVariant, name: weapon?.name || '', ready: weapon?.usable === true } : null;
  };
  return {
    autoPlace: settings.autoPlace, staleAfterDays: settings.staleAfterDays, adidasExtraCents: settings.adidasExtraCents,
    uniformSizes: ctx.sizes, uniformSizesExtra: settings.uniformSizesExtra, weaponYouth: named('youth'), weaponAdult: named('adult'),
  };
}

async function list(pool: SqlPool, who: Who, search: URLSearchParams): Promise<Answer> {
  const asked = search.get('school') || 'all';
  const show = search.get('show') === 'done' ? 'done' : 'open';
  const mine = SCHOOLS.filter(id => canSeeLocation(who.actor, id));
  if (asked !== 'all' && !mine.includes(asked)) throw refuse(403, 'forbidden', 'That school is outside your access.');
  const schools = asked === 'all' ? mine : [asked];
  const ctx = await loadCtx(pool);
  const rows = (await pool.query(
    `select ${FORM_COLS} from program_applications a left join members m on m.id = a.member_id
      where a.same_as is null
        and (coalesce(m.location_id, a.location_id) = any($1::text[]) or ($2::boolean and coalesce(m.location_id, a.location_id) is null))
        and (${OPEN_SQL}) = $3::boolean ${FRESH}
      order by a.received_at desc, a.id limit 101`, [schools, asked === 'all' && who.boss, show === 'open'])).rows as FormRow[];
  // Forms with no student that came for another school, or for none. Each shows here too when the family
  // has a student at one of these schools (seesForm). They come after the list above, newest first.
  const shown = rows.slice(0, 100);
  const others = (await pool.query(
    `select ${FORM_COLS} from program_applications a
      where a.same_as is null and a.member_id is null and (a.location_id is null or not (a.location_id = any($1::text[])))
        and (${OPEN_SQL}) = $2::boolean ${FRESH}
      order by a.received_at desc, a.id limit ${OTHER_SCHOOL_LIMIT}`, [schools, show === 'open'])).rows as FormRow[];
  for (const form of others) {
    if (shown.length >= 100) break;
    if (shown.some(one => one.id === form.id)) continue;
    if ((await familyOf(pool, who, form.email)).some(student => schools.includes(student.locationId))) shown.push(form);
  }
  const all = await bundles(pool, shown, ctx);
  const shelf = await shelfOf(pool, all);
  const uniformCents = baseUniformCents(ctx);
  const applications = [];
  for (const bundle of all) {
    const look = lookAt(bundle, ctx);
    applications.push(present(bundle, look, ctx, who, { ...shelf, ...(await suggest(pool, who, bundle.form, look.schoolId)), uniformCents }));
  }
  return {
    status: 200,
    body: {
      on: true, may: { settings: who.boss, noSchool: who.boss },
      settings: { ...settingsOut(ctx, ctx.settings), ...(who.boss ? { weaponChoices: await weaponChoices(pool, ctx) } : {}) },
      applications, more: rows.length > 100,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The presses
// ---------------------------------------------------------------------------------------------

type Open = NonNullable<Awaited<ReturnType<typeof lockForm>>>;

/** The form under its lock, for a login that may see it. */
async function openFor(client: Sql, who: Who, id: string): Promise<Open> {
  const open = await lockForm(client, id);
  if (!open || !await seesForm(client, who, open.bundle.form, open.look.schoolId)) throw notFound();
  return open;
}
const waits = (open: Open, item?: ItemName) => open.bundle.items.some(row => row.state === 'waiting' && (!item || row.item === item));
const touch = (client: Sql, id: string, sets: string, params: unknown[]) =>
  client.query(`update program_applications set ${sets}, updated_at = now() where id = $1`, [id, ...params]);

async function match(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  const memberId = String(body.memberId || '').toLowerCase();
  const member = isUuid(memberId) ? (await pool.query(`select id::text as id, location_id from members where id = $1 ${FRESH}`, [memberId])).rows[0] : null;
  // A Go Ninja student, and a student at a school this login does not have, is never picked.
  if (!member || !isLvlupSchool(String(member.location_id || '')) || !canSeeLocation(who.actor, String(member.location_id))) throw refuse(400, 'bad_student', WORDS.badStudent);
  await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    const { form, items } = open.bundle;
    if (!waits(open) || items.some(row => row.state === 'placed' || row.state === 'had_before' || row.state === 'taken_back')) throw placedAlready();
    await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`adp-items:${memberId}`]);
    // An approval and a fee note were about the student of before.
    const other = !!form.member_id && form.member_id !== memberId;
    await touch(client, id, `member_id = $2, matched_by = 'staff', matched_by_email = $3, matched_at = now()${other
      ? ', approved_at = null, approved_by = null, fee_confirmed_at = null, fee_confirmed_by = null, fee_note = null' : ''}`, [memberId, by(who)]);
    await audit(client, by(who), id, String(member.location_id), 'matched', { by: 'staff' });
  });
  return 'Saved.';
}

async function details(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    const { seconds } = open.bundle;
    const changed: string[] = [];
    if (body.useForm != null) {
      const unsettled = seconds.filter(second => !second.settled);
      const newer = unsettled[unsettled.length - 1];
      if ((body.useForm !== 'first' && body.useForm !== 'newer') || !newer) throw refuse(400, 'bad_choice', 'Pick one of the two forms. Nothing was changed.');
      if (body.useForm === 'newer') {
        await touch(client, id, 'uniform_size = $2, name_on_uniform = $3, weapon_size_form = $4, size_checked_at = now(), size_checked_by = $5',
          [newer.uniform_size, newer.name_on_uniform, newer.weapon_size_form, by(who)]);
      }
      await client.query(`update program_applications set settled_at = now(), settled_by = $2, updated_at = now() where same_as = $1 and settled_at is null`, [id, by(who)]);
      changed.push(body.useForm === 'newer' ? 'use_newer' : 'use_first');
    }
    if (body.uniformSize != null) {
      const size = String(body.uniformSize);
      if (!open.ctx.sizes.includes(size)) throw refuse(400, 'bad_size', WORDS.badSize);
      if (!waits(open, 'uniform')) throw placedAlready();
      await touch(client, id, 'uniform_size = $2, size_checked_at = now(), size_checked_by = $3', [size, by(who)]);
      changed.push('uniform_size');
    }
    if (body.nameOnUniform != null) {
      if (!waits(open, 'uniform')) throw placedAlready();
      // The same checks as a custom uniform name: no links, no card numbers, at most 60.
      const name = priceUniform(open.ctx.prices, open.ctx.settings, open.ctx.sizes[0] || '', String(body.nameOnUniform)).choices.name || '';
      await touch(client, id, 'name_on_uniform = $2', [name]);
      changed.push('name');
    }
    if (body.weaponSize != null) {
      const size = String(body.weaponSize);
      if (size !== '' && size !== 'youth' && size !== 'adult') throw refuse(400, 'bad_size', WORDS.badSize);
      if (!waits(open, 'weapon')) throw placedAlready();
      // Staff picked it. Empty goes back to the birth date on file, then the form.
      await client.query(
        `update adp_free_items set weapon_size = $2, weapon_size_from = case when $2::text is null then null else 'staff' end where application_id = $1 and item = 'weapon' and state = 'waiting'`, [id, size || null]);
      changed.push('weapon_size');
    }
    if (body.adidas != null) {
      if (typeof body.adidas !== 'boolean') throw refuse(400, 'bad_choice', 'Tick the box or leave it empty. Nothing was changed.');
      if (!waits(open, 'uniform')) throw placedAlready();
      await touch(client, id, 'adidas = $2', [body.adidas]);
      changed.push('adidas');
    }
    if (body.sizeChecked === true) {
      await touch(client, id, 'size_checked_at = now(), size_checked_by = $2', [by(who)]);
      changed.push('size_checked');
    }
    if (!changed.length) throw refuse(400, 'nothing_to_save', 'Nothing was changed.');
    await audit(client, by(who), id, open.look.schoolId, 'details', { changed });
  });
  return 'Saved.';
}

/** After an Approve or a fee tap: place what is cleared, when the settings say so. */
async function placeAfter(pool: SqlPool, who: Who, id: string, word: string): Promise<string> {
  const settings = await readSettings(pool);
  const out: PlaceResult | null = settings.autoPlace ? await placeItems(pool, id, by(who)) : null;
  if (out?.placed.length === 2) return `${word} Both items are on Orders.`;
  if (out?.placed.length === 1) return `${word} ${placedWords(out)}`;
  // An item the student already had says so. Then the line that says why the rest still waits.
  const had = [...new Set((out?.hadBefore || []).map(one => one.note))];
  const fresh = await freshForm(pool, who, id);
  return [word, ...had, fresh.headline].filter(Boolean).join(' ');
}

async function approve(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  if (body.approve !== true && body.approve !== false) throw refuse(400, 'bad_choice', 'Approve it or take the approval back. Nothing was changed.');
  await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    if (!isLead(who.actor, open.look.schoolId)) throw leadOnly();
    if (!open.bundle.student) throw refuse(400, 'bad_student', WORDS.badStudent);
    if (!waits(open)) throw placedAlready();
    if (body.approve === true) {
      if (open.bundle.form.approved_on) return;
      // Nothing is ever ordered for this form, so it is not approved either.
      if (open.look.blockers.includes('not_offered')) throw refuse(409, 'not_offered', WORDS.notOfferedPress);
      // A hold comes off first. An approval on a held form would read as if the hold did not matter.
      if (open.bundle.form.hold_on) throw refuse(409, 'on_hold', WORDS.onHoldPress);
      await touch(client, id, 'approved_at = now(), approved_by = $2', [by(who)]);
      await audit(client, by(who), id, open.look.schoolId, 'approved');
      return;
    }
    // Taken back only while every item still waits.
    if (open.bundle.items.some(row => row.state === 'placed')) throw placedAlready();
    if (!open.bundle.form.approved_on) return;
    await touch(client, id, 'approved_at = null, approved_by = null', []);
    await audit(client, by(who), id, open.look.schoolId, 'approval_back');
  });
  return body.approve === true ? await placeAfter(pool, who, id, 'Approved.') : 'Approval taken back.';
}

async function fee(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  const note = cleanReason(body.note);
  const saved = await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    if (!isLead(who.actor, open.look.schoolId)) throw leadOnly();
    if (!open.bundle.student) throw refuse(400, 'bad_student', WORDS.badStudent);
    if (open.look.blockers.includes('not_offered')) throw refuse(409, 'not_offered', WORDS.notOfferedPress);
    if (open.bundle.form.hold_on) throw refuse(409, 'on_hold', WORDS.onHoldPress);
    // What is on the student's profile wins. A typed note never closes an open fee.
    if (open.bundle.student.fee === 'open') throw refuse(409, 'fee_open', WORDS.feeOpen);
    if (open.bundle.student.fee === 'settled') return false;
    if (!note) throw refuse(400, 'bad_note', WORDS.badNote);
    if (!waits(open)) throw placedAlready();
    await touch(client, id, 'fee_confirmed_at = now(), fee_confirmed_by = $2, fee_note = $3', [by(who), note]);
    await audit(client, by(who), id, open.look.schoolId, 'fee_confirmed');
    return true;
  });
  return saved ? await placeAfter(pool, who, id, 'Fee confirmed.') : 'The upgrade fee is already paid. Nothing was changed.';
}

async function hold(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  if (body.on !== true && body.on !== false) throw refuse(400, 'bad_choice', 'Put it on hold or take it off. Nothing was changed.');
  const note = cleanReason(body.note);
  await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    if (body.on === true) {
      if (!note) throw refuse(400, 'bad_note', WORDS.badNote);
      if (!waits(open)) throw placedAlready();
      await touch(client, id, 'hold_at = now(), hold_by = $2, hold_note = $3', [by(who), note]);
      await audit(client, by(who), id, open.look.schoolId, 'hold_on');
      return;
    }
    if (!isLead(who.actor, open.look.schoolId)) throw leadOnly();
    if (!open.bundle.form.hold_on) return;
    await touch(client, id, 'hold_at = null, hold_by = null, hold_note = null', []);
    await audit(client, by(who), id, open.look.schoolId, 'hold_off');
  });
  return body.on === true ? 'On hold. Nothing will be ordered until a school lead takes it off.' : 'Off hold.';
}

async function order(pool: SqlPool, who: Who, id: string): Promise<string> {
  // Seen first, so a login that may not see the form reads "not found" and nothing else.
  const before = await freshForm(pool, who, id);
  if (before.hold) throw refuse(409, 'on_hold', WORDS.onHold);
  const out = await placeItems(pool, id, by(who));
  if (!out.found) throw notFound();
  if (out.nothingWaiting) throw placedAlready();
  return placedWords(out);
}

async function decline(pool: SqlPool, who: Who, id: string, body: Record<string, unknown>): Promise<string> {
  const reopen = body.reopen === true;
  const note = cleanReason(body.note);
  return await withTx(pool, async (client) => {
    const open = await openFor(client, who, id);
    if (!isLead(who.actor, open.look.schoolId)) throw leadOnly();
    const { items } = open.bundle;
    if (reopen) {
      if (!items.some(row => row.state === 'declined')) throw refuse(409, 'not_declined', 'This form is not declined. Nothing was changed.');
      await client.query(`update adp_free_items set state = 'waiting', problem = null, note = null, closed_at = null, closed_by = null where application_id = $1 and state = 'declined'`, [id]);
      await audit(client, by(who), id, open.look.schoolId, 'reopened');
      return 'Open again.';
    }
    if (!note) throw refuse(400, 'bad_note', WORDS.badNote);
    const placed = items.filter(row => row.state === 'placed');
    // A placed item is never declined. Taking back is for the short list.
    const stays = placed.length === 2 ? 'Both items are already on Orders.' : placed.length ? `The ${placed[0].item} is already on Orders.` : '';
    const who2 = 'To remove it, ask someone who is allowed to take free items back. They tap Take back.';
    if (!waits(open)) {
      if (placed.length) return `${stays} ${who2} Nothing was changed.`;
      throw refuse(409, 'nothing_waits', 'Nothing on this form is waiting. Nothing was changed.');
    }
    await client.query(`update adp_free_items set state = 'declined', problem = null, note = $2, closed_at = now(), closed_by = $3 where application_id = $1 and state = 'waiting'`, [id, note, by(who)]);
    await audit(client, by(who), id, open.look.schoolId, 'declined');
    return placed.length ? `Declined. ${stays} ${who2}` : 'Declined. Nothing was ordered.';
  });
}

async function handOverPress(pool: SqlPool, who: Who, id: string): Promise<string> {
  await freshForm(pool, who, id);
  const out = await handOver(pool, id, who.actor);
  return out.counted ? 'Handed over. The shelf count went down by 1.' : 'Handed over.';
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

async function saveSettings(pool: SqlPool, who: Who, body: Record<string, unknown>): Promise<Answer> {
  if (!who.boss) throw refuse(403, 'forbidden', 'Only an owner or a discount manager can change these settings. Nothing was saved.');
  const badSetting = () => refuse(400, 'bad_setting', 'That setting cannot be saved. Check it and try again. Nothing was saved.');
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown, cast = '') => { params.push(value); sets.push(`${column} = $${params.length}${cast}`); };
  await withTx(pool, async (client) => {
    await client.query(`select id from adp_order_settings where id for update`);
    const ctx = await loadCtx(client);
    if (body.autoPlace != null) {
      if (typeof body.autoPlace !== 'boolean') throw badSetting();
      set('auto_place', body.autoPlace);
    }
    if (body.staleAfterDays != null) {
      const days = Number(body.staleAfterDays);
      if (!Number.isInteger(days) || days < 7 || days > 365) throw refuse(400, 'bad_setting', 'Type a number of days from 7 to 365. Nothing was saved.');
      set('stale_after_days', days);
    }
    if (body.adidasExtraCents != null) {
      const cents = Number(body.adidasExtraCents);
      if (!Number.isInteger(cents) || cents < 0 || cents > 100000) throw badSetting();
      set('adidas_extra_cents', cents);
    }
    if (body.uniformSizesExtra != null) {
      const raw = Array.isArray(body.uniformSizesExtra) ? body.uniformSizesExtra : String(body.uniformSizesExtra).split(',');
      const sizes = [...new Set(raw.map(one => String(one).trim()).filter(Boolean))];
      if (sizes.length > 12 || sizes.some(size => !/^[A-Za-z0-9]{1,8}$/.test(size))) throw refuse(400, 'bad_setting', 'Type the sizes with commas between them. Nothing was saved.');
      set('uniform_sizes_extra', sizes, '::text[]');
    }
    for (const part of ['style', 'collar'] as const) {
      const key = part === 'style' ? 'uniformStyle' : 'uniformCollar';
      if (body[key] == null) continue;
      const code = String(body[key]);
      if (!ctx.prices.some(row => row.product === 'uniform' && row.part === part && row.code === code && row.active)) throw badSetting();
      set(part === 'style' ? 'uniform_style' : 'uniform_collar', code);
    }
    for (const size of ['youth', 'adult'] as const) {
      const idKey = size === 'youth' ? 'weaponYouthItemId' : 'weaponAdultItemId';
      const variantKey = size === 'youth' ? 'weaponYouthVariant' : 'weaponAdultVariant';
      if (!(idKey in body)) continue;
      const itemId = body[idKey] == null || body[idKey] === '' ? null : String(body[idKey]).toLowerCase();
      const variant = itemId ? String(body[variantKey] ?? '').trim().slice(0, 80) : '';
      if (itemId) {
        const row = isUuid(itemId) ? (await client.query(
          `select id::text as id, sku, name, category, product_group, variants, active, price_cents from pro_shop_items where id = $1`, [itemId])).rows[0] : null;
        const sizes = row && Array.isArray(row.variants) ? row.variants.map((one: unknown) => (one && typeof one === 'object' ? String((one as Record<string, unknown>).label ?? '') : String(one))).filter(Boolean) : [];
        const rule = ctx.rules.weapon;
        // It must be sold, cost something, come in that size, and be an item the free weapon rule covers.
        const ok = !!row && row.active === true && Number(row.price_cents) > 0 && (sizes.length ? sizes.includes(variant) : variant === '') && !!rule
          && ctx.store.covers(rule, { kind: 'item', id: String(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category || ''), group: row.product_group ? String(row.product_group) : null, sizes, active: true }, variant);
        if (!ok) throw refuse(400, 'bad_item', WORDS.badItem);
      }
      set(size === 'youth' ? 'weapon_youth_item_id' : 'weapon_adult_item_id', itemId, '::uuid');
      set(size === 'youth' ? 'weapon_youth_variant' : 'weapon_adult_variant', itemId ? variant : null);
    }
    if (!sets.length) throw refuse(400, 'nothing_to_save', 'Nothing was changed.');
    params.push(by(who));
    await client.query(`update adp_order_settings set ${sets.join(', ')}, updated_at = now(), updated_by = $${params.length} where id`, params);
    await audit(client, by(who), null, null, 'settings', { changed: sets.map(one => one.split(' ')[0]) });
  });
  const ctx = await loadCtx(pool);
  return { status: 200, body: { on: true, message: 'Saved.', settings: { ...settingsOut(ctx, ctx.settings), weaponChoices: await weaponChoices(pool, ctx) } } };
}

export async function handleAdpOrders(input: Input): Promise<Answer> {
  const { method, parts, pool } = input;
  const actor = assertShopStaff(input.actor);
  if (!isAdpOrderPath(method, parts)) throw new CrmError(404, 'not_found', 'Not found.');
  if (!await adpOn(pool)) {
    return method === 'GET' ? { status: 200, body: { on: false } } : { status: 409, body: { on: false, error: { code: 'off', message: adpOff().message } } };
  }
  const store = await import('./shop-discount-store.ts');
  const who: Who = { actor, boss: store.isBoss(await store.roleOf(pool, actor)), hand: await store.isHandGiver(pool, actor), families: new Map() };
  if (method === 'GET') return list(pool, who, input.search);
  const body = input.body && typeof input.body === 'object' ? input.body : {};
  if (method === 'PUT') return saveSettings(pool, who, body);
  const id = String(parts[3] || '').toLowerCase();
  if (!isUuid(id)) throw notFound();
  const press = parts[4];
  const message = press === 'match' ? await match(pool, who, id, body)
    : press === 'details' ? await details(pool, who, id, body)
    : press === 'approve' ? await approve(pool, who, id, body)
    : press === 'fee' ? await fee(pool, who, id, body)
    : press === 'hold' ? await hold(pool, who, id, body)
    : press === 'order' ? await order(pool, who, id)
    : press === 'decline' ? await decline(pool, who, id, body)
    : await handOverPress(pool, who, id);
  return { status: 200, body: { on: true, message, application: await freshForm(pool, who, id) } };
}

