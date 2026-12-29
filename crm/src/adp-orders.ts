/**
 * Automatic ADP orders: the free uniform and the free Dragon combat weapon of a form from lvlupma.com.
 *
 * A form makes two waiting items (program-applications.ts). A waiting item goes on Orders only when
 * one student is picked, the form is not on hold, the size and the name can be used, a school lead
 * approved, the student is on ADP or Tiger Leaders, and the upgrade fee is settled. Every one of
 * those is worked out here, fresh, on every read and again on every try. A page is never trusted.
 *
 * Placing writes a $0.00 free sale through the discount engine (applyDiscounts with system: true,
 * then recordFreeSale). That keeps "once per student" one rule with the register's Owed chips. The
 * new tables are never asked whether a student already had an item.
 *
 * Nothing here charges, refunds or voids a card, calls a gateway, sends an email or a text, or takes
 * a piece off a shelf by itself. A piece leaves the shelf only when a person taps Hand over from the
 * shelf, or by Received then Picked up on Orders.
 *
 * On = crm_feature_flags.adp_auto_orders and shop_discounts are both on.
 *
 * The discount store, shop-free-sale.ts, pos-fulfillment.ts and shop-desk-moves.ts are asked for
 * inside functions only. pro-shop.ts loads this file and those files load pro-shop.ts.
 */
import { canSeeLocation, platformRoleOf, type Actor } from './auth.ts';
import { isLvlupSchool } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isOwner } from './owner-rules.ts';
import { onTier } from './plan-tier.ts';
import { FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { priceCustom, readPrices, saveCustom, type Priced, type PriceRow } from './shop-custom.ts';
import type { Rule, Thing } from './shop-discount-store.ts';
import { ageYears } from './testing-sheet.ts';
import { IN_FORCE_SQL } from './upgrade-rules.ts';

type Db = Pick<Sql, 'query'>;
type Store = typeof import('./shop-discount-store.ts');
export type ItemName = 'uniform' | 'weapon';
export type Size = 'youth' | 'adult';
export type Fee = 'settled' | 'open' | 'unknown';

/** Who a form from the website is written down under. */
export const ADP_SYSTEM = 'system:website';
/** Who an order placed by the morning job is written down under. */
export const ADP_JOB = 'system:daily-jobs';

export async function adpOn(db: Db): Promise<boolean> {
  return (await featureOn(db as Sql, 'adp_auto_orders')) && (await featureOn(db as Sql, 'shop_discounts'));
}
export const adpOff = () => new CrmError(409, 'off', 'Free ADP items are off. Nothing was changed.');

export const WORDS = {
  notFound: 'That form was not found. Refresh the page.',
  leadOnly: 'Only a school lead or an owner can do this. Nothing was changed.',
  onHold: 'This form is on hold. A school lead takes it off first. Nothing was ordered.',
  onHoldPress: 'This form is on hold. A school lead takes it off first. Nothing was changed.',
  feeOpen: 'The upgrade fee is still open on the student\'s profile. Take it there. Nothing was changed.',
  alreadyPlaced: 'This is already on Orders. Nothing was changed.',
  notOnShelf: 'No Dragon combat weapon is available on the shelf at this school. Order it, or mark it Received when it comes in. Nothing was changed.',
  notReceived: 'This is a free ADP weapon. Use Hand over from the shelf on the Free ADP and Tiger Leaders items card, or mark it Received first. Nothing was changed.',
  /** The same refusal while the switch is off: the card and its Hand over are not there. */
  notReceivedOff: 'This is a free ADP weapon. Mark it Received first. If the piece came off the shelf, lower the count in Inventory by 1. Nothing was changed.',
  badStudent: 'Pick a student at a LVLUP school you can see. Nothing was changed.',
  badSize: 'Pick a size from the list. Nothing was changed.',
  badNote: 'Type a note of 3 to 200 letters. Nothing was changed.',
  badItem: 'Pick an item the free weapon rule covers. Nothing was saved.',
  notOpen: 'This weapon is not waiting on Orders. Nothing was changed.',
  setAside: 'This weapon was set aside from the shelf, so it cannot go back to Needs ordering or Ordered. Hand it over, or leave it at Received. Nothing was changed.',
  /** The history note of a line that holds a piece from the shelf. The Orders guard looks for it. */
  setAsideNote: 'Set aside from the shelf',
  /** A Tiger Leaders form whose student is at DeForest, and one that names DeForest before a student is picked. Nothing is ordered for it. */
  notOffered: 'Tiger Leaders is not offered at DeForest. Nothing will be ordered. A school lead declines this form.',
  notOfferedPick: 'Tiger Leaders is not offered at DeForest. If the student is at another school, pick the student. If not, a school lead declines this form.',
  notOfferedPress: 'Tiger Leaders is not offered at DeForest. Nothing was changed. A school lead declines this form.',
  /** What the website shows a family that picks Tiger Leaders and DeForest. It says nothing about any family. */
  notOfferedFamily: 'Tiger Leaders is not offered at DeForest. Please talk to your instructor.',
};

/** The program a form was sent for, as staff and families read it. */
export const programName = (program: string): string => (program === 'tiger-leaders' ? 'Tiger Leaders' : 'ADP');
/** "Free with ADP" or "Free with Tiger Leaders": the price line of the made to order uniform and the notes on Orders. */
export const freeWords = (program: string): string => `Free with ${programName(program)}`;
export const uniformNote = (program: string): string => `${freeWords(program)}. Made to order.`;
export const weaponNote = (program: string): string => `${freeWords(program)}. Hand over from the shelf or order it.`;

/** Tiger Leaders is not offered at DeForest: no free item is ever ordered for that program at that school. */
export const TIGER_LEADERS_NOT_AT = 'deforest';
export function notOfferedAt(program: string, schoolId: string | null | undefined): boolean {
  return program === 'tiger-leaders' && schoolId === TIGER_LEADERS_NOT_AT;
}

export const notFound = () => new CrmError(404, 'not_found', WORDS.notFound);
const lock = (db: Db, what: string) => db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [what]);

/** June 3. The way the discount engine writes a day. */
export function dayWords(day: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
}

// ---------------------------------------------------------------------------------------------
// Settings, the uniform and the two weapons
// ---------------------------------------------------------------------------------------------

export type Settings = {
  autoPlace: boolean; staleAfterDays: number; uniformStyle: string; uniformCollar: string; uniformSizesExtra: string[]; adidasExtraCents: number;
  weaponYouthItemId: string | null; weaponYouthVariant: string; weaponAdultItemId: string | null; weaponAdultVariant: string;
};

export async function readSettings(db: Db): Promise<Settings> {
  const row = (await db.query(
    `select auto_place, stale_after_days, uniform_style, uniform_collar, uniform_sizes_extra, adidas_extra_cents,
            weapon_youth_item_id::text as youth, weapon_youth_variant, weapon_adult_item_id::text as adult, weapon_adult_variant
       from adp_order_settings where id ${FRESH}`)).rows[0] || {};
  return {
    autoPlace: row.auto_place !== false, staleAfterDays: Number(row.stale_after_days) || 60,
    uniformStyle: String(row.uniform_style || 'ata-mid'), uniformCollar: String(row.uniform_collar || 'leadership'),
    uniformSizesExtra: Array.isArray(row.uniform_sizes_extra) ? row.uniform_sizes_extra.map(String) : [], adidasExtraCents: Number(row.adidas_extra_cents ?? 5000),
    weaponYouthItemId: row.youth ? String(row.youth) : null, weaponYouthVariant: String(row.weapon_youth_variant || ''),
    weaponAdultItemId: row.adult ? String(row.adult) : null, weaponAdultVariant: String(row.weapon_adult_variant || ''),
  };
}

/** 000, 00, 0, 1 ... 9, then anything that is not a number. */
const sizeRank = (size: string) => (/^0+$/.test(size) ? 1 - size.length : /^\d+$/.test(size) ? Number(size) : 1000);

/** The price list with the extra sizes added to the free uniform's style. A copy: the live list is not changed. */
export function widened(prices: PriceRow[], settings: Settings): PriceRow[] {
  return prices.map(row => {
    if (row.product !== 'uniform' || row.part !== 'style' || row.code !== settings.uniformStyle) return row;
    const sizes = [...new Set([...(row.sizes || []), ...settings.uniformSizesExtra])].map((size, at) => ({ size, at }))
      .sort((a, b) => sizeRank(a.size) - sizeRank(b.size) || a.at - b.at).map(one => one.size);
    return { ...row, sizes };
  });
}

/** The sizes the free uniform can be ordered in. */
export function uniformSizes(prices: PriceRow[], settings: Settings): string[] {
  return widened(prices, settings).find(row => row.product === 'uniform' && row.part === 'style' && row.code === settings.uniformStyle)?.sizes || [];
}

/** The free uniform: the standard Middleweight with the settings' collar, standard lettering and no patch. The server's price. */
export function priceUniform(prices: PriceRow[], settings: Settings, size: string, name: string): Priced {
  return priceCustom(widened(prices, settings), 'uniform', { style: settings.uniformStyle, size, collar: settings.uniformCollar, lettering: 'standard', patch: 'none', name });
}

export type Weapon = { id: string; name: string; variant: string; priceCents: number; usable: boolean; thing: Thing };

const labelsOf = (variants: unknown): string[] => (Array.isArray(variants)
  ? variants.map(one => (one && typeof one === 'object' ? String((one as Record<string, unknown>).label ?? '') : String(one))).filter(Boolean) : []);

/** The Youth Dragon and the Adult Dragon picked in the settings, with today's catalog price. Null for one that is not picked or is gone. */
export async function weaponItems(db: Db, settings: Settings): Promise<Record<Size, Weapon | null>> {
  const ids = [settings.weaponYouthItemId, settings.weaponAdultItemId].filter((id): id is string => !!id);
  const rows = ids.length ? (await db.query(
    `select id::text as id, sku, name, category, product_group, variants, active, price_cents from pro_shop_items where id = any($1::uuid[]) ${FRESH}`, [ids])).rows : [];
  const make = (id: string | null, variant: string): Weapon | null => {
    const row = id ? rows.find(one => String(one.id) === id) : null;
    if (!row) return null;
    const sizes = labelsOf(row.variants);
    const priceCents = Number(row.price_cents);
    return {
      id: String(row.id), name: String(row.name).slice(0, 80), variant, priceCents,
      // A piece that costs nothing leaves no line in the discount record, so "once per student" could not be kept.
      usable: row.active === true && priceCents > 0 && (sizes.length ? sizes.includes(variant) : variant === ''),
      thing: { kind: 'item', id: String(row.id), sku: String(row.sku), name: String(row.name), category: String(row.category || ''), group: row.product_group ? String(row.product_group) : null, sizes, active: row.active === true },
    };
  };
  return { youth: make(settings.weaponYouthItemId, settings.weaponYouthVariant), adult: make(settings.weaponAdultItemId, settings.weaponAdultVariant) };
}

export type Ctx = {
  store: Store; today: string; settings: Settings; prices: PriceRow[]; sizes: string[];
  rules: Record<ItemName, Rule | null>; weapons: Record<Size, Weapon | null>;
};

export async function loadCtx(db: Db): Promise<Ctx> {
  const store = await import('./shop-discount-store.ts');
  const settings = await readSettings(db);
  const prices = await readPrices(db as Sql);
  return {
    store, today: chicagoToday(), settings, prices, sizes: uniformSizes(prices, settings),
    rules: { uniform: await store.ruleBySystemKey(db, 'adp_uniform'), weapon: await store.ruleBySystemKey(db, 'adp_weapon') },
    weapons: await weaponItems(db, settings),
  };
}

// ---------------------------------------------------------------------------------------------
// The fee
// ---------------------------------------------------------------------------------------------

const FEE_KINDS = ['adp', 'tiger_leaders', 'tl_to_adp', 'merge'];

/**
 * The upgrade fee of each student: settled, open, or unknown. Unknown at once while upgrade_flow is
 * off or the upgrade tables are not in the database. An open fee wins over everything.
 */
export async function feesOf(db: Db, memberIds: string[]): Promise<Map<string, Fee>> {
  const ids = [...new Set(memberIds.filter(isUuid))];
  const out = new Map<string, Fee>(ids.map(id => [id, 'unknown']));
  if (!ids.length || !await featureOn(db as Sql, 'upgrade_flow')) return out;
  const there = (await db.query(`select to_regclass('public.membership_upgrade_dues') is not null and to_regclass('public.membership_upgrades') is not null as there`)).rows[0];
  if (there?.there !== true) return out;
  const rows = (await db.query(
    `select u.member_id::text as id,
            coalesce(bool_or(d.kind = 'fee' and d.state in ('due', 'charging') and u.state <> 'cancelled'), false) as open,
            coalesce(bool_or((d.kind = 'fee' and d.state in ('paid', 'paid_elsewhere'))
              or (d.kind = 'fee' and d.state = 'not_owed' and u.state <> 'cancelled')
              or (u.fee_list_cents - u.fee_discount_cents <= 0 and ${IN_FORCE_SQL})), false) as settled
       from membership_upgrades u left join membership_upgrade_dues d on d.upgrade_id = u.id
      where u.member_id = any($1::uuid[]) and u.kind = any($2::text[]) ${FRESH}
      group by u.member_id`, [ids, FEE_KINDS])).rows;
  for (const row of rows) out.set(String(row.id), row.open === true ? 'open' : row.settled === true ? 'settled' : 'unknown');
  return out;
}

export async function feeOf(db: Db, memberId: string): Promise<Fee> {
  return (await feesOf(db, [memberId])).get(memberId) || 'unknown';
}

// ---------------------------------------------------------------------------------------------
// One form with everything that decides about it
// ---------------------------------------------------------------------------------------------

export type FormRow = {
  id: string; program: 'adp' | 'tiger-leaders'; location_id: string | null; applicant_name: string; email: string;
  uniform_size: string; name_on_uniform: string; weapon_size_form: Size | null; adidas: boolean;
  member_id: string | null; matched_by: 'auto' | 'staff' | null; same_as: string | null;
  approved_by: string | null; approved_on: string | null; fee_confirmed: boolean; fee_note: string | null;
  hold_by: string | null; hold_on: string | null; hold_note: string | null; size_checked: boolean; received_on: string; days_old: number;
};
export type ItemRow = {
  id: string; application_id: string; item: ItemName; state: 'waiting' | 'placed' | 'had_before' | 'declined' | 'taken_back'; problem: 'not_covered' | 'rule_off' | null;
  weapon_size: Size | null; weapon_size_from: 'staff' | 'birth_date' | 'form' | null; uniform_size: string | null; list_cents: number | null;
  sale_key: string | null; desk_line_id: string | null; note: string | null; closed_by: string | null; closed_on: string | null;
  line_status: string | null; line_item_id: string | null; line_added: number | null; line_location: string | null;
};
export type Student = { id: string; name: string; familyId: string | null; locationId: string; birthDate: string | null; onProgram: boolean; fee: Fee };
export type Second = { id: string; same_as: string; received_on: string; uniform_size: string; name_on_uniform: string; weapon_size_form: Size | null; settled: boolean; settled_by: string | null };
export type Bundle = { form: FormRow; items: ItemRow[]; student: Student | null; seconds: Second[] };

export const FORM_COLS = `a.id::text as id, a.program, a.location_id, a.applicant_name, a.email, a.uniform_size, a.name_on_uniform, a.weapon_size_form, a.adidas,
  a.member_id::text as member_id, a.matched_by, a.same_as::text as same_as,
  a.approved_by, to_char(a.approved_at at time zone 'America/Chicago', 'YYYY-MM-DD') as approved_on,
  a.fee_confirmed_at is not null as fee_confirmed, a.fee_note,
  a.hold_by, to_char(a.hold_at at time zone 'America/Chicago', 'YYYY-MM-DD') as hold_on, a.hold_note,
  a.size_checked_at is not null as size_checked,
  to_char(a.received_at at time zone 'America/Chicago', 'YYYY-MM-DD') as received_on,
  floor(extract(epoch from (now() - a.received_at)) / 86400)::int as days_old`;

/** The items, the student and the later forms of these forms. A handful of reads, however many forms. */
export async function bundles(db: Db, forms: FormRow[], ctx: Ctx): Promise<Bundle[]> {
  if (!forms.length) return [];
  const ids = forms.map(form => form.id);
  const items = (await db.query(
    `select i.id::text as id, i.application_id::text as application_id, i.item, i.state, i.problem, i.weapon_size, i.weapon_size_from, i.uniform_size, i.list_cents,
            i.sale_key, i.desk_line_id::text as desk_line_id, i.note, i.closed_by, to_char(i.closed_at at time zone 'America/Chicago', 'YYYY-MM-DD') as closed_on,
            l.status as line_status, l.item_id::text as line_item_id, l.stock_added_qty as line_added, l.location_id as line_location
       from adp_free_items i left join pro_shop_desk_lines l on l.id = i.desk_line_id
      where i.application_id = any($1::uuid[]) ${FRESH} order by i.item`, [ids])).rows as ItemRow[];
  const seconds = (await db.query(
    `select a.id::text as id, a.same_as::text as same_as, to_char(a.received_at at time zone 'America/Chicago', 'YYYY-MM-DD') as received_on,
            a.uniform_size, a.name_on_uniform, a.weapon_size_form, a.settled_at is not null as settled, a.settled_by
       from program_applications a where a.same_as = any($1::uuid[]) order by a.received_at, a.id`, [ids])).rows as Second[];
  const memberIds = [...new Set(forms.flatMap(form => (form.member_id ? [form.member_id] : [])))];
  const students = new Map<string, Student>();
  if (memberIds.length) {
    const rows = (await db.query(
      `select m.id::text as id, m.first_name, m.last_name, m.family_id::text as family_id, m.location_id, to_char(m.birth_date, 'YYYY-MM-DD') as birth_date
         from members m where m.id = any($1::uuid[]) ${FRESH}`, [memberIds])).rows;
    const tier = await onTier(db as Sql, memberIds, ['adp', 'tigers'], ctx.today);
    const fees = await feesOf(db, memberIds);
    for (const row of rows) {
      const id = String(row.id);
      const locationId = String(row.location_id || '');
      students.set(id, {
        id, name: `${row.first_name || ''} ${row.last_name || ''}`.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Student', familyId: row.family_id ? String(row.family_id) : null,
        locationId, birthDate: row.birth_date ? String(row.birth_date) : null, onProgram: isLvlupSchool(locationId) && tier.has(id), fee: fees.get(id) || 'unknown',
      });
    }
  }
  return forms.map(form => ({
    form, items: items.filter(item => item.application_id === form.id), student: (form.member_id && students.get(form.member_id)) || null,
    seconds: seconds.filter(second => second.same_as === form.id),
  }));
}

export type Why = { code: string; text: string; soft?: boolean };
export type Look = {
  /** The school the form shows under: the student's home school, else the school on the form. */
  schoolId: string | null;
  form: Why[]; items: Record<ItemName, Why[]>; ready: Record<ItemName, boolean>;
  weapon: { size: Size | null; from: 'staff' | 'birth_date' | 'form' | null; item: Weapon | null };
  uniform: Priced | null;
  fee: Fee | 'confirmed'; blockers: string[]; headline: string;
  /** The form waited longer than the limit and nobody said the size is still right. */
  stale: boolean;
};

// The Adidas sentence is last: it is about the uniform alone, and the weapon may still wait for an approval or the fee.
// "Not offered" is first: nothing else on the form matters until it is declined or another student is picked.
const ORDER = ['not_offered', 'student', 'two_forms', 'hold', 'details', 'rule', 'approval', 'upgrade', 'fee', 'adidas'];

export function ruleWords(item: ItemName, problem: 'not_covered' | 'rule_off'): string {
  return problem === 'not_covered'
    ? `The ${item} would not be fully free at today's prices. Nothing was ordered. Ask an owner to check Discounts and free items.`
    : `The free ${item} is not set up for this order. Ask an owner to check Discounts and free items.`;
}

/** A typed note as a sentence: it ends with a full stop, so the words after it read as their own sentence. */
const sentence = (note: string | null) => { const text = String(note || '').trim(); return !text || /[.!?]$/.test(text) ? text : `${text}.`; };

/** Why each waiting item still waits. Pure: everything it needs was read before. */
export function lookAt(bundle: Bundle, ctx: Ctx): Look {
  const { form, items, student, seconds } = bundle;
  const waits = (item: ItemName) => items.find(row => row.item === item && row.state === 'waiting') || null;
  const uniformRow = waits('uniform');
  const weaponRow = waits('weapon');
  const anyWaits = !!uniformRow || !!weaponRow;
  const schoolId = student ? student.locationId : form.location_id;
  const school = schoolId && isLvlupSchool(schoolId) ? schoolId : null;
  // A rule with no "times per student" could not keep "once per student": two forms of one student would each be placed.
  // Such a rule counts as not set up, and nothing is ordered by itself until the limit is back.
  const fits = (rule: Rule | null, thing: Thing, variant: string) => !!rule && rule.perMemberLimit != null
    && (!school || !ctx.store.ruleProblem(rule, { locationId: school, on: ctx.today, role: 'owner' }))
    && ctx.store.covers(rule, thing, variant);

  // The weapon size, on this day: what staff picked, else the birth date on file, else the form.
  const stored = items.find(row => row.item === 'weapon');
  const age = student ? ageYears(student.birthDate, ctx.today) : null;
  let weapon: Look['weapon'];
  if (stored && stored.state !== 'waiting' && stored.weapon_size) weapon = { size: stored.weapon_size, from: stored.weapon_size_from, item: ctx.weapons[stored.weapon_size] };
  else if (stored?.weapon_size_from === 'staff' && stored.weapon_size) weapon = { size: stored.weapon_size, from: 'staff', item: ctx.weapons[stored.weapon_size] };
  else if (age != null) { const size: Size = age <= 12 ? 'youth' : 'adult'; weapon = { size, from: 'birth_date', item: ctx.weapons[size] }; }
  else if (form.weapon_size_form) weapon = { size: form.weapon_size_form, from: 'form', item: ctx.weapons[form.weapon_size_form] };
  else weapon = { size: null, from: null, item: null };

  const whole: Why[] = [];
  const own: Record<ItemName, Why[]> = { uniform: [], weapon: [] };
  let uniform: Priced | null = null;
  let fee: Look['fee'] = student ? student.fee : 'unknown';
  if (fee === 'unknown' && form.fee_confirmed) fee = 'confirmed';

  if (anyWaits) {
    // By the student's home school. Before a student is picked, by the school on the form.
    if (notOfferedAt(form.program, schoolId)) whole.push({ code: 'not_offered', text: student ? WORDS.notOffered : WORDS.notOfferedPick });
    if (!student) whole.push({ code: 'student', text: 'Pick the student.' });
    if (seconds.some(second => !second.settled)) whole.push({ code: 'two_forms', text: 'Two forms with different answers. Pick one.' });
    if (form.hold_on) whole.push({ code: 'hold', text: `On hold. ${sentence(form.hold_note)} A school lead can take it off.`.replace(/\s+/g, ' ') });
  }
  if (uniformRow && !form.adidas) {
    const size = form.uniform_size;
    if (!size) own.uniform.push({ code: 'details', text: 'Uniform size needed.' });
    else if (!ctx.sizes.includes(size)) own.uniform.push({ code: 'details', text: `Size ${size} is not on the list. Pick a size.` });
    if (!form.name_on_uniform) own.uniform.push({ code: 'details', text: 'Name for the back needed.' });
    if (!own.uniform.length) {
      try { uniform = priceUniform(ctx.prices, ctx.settings, size, form.name_on_uniform); }
      catch (err) {
        const code = err instanceof CrmError ? err.code : '';
        // A name with a link or a card number in it is not sewn on. A style or a collar that is gone is for an owner.
        if (['too_long', 'bad_text', 'card_not_allowed'].includes(code)) own.uniform.push({ code: 'details', text: 'Name for the back needed.' });
        else own.uniform.push({ code: 'rule', text: ruleWords('uniform', 'rule_off') });
      }
    }
  }
  if (weaponRow) {
    if (!weapon.size) own.weapon.push({ code: 'details', text: 'Weapon size needed. Pick Youth or Adult.' });
    else if (!weapon.item?.usable) own.weapon.push({ code: 'details', text: 'The Dragon combat weapon is not set up yet. An owner picks it in Settings.' });
  }
  const stale = anyWaits && form.days_old > ctx.settings.staleAfterDays && !form.size_checked;
  if (stale) {
    whole.push({ code: 'details', text: `This form is from ${dayWords(form.received_on)}. Check the size.` });
  }
  if (uniformRow && form.adidas) own.uniform.push({ code: 'adidas', text: 'Adidas uniform. Sell it at the register. The free part comes off there and the family pays the difference.' });
  if (uniformRow && !form.adidas && !own.uniform.some(why => why.code === 'rule')) {
    if (!fits(ctx.rules.uniform, { kind: 'custom', id: '', product: 'uniform', style: ctx.settings.uniformStyle, name: 'Custom uniform', variant: '' }, '')) {
      own.uniform.push({ code: 'rule', text: ruleWords('uniform', 'rule_off') });
    } else if (uniformRow.problem) own.uniform.push({ code: 'rule', text: ruleWords('uniform', uniformRow.problem), soft: true });
  }
  if (weaponRow) {
    if (!ctx.rules.weapon || ctx.rules.weapon.perMemberLimit == null || (weapon.item?.usable && !fits(ctx.rules.weapon, weapon.item.thing, weapon.item.variant))) own.weapon.push({ code: 'rule', text: ruleWords('weapon', 'rule_off') });
    else if (weaponRow.problem) own.weapon.push({ code: 'rule', text: ruleWords('weapon', weaponRow.problem), soft: true });
  }
  if (anyWaits) {
    if (!form.approved_on) whole.push({ code: 'approval', text: 'Waiting for a school lead to approve.' });
    if (student && !student.onProgram) whole.push({ code: 'upgrade', text: 'Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.' });
    if (student && fee === 'open') whole.push({ code: 'fee', text: 'Waiting for the upgrade fee.' });
    else if (student && fee === 'unknown') whole.push({ code: 'fee', text: 'No upgrade fee on record here. A school lead taps The fee is paid.' });
  }

  const all = [...whole, ...own.uniform, ...own.weapon].map((why, at) => ({ why, at }))
    .sort((a, b) => ORDER.indexOf(a.why.code) - ORDER.indexOf(b.why.code) || a.at - b.at).map(one => one.why);
  const stops = (item: ItemName) => whole.length > 0 || own[item].some(why => !why.soft);
  const ready = { uniform: !!uniformRow && !stops('uniform'), weapon: !!weaponRow && !stops('weapon') };
  const headline = all.length ? all[0].text
    : !anyWaits ? '' : ctx.settings.autoPlace ? 'Ready. It goes on Orders tomorrow morning, or tap Order now.' : 'Ready. Tap Order now.';
  return { schoolId: schoolId || null, form: whole, items: own, ready, weapon, uniform, fee, blockers: [...new Set(all.map(why => why.code))], headline, stale };
}

/**
 * One form under its lock, inside the caller's transaction, with everything that decides about it
 * read after the lock. Null when the form is not there, or is a later form of the same student.
 */
export async function lockForm(client: Sql, id: string): Promise<{ bundle: Bundle; ctx: Ctx; look: Look } | null> {
  if (!isUuid(id)) return null;
  const form = (await client.query(`select ${FORM_COLS} from program_applications a where a.id = $1 and a.same_as is null for update of a`, [id])).rows[0] as FormRow | undefined;
  if (!form) return null;
  if (form.member_id) await lock(client, `adp-items:${form.member_id}`);
  const ctx = await loadCtx(client);
  const bundle = (await bundles(client, [form], ctx))[0];
  return { bundle, ctx, look: lookAt(bundle, ctx) };
}

// ---------------------------------------------------------------------------------------------
// Who may press what
// ---------------------------------------------------------------------------------------------

/**
 * A school lead or an owner whose role was given, not guessed, for this school. A login that looks at
 * the site as a family, or whose email Google has not verified, is never one. A form with no school
 * is for an owner of every school.
 */
export function isLead(actor: Actor | null | undefined, schoolId: string | null): boolean {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs || actor.emailVerified !== true || actor.roleAssumed === true) return false;
  const role = platformRoleOf(actor);
  if (role !== 'owner' && role !== 'school_lead') return false;
  return schoolId ? canSeeLocation(actor, schoolId) : isOwner(actor);
}

export async function audit(db: Db, by: string | null, formId: string | null, schoolId: string | null, what: string, more: Record<string, unknown> = {}): Promise<void> {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'adp_free_item', 'program_application', $2, $3, $4::jsonb)`,
    [by, formId, schoolId, JSON.stringify({ what, ...more })]);
}

// ---------------------------------------------------------------------------------------------
// Already had it
// ---------------------------------------------------------------------------------------------

/**
 * The engine's own sentence when this student's limit for a rule is used by a finished sale or a
 * mark. A sale whose card is still being charged does not count here: it may still fail, and an item
 * that turned into "had before" never comes back.
 */
async function hadSentence(db: Db, rule: Rule, memberId: string): Promise<string | null> {
  if (rule.perMemberLimit == null) return null;
  const row = (await db.query(
    `select (select count(distinct u.sale_key)::int from shop_discount_uses u where u.rule_id = $1 and u.member_id = $2 and u.status = 'applied') as sales,
            (select max(u.created_at) from shop_discount_uses u where u.rule_id = $1 and u.member_id = $2 and u.status = 'applied') as sold_at,
            (select count(*)::int from shop_discount_marks k where k.rule_id = $1 and k.member_id = $2 and k.removed_at is null) as marks,
            (select max(k.added_at) from shop_discount_marks k where k.rule_id = $1 and k.member_id = $2 and k.removed_at is null) as marked_at`, [rule.id, memberId])).rows[0];
  if (Number(row.sales) + Number(row.marks) < rule.perMemberLimit) return null;
  const sold = row.sold_at ? new Date(row.sold_at) : null;
  const marked = row.marked_at ? new Date(row.marked_at) : null;
  return sold && (!marked || sold.getTime() >= marked.getTime())
    ? `This student already had the ${rule.name} on ${dayWords(chicagoToday(sold))}.`
    : `This student is marked as already given the ${rule.name}.`;
}

/** Waiting items of a student whose limit is used turn into "had before". Returns what it turned. */
async function settleUsed(client: Db, bundle: Bundle, ctx: Ctx, by: string | null): Promise<Array<{ item: ItemName; note: string }>> {
  const out: Array<{ item: ItemName; note: string }> = [];
  if (!bundle.student) return out;
  for (const row of bundle.items) {
    const rule = ctx.rules[row.item];
    if (row.state !== 'waiting' || !rule) continue;
    const note = await hadSentence(client, rule, bundle.student.id);
    if (!note) continue;
    await closeAsHad(client, bundle, row, note, by);
    out.push({ item: row.item, note });
  }
  return out;
}

async function closeAsHad(client: Db, bundle: Bundle, row: ItemRow, note: string, by: string | null): Promise<void> {
  await client.query(
    `update adp_free_items set state = 'had_before', problem = null, note = $2, closed_at = now(), closed_by = $3 where id = $1 and state = 'waiting'`, [row.id, note.slice(0, 200), by]);
  row.state = 'had_before';
  row.note = note;
  await audit(client, by, bundle.form.id, bundle.student?.locationId || bundle.form.location_id, 'had_before', { item: row.item });
}

// ---------------------------------------------------------------------------------------------
// Placing
// ---------------------------------------------------------------------------------------------

export type PlaceResult = {
  found: boolean;
  /** Nothing on this form waited when the lock was had. */
  nothingWaiting: boolean;
  placed: ItemName[];
  hadBefore: Array<{ item: ItemName; note: string }>;
  /** Why each item that still waits was not placed. */
  left: Array<{ item: ItemName; text: string }>;
  /** The first reason that covers the whole form. Empty when none does. */
  stop: string;
};

class NotCovered extends CrmError {
  constructor() { super(409, 'adp_not_covered', 'Not fully free.'); }
}

const saleKeyOf = (formId: string, item: ItemName) => `adp:${formId}:${item}`;

/** One item: the free sale, then its line on Orders. Throws, and the caller rolls this part back. */
async function placeOne(client: Sql, bundle: Bundle, look: Look, ctx: Ctx, row: ItemRow, by: string | null): Promise<void> {
  const { form } = bundle;
  const student = bundle.student!;
  const home = student.locationId;
  const saleKey = saleKeyOf(form.id, row.item);
  const rule = ctx.rules[row.item]!;
  const { insertDeskLine } = await import('./pos-fulfillment.ts');
  let listCents: number;
  let refId: string;
  let name: string;
  let variant: string;
  let customId: string | null = null;
  if (row.item === 'uniform') {
    const priced = look.uniform!;
    listCents = priced.priceCents;
    name = priced.name;
    variant = priced.variant;
    // Saved first, so the order has its id. The family reads the last line on its own page.
    customId = await saveCustom(client, {
      priced: { ...priced, details: [...priced.details, { label: 'Price', value: freeWords(form.program) }] }, locationId: home, memberId: student.id, familyId: student.familyId, saleKey, createdBy: by,
    });
    refId = customId;
  } else {
    const weapon = look.weapon.item!;
    listCents = weapon.priceCents;
    name = weapon.name;
    variant = weapon.variant;
    refId = weapon.id;
  }
  const applied = await ctx.store.applyDiscounts(client, {
    lines: [{ kind: 'item', refId, description: variant ? `${name} · ${variant}` : name, amountCents: listCents, qty: 1, variant, stockLine: 0 }],
    locationId: home, on: ctx.today, actor: null, memberId: student.id, asks: [{ line: 0, ruleId: rule.id }], saleKey,
    stock: [{ itemId: refId, variant, qty: 1 }], system: true,
  });
  const use = applied[0]?.use;
  // The family is never left owing money by an automatic order.
  if (!use || applied[0].offCents !== listCents || use.paidCents !== 0) throw new NotCovered();
  await ctx.store.recordFreeSale(client, {
    saleKey, locationId: home, memberId: student.id, familyId: student.familyId, buyerName: student.name, source: 'adp_application',
    priced: { subtotalCents: listCents, discountCents: listCents, priceCents: 0, taxCents: 0, totalCents: 0, taxRateMilli: 0 }, uses: [use], actorEmail: by,
  });
  const line = await insertDeskLine(client, row.item === 'uniform'
    ? { locationId: home, itemId: null, buyerName: student.name, itemName: name, variant, kind: 'uniform', note: uniformNote(form.program), soldOn: ctx.today, qty: 1, requestKey: `sale:${saleKey}:0` }
    : { locationId: home, itemId: refId, buyerName: student.name, itemName: name, variant, kind: 'special', status: 'needs_ordering', note: weaponNote(form.program), soldOn: ctx.today, qty: 1, requestKey: `sale:${saleKey}:0` }, by);
  if (customId) await client.query(`update shop_custom_orders set desk_line_id = $2 where id = $1`, [customId, line.id]);
  await client.query(
    `update adp_free_items set state = 'placed', problem = null, sale_key = $2, desk_line_id = $3, custom_order_id = $4, weapon_size = $5, weapon_size_from = $6,
            uniform_size = $7, location_id = $8, list_cents = $9, placed_at = now(), placed_by = $10
      where id = $1 and state = 'waiting'`,
    [row.id, saleKey, line.id, customId, row.item === 'weapon' ? look.weapon.size : null, row.item === 'weapon' ? look.weapon.from : null,
      row.item === 'uniform' ? form.uniform_size : null, home, listCents, by]);
  row.state = 'placed';
}

/**
 * Put every item of one form that is ready on Orders. One transaction. Every gate is asked again
 * under the lock, so a press from an old page, two presses at once and the morning job all end the
 * same way. `place: false` only turns items of a used limit into "had before".
 */
export async function placeItems(pool: SqlPool, applicationId: string, by: string | null, opts: { place?: boolean } = {}): Promise<PlaceResult> {
  const out: PlaceResult = { found: false, nothingWaiting: false, placed: [], hadBefore: [], left: [], stop: '' };
  if (!isUuid(applicationId)) return out;
  return await withTx(pool, async (client) => {
    const open = await lockForm(client, applicationId);
    if (!open) return out;
    out.found = true;
    const { bundle, ctx } = open;
    const { form } = bundle;
    const schoolId = bundle.student?.locationId || form.location_id;
    out.hadBefore = await settleUsed(client, bundle, ctx, by);
    const waiting = bundle.items.filter(row => row.state === 'waiting');
    if (!waiting.length) { out.nothingWaiting = !out.hadBefore.length; return out; }
    // Again, after the items of a used limit closed.
    const look = lookAt(bundle, ctx);
    if (opts.place === false) return out;
    if (look.form.length) { out.stop = look.headline; return out; }
    for (const item of ['uniform', 'weapon'] as const) {
      const row = waiting.find(one => one.item === item);
      if (!row) continue;
      if (!look.ready[item]) { out.left.push({ item, text: look.items[item].find(why => !why.soft)?.text || '' }); continue; }
      await client.query('savepoint adp_item');
      try {
        await placeOne(client, bundle, look, ctx, row, by);
        await client.query('release savepoint adp_item');
        out.placed.push(item);
        await audit(client, by, form.id, schoolId, 'placed', { item });
      } catch (err) {
        await client.query('rollback to savepoint adp_item');
        if (!(err instanceof CrmError)) throw err;
        const rule = ctx.rules[item];
        const used = err.code === 'discount_used' && rule ? await hadSentence(client, rule, bundle.student!.id) : null;
        if (used) {
          await closeAsHad(client, bundle, row, used, by);
          out.hadBefore.push({ item, note: used });
        } else if (err.code === 'discount_used') {
          // A sale for it is being paid at the register right now. It stays waiting until that ends.
          out.left.push({ item, text: err.message.replace(/ Nothing was charged\.$/, '') });
        } else {
          const problem = err instanceof NotCovered ? 'not_covered' : 'rule_off';
          await client.query(`update adp_free_items set problem = $2 where id = $1 and state = 'waiting'`, [row.id, problem]);
          out.left.push({ item, text: ruleWords(item, problem) });
        }
      }
    }
    return out;
  });
}

/** What a person reads after Order now, and after an Approve or a fee tap that placed. */
export function placedWords(out: PlaceResult): string {
  const said = (item: ItemName) => out.hadBefore.find(one => one.item === item)?.note || out.left.find(one => one.item === item)?.text || '';
  if (out.placed.length === 2) return 'On Orders.';
  if (out.placed.length === 1) {
    const other: ItemName = out.placed[0] === 'uniform' ? 'weapon' : 'uniform';
    return `The ${out.placed[0]} is on Orders. ${said(other)}`.trim();
  }
  const why = out.stop || said('uniform') || said('weapon');
  return `Nothing was ordered. ${why}`.trim();
}

// ---------------------------------------------------------------------------------------------
// Hand over from the shelf
// ---------------------------------------------------------------------------------------------

/** The weapon of a form leaves the shelf and its line is Picked up. Returns whether the count went down. */
export async function handOver(pool: SqlPool, applicationId: string, actor: Actor): Promise<{ counted: boolean; schoolId: string }> {
  const { freeAt } = await import('./pos-fulfillment.ts');
  const { handOverFromShelf } = await import('./shop-desk-moves.ts');
  const { lockStock } = await import('./shop-stock.ts');
  const notOpen = () => new CrmError(409, 'not_open', WORDS.notOpen);
  return await withTx(pool, async (client) => {
    const item = (await client.query(
      `select i.desk_line_id::text as line_id, l.item_id::text as item_id, l.location_id
         from adp_free_items i join pro_shop_desk_lines l on l.id = i.desk_line_id
        where i.application_id = $1 and i.item = 'weapon' and i.state = 'placed'`, [applicationId])).rows[0];
    if (!item) throw notOpen();
    const school = String(item.location_id);
    if (item.item_id) await lock(client, `adp-shelf:${item.item_id}:${school}`);
    const line = (await client.query(`select id::text as id, status, qty, stock_added_qty from pro_shop_desk_lines where id = $1 for update`, [item.line_id])).rows[0];
    if (!line || line.status === 'picked_up' || line.status === 'canceled') throw notOpen();
    // The item's stock is locked before the free pieces are counted. A family paying for the last piece in the
    // app at this moment holds the same lock, so this waits for it and then sees its hold.
    if (item.item_id) await lockStock(client, [String(item.item_id)]);
    // Pieces held for a paid app order and for other received lines are not free. This line's own received piece is.
    const free = item.item_id ? await freeAt(client, String(item.item_id), school) : null;
    const counted = free != null;
    const own = line.status === 'received' || line.status === 'ready_for_pickup' ? Number(line.stock_added_qty) || 0 : 0;
    if (counted && free + own < 1) throw new CrmError(409, 'not_on_shelf', WORDS.notOnShelf);
    // A line that holds no piece of its own first sets the shelf piece aside: it is Received and holds one
    // piece, and the count is not changed (the piece was on the shelf already). The hand over then takes
    // that piece off the count and the line remembers it. So Undo last step on Orders puts the piece back
    // and leaves it set aside for this student, and a second hand over cannot lower the count twice.
    if (counted && own < 1) {
      await client.query(`update pro_shop_desk_lines set status = 'received', stock_added_qty = qty, stock_removed_qty = 0 where id = $1`, [line.id]);
      await client.query(
        `insert into pro_shop_desk_events (line_id, from_status, to_status, note, actor_email) values ($1, 'received', 'received', $2, $3)`, [line.id, WORDS.setAsideNote, actor.email || null]);
    }
    const { taken } = await handOverFromShelf(client, String(line.id), actor);
    // Alone, that step would close the line even when it took nothing. Here that rolls back.
    if (counted && taken !== 1) throw new CrmError(409, 'not_on_shelf', WORDS.notOnShelf);
    await audit(client, actor.email || null, applicationId, school, 'handed_over', { taken });
    return { counted, schoolId: school };
  });
}

// ---------------------------------------------------------------------------------------------
// The three hooks: take back, the Orders guard, the Orders marks
// ---------------------------------------------------------------------------------------------

/**
 * After a free sale was taken back (shop-free-sale.ts), in the same transaction: the item with that
 * sale number goes from placed to taken back. Not behind a switch. Does nothing when no row has the key.
 */
export async function adpAfterVoid(client: Sql, saleKey: string): Promise<void> {
  if (!/^adp:[0-9a-f-]{36}:(uniform|weapon)$/.test(saleKey)) return;
  // A database without 277 has no such table. Asked first, so the take back is never undone by this.
  const there = (await client.query(`select to_regclass('public.adp_free_items') is not null as there`)).rows[0];
  if (there?.there !== true) return;
  await client.query(
    `update adp_free_items set state = 'taken_back', closed_at = now(),
            closed_by = (select u.void_by from shop_discount_uses u where u.sale_key = $1 and u.status = 'void' order by u.void_at desc nulls last limit 1)
      where sale_key = $1 and state = 'placed'`, [saleKey]);
}

/**
 * Orders, two refusals for the line of a placed free ADP weapon. Both keep the shelf count right.
 *
 * 1. Still at Needs ordering or Ordered, it cannot be marked Ready for pickup or Picked up. The line
 *    holds no piece yet, so the board would close it and leave the piece on the count. Received comes
 *    first (it adds the piece that came in), or Hand over from the shelf on the card.
 * 2. Holding a piece that was set aside from the shelf (a hand over that was undone), it cannot go back
 *    to Needs ordering or Ordered. The board would take a piece off the count that it never added.
 *
 * It follows the data, not the switch. Any error in here lets the request through: Orders must never
 * stop working because of it. Undo last step is the board's own and is not asked about.
 *
 * `actor`: when the caller passes the login, a request without a staff login is not answered here. The
 * board's own sign-in check answers it.
 */
export async function adpDeskGuard(pool: SqlPool, method: string, parts: string[], body: Record<string, unknown>, actor?: Actor | null): Promise<void> {
  if (method !== 'POST' || parts.length !== 4 || parts[2] !== 'desk' || parts[3] !== 'status' || !body || body.undo === true) return;
  if (actor !== undefined && (!actor || (actor.role !== 'admin' && actor.role !== 'staff'))) return;
  // Read the way the board reads it, so a status sent in another shape is the same status here.
  const asked = String(body.status || '');
  const forward = asked === 'picked_up' || asked === 'ready_for_pickup';
  if (!forward && asked !== 'needs_ordering' && asked !== 'ordered') return;
  const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map(id => String(id).toLowerCase()).filter(isUuid) : [])];
  if (!ids.length) return;
  let found = false;
  let on = true;
  try {
    found = !!(await pool.query(
      `select 1 from adp_free_items i join pro_shop_desk_lines l on l.id = i.desk_line_id
        where i.item = 'weapon' and i.state = 'placed' and l.id = any($1::uuid[])
          and case when $2::boolean then l.status in ('needs_ordering', 'ordered')
                   else l.status in ('received', 'ready_for_pickup') and exists (select 1 from pro_shop_desk_events e where e.line_id = l.id and e.note = $3) end ${FRESH}
        limit 1`, [ids, forward, WORDS.setAsideNote])).rowCount;
    if (found && forward) on = await adpOn(pool);
  } catch {
    return;
  }
  if (found && !forward) throw new CrmError(409, 'adp_set_aside', WORDS.setAside);
  if (found) throw new CrmError(409, 'adp_not_received', on ? WORDS.notReceived : WORDS.notReceivedOff);
}

/** Orders: `freeAdp: true` on the lines of a placed free weapon, and on no other line. The page hides Picked up there. */
export async function adpDeskMarks<T extends { status: number; body: unknown }>(pool: SqlPool, answer: T): Promise<T> {
  try {
    const body = answer?.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || answer.status !== 200) return answer;
    const lines = [...(Array.isArray(body.lines) ? body.lines : []), ...(body.line && typeof body.line === 'object' ? [body.line] : [])] as Array<Record<string, unknown>>;
    const ids = [...new Set(lines.map(line => String(line?.id || '').toLowerCase()).filter(isUuid))];
    if (!ids.length || !await adpOn(pool)) return answer;
    const rows = (await pool.query(
      `select i.desk_line_id::text as id from adp_free_items i where i.item = 'weapon' and i.state = 'placed' and i.desk_line_id = any($1::uuid[]) ${FRESH}`, [ids])).rows;
    if (!rows.length) return answer;
    const free = new Set(rows.map(row => String(row.id)));
    const mark = (line: unknown) => (line && typeof line === 'object' && free.has(String((line as Record<string, unknown>).id || '').toLowerCase()) ? { ...(line as Record<string, unknown>), freeAdp: true } : line);
    return {
      ...answer,
      body: { ...body, ...(Array.isArray(body.lines) ? { lines: body.lines.map(mark) } : {}), ...(body.line && typeof body.line === 'object' ? { line: mark(body.line) } : {}) },
    };
  } catch {
    return answer;
  }
}

// ---------------------------------------------------------------------------------------------
// The morning job
// ---------------------------------------------------------------------------------------------

export type DailyDetail = { matched: number; placed: number; hadBefore: number; waiting: number; held: number; noStudent: number; canceledOnOrders: number; leftProgram: number; failed: number };

/**
 * The daily step. It may match a form that has no student, turn an item of a used limit into "had
 * before", and place a form that is fully cleared while auto_place is on. It never charges, refunds,
 * voids, emails, texts, moves a count, approves, confirms a fee, takes a hold off, declines or takes back.
 */
export async function runAdpDaily(pool: SqlPool): Promise<{ partial: boolean; detail: DailyDetail }> {
  const detail: DailyDetail = { matched: 0, placed: 0, hadBefore: 0, waiting: 0, held: 0, noStudent: 0, canceledOnOrders: 0, leftProgram: 0, failed: 0 };
  const settings = await readSettings(pool);
  const { matchStudent } = await import('./program-applications.ts');
  const forms = (await pool.query(
    `select a.id::text as id, a.member_id is null and a.matched_by is distinct from 'staff' as unmatched, a.hold_at is not null as held
       from program_applications a
      where a.same_as is null and exists (select 1 from adp_free_items i where i.application_id = a.id and i.state = 'waiting') ${FRESH}
      order by a.received_at, a.id limit 500`)).rows;
  for (const one of forms) {
    const id = String(one.id);
    try {
      if (one.unmatched) {
        const matched = await withTx(pool, async (client) => {
          const form = (await client.query(
            `select a.email, a.applicant_name, a.location_id from program_applications a where a.id = $1 and a.member_id is null and a.matched_by is distinct from 'staff' for update`, [id])).rows[0];
          if (!form) return false;
          const student = await matchStudent(client, String(form.email), String(form.applicant_name));
          if (!student) return false;
          await client.query(`update program_applications set member_id = $2, matched_by = 'auto', matched_at = now(), updated_at = now() where id = $1`, [id, student.id]);
          await audit(client, ADP_JOB, id, student.locationId, 'matched', { by: 'auto' });
          return true;
        });
        if (matched) detail.matched += 1;
      }
      // A held form is never placed. Its items can still turn into "had before".
      const out = await placeItems(pool, id, ADP_JOB, { place: settings.autoPlace && !one.held });
      detail.placed += out.placed.length;
      detail.hadBefore += out.hadBefore.length;
    } catch {
      detail.failed += 1;
    }
  }
  const counts = (await pool.query(
    `select (select count(*)::int from adp_free_items where state = 'waiting') as waiting,
            (select count(*)::int from program_applications a where a.hold_at is not null and a.same_as is null
                and exists (select 1 from adp_free_items i where i.application_id = a.id and i.state = 'waiting')) as held,
            (select count(*)::int from program_applications a where a.member_id is null and a.same_as is null
                and exists (select 1 from adp_free_items i where i.application_id = a.id and i.state = 'waiting')) as no_student,
            (select count(*)::int from adp_free_items i join pro_shop_desk_lines l on l.id = i.desk_line_id where i.state = 'placed' and l.status = 'canceled') as canceled where true ${FRESH}`)).rows[0];
  detail.waiting = Number(counts.waiting);
  detail.held = Number(counts.held);
  // Forms nobody matched to a student yet. Somebody has to pick the student before anything can be ordered.
  detail.noStudent = Number(counts.no_student);
  detail.canceledOnOrders = Number(counts.canceled);
  const open = (await pool.query(
    `select distinct a.member_id::text as id from adp_free_items i join program_applications a on a.id = i.application_id
       join pro_shop_desk_lines l on l.id = i.desk_line_id
      where i.state = 'placed' and l.status not in ('picked_up', 'canceled') and a.member_id is not null ${FRESH} limit 2000`)).rows.map(row => String(row.id));
  if (open.length) {
    const tier = await onTier(pool, open, ['adp', 'tigers'], chicagoToday());
    detail.leftProgram = open.filter(id => !tier.has(id)).length;
  }
  return { partial: detail.failed > 0, detail };
}

/** The answers of a form that staff compare: size, name for the back, weapon size. */
export function sameAnswers(a: { uniform_size?: unknown; name_on_uniform?: unknown; weapon_size_form?: unknown }, b: { uniform_size?: unknown; name_on_uniform?: unknown; weapon_size_form?: unknown }): boolean {
  const flat = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return flat(a.uniform_size) === flat(b.uniform_size) && flat(a.name_on_uniform) === flat(b.name_on_uniform) && flat(a.weapon_size_form) === flat(b.weapon_size_form);
}

