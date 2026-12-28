/**
 * Cutover payment-profile link.
 * GymDesk member id is not an Authorize.net merchant customer id.
 * A family is linked only by an explicit crosswalk of CIM ids, on the
 * merchant account from MERCHANT_ROUTES. Both Go Ninja schools use the Go Ninja
 * account. DeForest uses the DeForest account. This module does not call the network,
 * does not store a card number, a last-4, or a bank number, and does not
 * submit a charge.
 */
import { merchantAccountFor, MERCHANT_ROUTES } from './billing.ts';
import { locationIdFromName, matchCimProfiles, type CimProfile } from './gymdesk.ts';
import { findCardPayload } from './charge-gate.ts';
import {
  searchSandboxCustomerProfiles,
  selectCimProfile,
  type AuthNetEnv,
  type CimMethodType,
  type SandboxProfile,
} from './authorize.ts';
import { CrmError } from './errors.ts';

export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type ProfileLinkStatus = 'confirmed' | 'needs_staff_confirm';

export type PaymentCrosswalkRow = {
  row: number;
  locationId: string;
  merchantLocationId: string;
  gymdeskMemberId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: CimMethodType;
  expMonth: number | null;
  expYear: number | null;
};

export type CrosswalkRejection = {
  row: number;
  gymdeskMemberId: string;
  reason: 'bad_row' | 'bad_location' | 'bad_method' | 'bad_id' | 'bad_exp' | 'card_not_allowed' | 'cross_merchant' | 'unknown_member' | 'removed_by_family';
  message: string;
};

const FORBIDDEN_HEADERS = new Set([
  'last4',
  'last_4',
  'card_last4',
  'card_number',
  'cardnumber',
  'card',
  'pan',
  'cvv',
  'cvc',
  'account_number',
  'accountnumber',
  'routing_number',
  'routing',
  'bank_account',
  'bank_number',
  'bank_account_number',
]);

const LOCATION_HEADERS = ['location', 'merchant', 'merchant_account', 'merchant_location', 'location_id', 'school'];
const MEMBER_HEADERS = ['gymdesk_member_id', 'member_id', 'gymdesk member id'];
const CUSTOMER_HEADERS = ['customer_profile_id', 'customerprofileid', 'cim_customer_profile_id'];
const PAYMENT_HEADERS = ['payment_profile_id', 'paymentprofileid', 'customer_payment_profile_id'];
const METHOD_HEADERS = ['method_type', 'method', 'profile_type'];
const EXP_MONTH_HEADERS = ['exp_month', 'expmonth', 'expiration_month'];
const EXP_YEAR_HEADERS = ['exp_year', 'expyear', 'expiration_year'];

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(cells => cells.some(cell => cell.trim()));
}

function headerIndex(header: string[], names: string[]) {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function cell(row: string[], index: number) {
  if (index < 0) return '';
  return (row[index] || '').trim();
}

/** School id whose Authorize.net account drafts this location. Empty when unknown. */
export function crosswalkMerchant(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (MERCHANT_ROUTES[trimmed]) return MERCHANT_ROUTES[trimmed];
  const canonical = Object.keys(MERCHANT_ROUTES).find(id => id.toLowerCase() === trimmed.toLowerCase());
  if (canonical) return MERCHANT_ROUTES[canonical];
  const named = locationIdFromName(trimmed);
  if (named && MERCHANT_ROUTES[named]) return MERCHANT_ROUTES[named];
  return '';
}

function methodOf(raw: string): CimMethodType | '' {
  const key = raw.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (key === 'card' || key === 'payment card' || key === 'credit card' || key === 'debit' || key === 'debit card') return 'card';
  if (key === 'bank' || key === 'bank account' || key === 'ach' || key === 'echeck' || key === 'e check' || key === 'checking' || key === 'savings') return 'bank';
  return '';
}

export function parsePaymentCrosswalk(text: string): { rows: PaymentCrosswalkRow[]; rejected: CrosswalkRejection[] } {
  const table = parseCsv(text);
  if (!table.length) {
    throw new CrmError(400, 'bad_csv', 'The payment crosswalk CSV is empty.');
  }
  const header = table[0].map(value => value.trim().toLowerCase());
  const forbidden = header.find(name => FORBIDDEN_HEADERS.has(name));
  if (forbidden) {
    throw new CrmError(400, 'card_not_allowed', 'The crosswalk cannot include a card number, last-4, or bank number.');
  }
  const locationCol = headerIndex(header, LOCATION_HEADERS);
  const memberCol = headerIndex(header, MEMBER_HEADERS);
  const customerCol = headerIndex(header, CUSTOMER_HEADERS);
  const paymentCol = headerIndex(header, PAYMENT_HEADERS);
  const methodCol = headerIndex(header, METHOD_HEADERS);
  if (locationCol < 0 || memberCol < 0 || customerCol < 0 || paymentCol < 0 || methodCol < 0) {
    throw new CrmError(400, 'bad_csv', 'The crosswalk needs location, gymdesk_member_id, customer_profile_id, payment_profile_id, and method_type.');
  }
  const expMonthCol = headerIndex(header, EXP_MONTH_HEADERS);
  const expYearCol = headerIndex(header, EXP_YEAR_HEADERS);
  const rows: PaymentCrosswalkRow[] = [];
  const rejected: CrosswalkRejection[] = [];
  table.slice(1).forEach((raw, index) => {
    const rowNumber = index + 2;
    const gymdeskMemberId = cell(raw, memberCol);
    const record: Record<string, string> = {};
    header.forEach((name, col) => { record[name] = cell(raw, col); });
    if (findCardPayload(record)) {
      rejected.push({
        row: rowNumber,
        gymdeskMemberId,
        reason: 'card_not_allowed',
        message: `Row ${rowNumber} has a card or account number. The crosswalk stores CIM ids only.`,
      });
      return;
    }
    const merchantLocationId = crosswalkMerchant(cell(raw, locationCol));
    if (!merchantLocationId) {
      rejected.push({
        row: rowNumber,
        gymdeskMemberId,
        reason: 'bad_location',
        message: `Row ${rowNumber} does not name a school merchant account.`,
      });
      return;
    }
    const methodType = methodOf(cell(raw, methodCol));
    if (!methodType) {
      rejected.push({
        row: rowNumber,
        gymdeskMemberId,
        reason: 'bad_method',
        message: `Row ${rowNumber} needs method_type card or bank.`,
      });
      return;
    }
    const customerProfileId = cell(raw, customerCol);
    const paymentProfileId = cell(raw, paymentCol);
    if (!/^\d{4,12}$/.test(gymdeskMemberId) || !/^\d{1,12}$/.test(customerProfileId) || !/^\d{1,12}$/.test(paymentProfileId)) {
      rejected.push({
        row: rowNumber,
        gymdeskMemberId,
        reason: 'bad_id',
        message: `Row ${rowNumber} needs a numeric GymDesk member id and numeric CIM profile ids.`,
      });
      return;
    }
    const expMonthRaw = cell(raw, expMonthCol);
    const expYearRaw = cell(raw, expYearCol);
    let expMonth: number | null = null;
    let expYear: number | null = null;
    if (expMonthRaw || expYearRaw) {
      const month = Number(expMonthRaw);
      const year = Number(expYearRaw);
      if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2199) {
        rejected.push({
          row: rowNumber,
          gymdeskMemberId,
          reason: 'bad_exp',
          message: `Row ${rowNumber} has an expiration that is not a month and a four-digit year.`,
        });
        return;
      }
      expMonth = month;
      expYear = year;
    }
    rows.push({
      row: rowNumber,
      locationId: merchantLocationId,
      merchantLocationId,
      gymdeskMemberId,
      customerProfileId,
      paymentProfileId,
      methodType,
      expMonth,
      expYear,
    });
  });
  return { rows, rejected };
}

export type CrosswalkImportResult = {
  linked: {
    row: number;
    gymdeskMemberId: string;
    familyId: string;
    locationId: string;
    customerProfileId: string;
    paymentProfileId: string;
    methodType: CimMethodType;
    linkStatus: 'confirmed';
  }[];
  rejected: CrosswalkRejection[];
  submitted: false;
  charged: false;
};

export type HouseholdMemberRef = {
  memberId: string;
  locationId: string;
  email?: string;
  firebaseFamilyId?: string | null;
  guardianFirst?: string;
  guardianLast?: string;
};

/**
 * Households at one school. Members who share a payer email, a family id, or
 * a guardian at that school are one household. A member at another school is
 * not included, even when the family id matches.
 */
export function householdsAtSchool(members: HouseholdMemberRef[], school: string): string[][] {
  const mine = members.filter(member => member.locationId === school && member.memberId);
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let cursor = id;
    while (parent.get(cursor) && parent.get(cursor) !== cursor) cursor = parent.get(cursor)!;
    parent.set(id, cursor);
    return cursor;
  };
  const unite = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const member of mine) parent.set(member.memberId, member.memberId);
  const claimed = new Map<string, string>();
  const claim = (key: string, memberId: string) => {
    const prev = claimed.get(key);
    if (prev) unite(prev, memberId);
    else claimed.set(key, memberId);
  };
  for (const member of mine) {
    const email = (member.email || '').trim().toLowerCase();
    if (email) claim(`email:${email}`, member.memberId);
    const family = (member.firebaseFamilyId || '').trim();
    if (family) claim(`family:${family}`, member.memberId);
    const first = (member.guardianFirst || '').trim().toLowerCase();
    const last = (member.guardianLast || '').trim().toLowerCase();
    if (first && last) claim(`guardian:${first}|${last}`, member.memberId);
  }
  const groups = new Map<string, string[]>();
  for (const member of mine) {
    const root = find(member.memberId);
    const list = groups.get(root) || [];
    list.push(member.memberId);
    groups.set(root, list);
  }
  return [...groups.values()].filter(ids => ids.length > 1);
}

/** A household is linked when any sibling at that school is on the crosswalk. */
export function expandLinkedMemberIds(direct: Iterable<string>, households: string[][]): Set<string> {
  const linked = new Set(direct);
  for (const group of households) {
    if (group.some(id => linked.has(id))) {
      for (const id of group) linked.add(id);
    }
  }
  return linked;
}

export type CrosswalkLoadScope = {
  /** Only rows for this merchant account are written. Other schools are skipped. */
  merchantLocationId?: string;
  /** Sibling GymDesk ids at the school being loaded. Not used across schools. */
  households?: string[][];
};

/**
 * Writes payment_profiles from exact CIM ids. The row's school must be the
 * membership's merchant account. A profile is not copied onto another school.
 * A sibling at the same school and merchant receives a payment_profile_links
 * row for that sibling's family. The saved profile stays on the first family.
 * A different school or merchant is not linked. Another merchant's rows are
 * not written when a scope is set.
 */
export async function importPaymentCrosswalk(
  client: Queryable,
  csv: string,
  scope: CrosswalkLoadScope = {},
): Promise<CrosswalkImportResult> {
  const parsed = parsePaymentCrosswalk(csv);
  await client.query(`select crm_private.set_actor('import', '', '')`);
  const linked: CrosswalkImportResult['linked'] = [];
  const rejected = [...parsed.rejected];
  const siblingOf = new Map<string, string[]>();
  for (const group of scope.households || []) {
    for (const id of group) siblingOf.set(id, group.filter(other => other !== id));
  }
  /** False when this family took the card off file. An import never puts one back. */
  async function writeProfile(familyId: string, schoolId: string, row: PaymentCrosswalkRow): Promise<boolean> {
    const removed = await client.query(
      `select 1 from payment_method_removals
        where family_id = $1 and merchant_location_id = $2
          and customer_profile_id = $3 and payment_profile_id = $4`,
      [familyId, row.merchantLocationId, row.customerProfileId, row.paymentProfileId],
    );
    if (removed.rowCount) return false;
    // One payer's own card. A link would give it to the whole family.
    const own = await client.query(
      `select true as payers_own from payment_profiles pp join payer_payment_methods o on o.payment_profile_id = pp.id
        where pp.location_id = $1 and pp.customer_profile_id = $2 and pp.payment_profile_id = $3 and pp.family_id is null`,
      [row.merchantLocationId, row.customerProfileId, row.paymentProfileId],
    );
    if (own.rows[0]?.payers_own === true) return true;
    await client.query(
      `insert into payment_profiles
         (location_id, family_id, customer_profile_id, payment_profile_id, method_type, exp_month, exp_year, is_default, environment, link_status)
       values ($1, $2, $3, $4, $5, $6, $7,
               -- A later import never takes over a default the family already has.
               not exists (select 1 from payment_profiles kept
                            where kept.family_id = $2 and kept.location_id = $1
                              and kept.is_default and kept.link_status = 'confirmed'
                              and kept.created_at < now())
                 and not exists (select 1 from payment_profile_links chosen
                                  where chosen.family_id = $2 and chosen.merchant_location_id = $1
                                    and chosen.is_default),
               'sandbox', 'confirmed')
       on conflict (location_id, customer_profile_id, payment_profile_id)
       do update set
         method_type = excluded.method_type,
         exp_month = coalesce(excluded.exp_month, payment_profiles.exp_month),
         exp_year = coalesce(excluded.exp_year, payment_profiles.exp_year),
         link_status = case when payment_profiles.link_status = 'removed' then 'removed' else 'confirmed' end`,
      [row.merchantLocationId, familyId, row.customerProfileId, row.paymentProfileId, row.methodType, row.expMonth, row.expYear],
    );
    await client.query(
      `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id)
       select pp.id, $1, $2, $3
         from payment_profiles pp
        where pp.location_id = $3
          and pp.customer_profile_id = $4
          and pp.payment_profile_id = $5
          and pp.link_status is distinct from 'removed'
       on conflict (profile_id, family_id, location_id) do nothing`,
      [familyId, schoolId, row.merchantLocationId, row.customerProfileId, row.paymentProfileId],
    );
    return true;
  }
  for (const row of parsed.rows) {
    if (scope.merchantLocationId && row.merchantLocationId !== scope.merchantLocationId) continue;
    const memberships = await client.query(
      `select family_id, location_id
       from memberships
       where gymdesk_member_id = $1`,
      [row.gymdeskMemberId],
    );
    if (!memberships.rowCount) {
      rejected.push({
        row: row.row,
        gymdeskMemberId: row.gymdeskMemberId,
        reason: 'unknown_member',
        message: `Row ${row.row} does not match a membership for that GymDesk member id.`,
      });
      continue;
    }
    const home = memberships.rows.find(found => {
      try {
        return merchantAccountFor(String(found.location_id)).merchantLocationId === row.merchantLocationId;
      } catch {
        return false;
      }
    });
    if (!home) {
      rejected.push({
        row: row.row,
        gymdeskMemberId: row.gymdeskMemberId,
        reason: 'cross_merchant',
        message: `Row ${row.row} is not on that membership's merchant account.`,
      });
      continue;
    }
    const familyId = String(home.family_id);
    const schoolId = String(home.location_id);
    if (!await writeProfile(familyId, schoolId, row)) {
      rejected.push({
        row: row.row,
        gymdeskMemberId: row.gymdeskMemberId,
        reason: 'removed_by_family',
        message: `Row ${row.row} is a payment method this family took off file.`,
      });
      continue;
    }
    await client.query(
      `update crm_private.identity_crosswalk
       set customer_profile_id = $3, payment_profile_id = $4
       where gymdesk_member_id = $1 and merchant_location_id = $2`,
      [row.gymdeskMemberId, row.merchantLocationId, row.customerProfileId, row.paymentProfileId],
    );
    for (const siblingId of siblingOf.get(row.gymdeskMemberId) || []) {
      const siblings = await client.query(
        `select family_id, location_id from memberships where gymdesk_member_id = $1 and location_id = $2`,
        [siblingId, schoolId],
      );
      for (const found of siblings.rows) {
        if (String(found.location_id) !== schoolId) continue;
        let siblingMerchant = '';
        try {
          siblingMerchant = merchantAccountFor(String(found.location_id)).merchantLocationId;
        } catch {
          continue;
        }
        if (siblingMerchant !== row.merchantLocationId) continue;
        const siblingFamily = String(found.family_id);
        if (!siblingFamily || siblingFamily === familyId) continue;
        if (!await writeProfile(siblingFamily, schoolId, row)) continue;
        await client.query(
          `update crm_private.identity_crosswalk
           set customer_profile_id = $3, payment_profile_id = $4
           where gymdesk_member_id = $1 and merchant_location_id = $2`,
          [siblingId, row.merchantLocationId, row.customerProfileId, row.paymentProfileId],
        );
      }
    }
    linked.push({
      row: row.row,
      gymdeskMemberId: row.gymdeskMemberId,
      familyId,
      locationId: row.merchantLocationId,
      customerProfileId: row.customerProfileId,
      paymentProfileId: row.paymentProfileId,
      methodType: row.methodType,
      linkStatus: 'confirmed',
    });
  }
  return { linked, rejected, submitted: false, charged: false };
}

export type VaultedProfileInput = {
  /** The school's merchant account id (from merchantAccountFor). */
  merchantLocationId: string;
  familyId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: CimMethodType | null;
  expMonth?: number | null;
  expYear?: number | null;
  isDefault?: boolean;
  brand?: string | null;
  last4?: string | null;
  environment?: 'sandbox' | 'live';
  /** One of two payers. The method is theirs alone: it gets no family, so no bill of the family finds it. */
  owner?: { guardianId: string; assignedBy: string };
};

/** A saved method that already belongs to one payer of a family. */
const someonesOwn = () => new CrmError(409, 'saved_elsewhere', 'That payment method is already saved for somebody else.');

/** storeVaultedProfile for a payer's own method. */
async function storeOwnMethod(client: Queryable, input: VaultedProfileInput, owner: NonNullable<VaultedProfileInput['owner']>, last4: string | null): Promise<{ id: string; shared: boolean }> {
  const row = (await client.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, is_default, environment, link_status)
     values ($1, null, $2, $3, $4, $5, $6, $7, $8, false, $9, 'confirmed')
     on conflict (location_id, customer_profile_id, payment_profile_id) do update set
       method_type = coalesce(excluded.method_type, payment_profiles.method_type), brand = coalesce(excluded.brand, payment_profiles.brand), last4 = coalesce(excluded.last4, payment_profiles.last4),
       exp_month = coalesce(excluded.exp_month, payment_profiles.exp_month), exp_year = coalesce(excluded.exp_year, payment_profiles.exp_year), environment = excluded.environment,
       -- One that was taken off file comes back as this payer's own.
       family_id = case when payment_profiles.link_status = 'removed' then null else payment_profiles.family_id end,
       is_default = case when payment_profiles.link_status = 'removed' then false else payment_profiles.is_default end,
       link_status = 'confirmed', removed_at = null, removed_by = null, gateway_removed_at = null
     returning id::text as id, family_id::text as family_id`,
    [input.merchantLocationId, input.customerProfileId, input.paymentProfileId, input.methodType, input.brand ?? null, last4, input.expMonth ?? null, input.expYear ?? null,
      input.environment === 'live' ? 'live' : 'sandbox'],
  )).rows[0];
  const taken = (await client.query(`select 1 from payer_payment_methods where payment_profile_id = $1 and (family_id, guardian_id) <> ($2::uuid, $3::uuid)`, [row.id, input.familyId, owner.guardianId])).rowCount;
  if (taken || (row.family_id && row.family_id !== input.familyId)) throw someonesOwn();
  await client.query(
    `insert into payer_payment_methods (payment_profile_id, family_id, guardian_id, is_default, assigned_by) values ($1, $2, $3, false, $4)
     on conflict (payment_profile_id, family_id) do update set assigned_by = excluded.assigned_by, assigned_at = now()`,
    [row.id, input.familyId, owner.guardianId, owner.assignedBy],
  );
  if (input.isDefault ?? true) {
    await client.query(
      `update payer_payment_methods o set is_default = o.payment_profile_id = $3 from payment_profiles pp
        where pp.id = o.payment_profile_id and pp.location_id = $4 and o.family_id = $1 and o.guardian_id = $2`,
      [input.familyId, owner.guardianId, row.id, input.merchantLocationId],
    );
  }
  await client.query(
    `delete from payment_method_removals where family_id = $1 and merchant_location_id = $2 and customer_profile_id = $3 and payment_profile_id = $4`,
    [input.familyId, input.merchantLocationId, input.customerProfileId, input.paymentProfileId],
  );
  return { id: String(row.id), shared: false };
}

/**
 * SQL fragment: this family picked this shared card as its default. `pp` is payment_profiles.
 * Feeds `linkDefault` in chosenDefault.
 */
export function linkDefaultSql(familySql: string, profileAlias = 'pp'): string {
  return `exists (
    select 1 from payment_profile_links dl
     where dl.profile_id = ${profileAlias}.id
       and dl.family_id = ${familySql}
       and dl.merchant_location_id = ${profileAlias}.location_id
       and dl.is_default
  )`;
}

/** Leave a family with no default at one school, before marking the new one. */
export async function clearFamilyDefault(client: Queryable, familyId: string, merchantLocationId: string): Promise<void> {
  await client.query(
    `update payment_profiles set is_default = false where family_id = $1 and location_id = $2 and is_default`,
    [familyId, merchantLocationId],
  );
  await client.query(
    `update payment_profile_links set is_default = false where family_id = $1 and merchant_location_id = $2 and is_default`,
    [familyId, merchantLocationId],
  );
}

/**
 * Persist a freshly vaulted CIM customer+payment profile into `payment_profiles`,
 * the same table and conflict key the charge path reads. The ids come from
 * Authorize.net `createCustomerProfile`. No card number or bank number is stored.
 * last4 is four digits when the gateway returned a masked number.
 *
 * Saving is the only thing that brings a removed method back. A method another family
 * already has keeps its owner, and this family is linked to it instead. Several
 * statements: pass a transaction client.
 */
export async function storeVaultedProfile(client: Queryable, input: VaultedProfileInput): Promise<{ id: string; shared: boolean }> {
  if (!/^\d{1,12}$/.test(input.customerProfileId) || !/^\d{1,12}$/.test(input.paymentProfileId)) {
    throw new CrmError(400, 'profile_required', 'A numeric CIM customer and payment profile id are required.');
  }
  const last4 = input.last4 && /^[0-9]{4}$/.test(input.last4) ? input.last4 : null;
  const environment = input.environment === 'live' ? 'live' : 'sandbox';
  if (input.owner) return storeOwnMethod(client, input, input.owner, last4);
  const makeDefault = input.isDefault ?? true;
  // Billing charges the default, so a family has one per merchant account.
  if (makeDefault) {
    // One change at a time per family, as in payment-method-service.ts, so two cards saved at once cannot both be the default.
    await client.query('select 1 from families where id = $1 for no key update', [input.familyId]);
    await clearFamilyDefault(client, input.familyId, input.merchantLocationId);
  }
  const saved = (await client.query(
    `insert into payment_profiles
       (location_id, family_id, customer_profile_id, payment_profile_id, method_type, brand, last4, exp_month, exp_year, is_default, environment, link_status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'confirmed')
     on conflict (location_id, customer_profile_id, payment_profile_id)
     do update set
       method_type = coalesce(excluded.method_type, payment_profiles.method_type),
       brand = coalesce(excluded.brand, payment_profiles.brand),
       last4 = coalesce(excluded.last4, payment_profiles.last4),
       exp_month = coalesce(excluded.exp_month, payment_profiles.exp_month),
       exp_year = coalesce(excluded.exp_year, payment_profiles.exp_year),
       is_default = payment_profiles.is_default
         or (excluded.is_default
             and (payment_profiles.family_id = excluded.family_id or payment_profiles.link_status = 'removed')),
       environment = excluded.environment,
       family_id = case when payment_profiles.link_status = 'removed' then excluded.family_id else payment_profiles.family_id end,
       link_status = 'confirmed',
       removed_at = null,
       removed_by = null,
       gateway_removed_at = null
     returning id, family_id`,
    [
      input.merchantLocationId,
      input.familyId,
      input.customerProfileId,
      input.paymentProfileId,
      input.methodType,
      input.brand ?? null,
      last4,
      input.expMonth ?? null,
      input.expYear ?? null,
      makeDefault,
      environment,
    ],
  )).rows[0];
  const id = String(saved?.id || '');
  const shared = !!saved && String(saved.family_id) !== input.familyId;
  // One payer's private card has no family. A link would give it to the whole family.
  if (saved && saved.family_id == null) throw someonesOwn();
  if (shared) {
    const linked = await client.query(
      `insert into payment_profile_links (profile_id, family_id, location_id, merchant_location_id, is_default)
       select $1, $2, mr.location_id, mr.merchant_location_id, $4
         from merchant_routes mr
        where mr.merchant_location_id = $3
          and exists (select 1 from memberships ms where ms.family_id = $2 and ms.location_id = mr.location_id)
       on conflict (profile_id, family_id, location_id)
       do update set is_default = payment_profile_links.is_default or excluded.is_default`,
      [id, input.familyId, input.merchantLocationId, makeDefault],
    );
    if (!linked.rowCount) {
      throw new CrmError(409, 'saved_elsewhere', 'That payment method is already saved for another family.');
    }
  }
  await client.query(
    `delete from payment_method_removals
      where family_id = $1 and merchant_location_id = $2
        and customer_profile_id = $3 and payment_profile_id = $4`,
    [input.familyId, input.merchantLocationId, input.customerProfileId, input.paymentProfileId],
  );
  return { id, shared };
}

export type HouseholdForLink = {
  familyId: string;
  locationId: string;
  memberIds: string[];
};

/** One search per school the family attends. Member ids are everyone in the household. */
export function householdsForLink(rows: { familyId: string; locationId: string; memberId: string }[]): HouseholdForLink[] {
  const byFamily = new Map<string, { locations: Set<string>; memberIds: Set<string> }>();
  for (const row of rows) {
    const memberId = row.memberId.trim();
    if (!row.familyId || !row.locationId || !memberId) continue;
    let group = byFamily.get(row.familyId);
    if (!group) {
      group = { locations: new Set(), memberIds: new Set() };
      byFamily.set(row.familyId, group);
    }
    group.locations.add(row.locationId);
    group.memberIds.add(memberId);
  }
  const out: HouseholdForLink[] = [];
  for (const [familyId, group] of byFamily) {
    for (const locationId of group.locations) {
      out.push({ familyId, locationId, memberIds: [...group.memberIds] });
    }
  }
  return out;
}

export type ProfileProposal = {
  familyId: string;
  locationId: string;
  merchantLocationId: string;
  matchedMemberId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: CimMethodType | null;
  linkStatus: 'needs_staff_confirm';
};

/**
 * When the crosswalk has no row for a household, search the sandbox CIM list
 * for any member id in that household, on that school's merchant only.
 * Proposals are needs_staff_confirm. They are not links.
 * An id that is only a neighbor of a member id (member id plus or minus one)
 * is not searched unless that id belongs to someone in the household.
 */
export function proposeUnlinkedProfiles(input: {
  env: AuthNetEnv;
  households: HouseholdForLink[];
  profiles: SandboxProfile[];
  crosswalkMemberIds: string[];
}): ProfileProposal[] {
  const linked = new Set(input.crosswalkMemberIds.map(id => id.trim()).filter(Boolean));
  const proposals: ProfileProposal[] = [];
  const seen = new Set<string>();
  for (const household of input.households) {
    if (household.memberIds.some(id => linked.has(id))) continue;
    let merchantLocationId = '';
    try {
      merchantLocationId = merchantAccountFor(household.locationId).merchantLocationId;
    } catch {
      continue;
    }
    const found = searchSandboxCustomerProfiles(input.env, input.profiles, household.memberIds);
    for (const profile of found) {
      if (profile.locationId !== merchantLocationId) continue;
      for (const payment of profile.paymentProfiles) {
        const paymentProfileId = payment.customerPaymentProfileId;
        if (!paymentProfileId) continue;
        const key = `${household.familyId}|${merchantLocationId}|${profile.customerProfileId}|${paymentProfileId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        proposals.push({
          familyId: household.familyId,
          locationId: household.locationId,
          merchantLocationId,
          matchedMemberId: profile.merchantCustomerId,
          customerProfileId: profile.customerProfileId,
          paymentProfileId,
          methodType: payment.methodType === 'card' || payment.methodType === 'bank' ? payment.methodType : null,
          linkStatus: 'needs_staff_confirm',
        });
      }
    }
  }
  return proposals;
}

/** Stores proposals. A confirmed row stays confirmed, and a removed one stays removed. */
export async function saveProfileProposals(client: Queryable, proposals: ProfileProposal[]) {
  await client.query(`select crm_private.set_actor('import', '', '')`);
  for (const proposal of proposals) {
    if (proposal.linkStatus !== 'needs_staff_confirm') continue;
    await client.query(
      `insert into payment_profiles
         (location_id, family_id, customer_profile_id, payment_profile_id, method_type, is_default, environment, link_status)
       values ($1, $2, $3, $4, $5, false, 'sandbox', $6)
       on conflict (location_id, customer_profile_id, payment_profile_id)
       do update set
         method_type = coalesce(payment_profiles.method_type, excluded.method_type),
         link_status = case
           when payment_profiles.link_status in ('confirmed', 'removed') then payment_profiles.link_status
           else excluded.link_status
         end`,
      [
        proposal.merchantLocationId,
        proposal.familyId,
        proposal.customerProfileId,
        proposal.paymentProfileId,
        proposal.methodType,
        'needs_staff_confirm',
      ],
    );
  }
  return { saved: proposals.length, submitted: false as const, charged: false as const };
}

export type StoredChargeProfile = {
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: CimMethodType | null;
  linkStatus: ProfileLinkStatus | null;
};

/**
 * The profile a draft may charge. Confirmed rows on this merchant only.
 * There is no member-id argument and no merchant-customer-id lookup.
 */
export function resolveLinkedChargeProfile(input: {
  merchantLocationId: string;
  autopayMethod: CimMethodType | null;
  profiles: StoredChargeProfile[];
}): { linked: true; customerProfileId: string; paymentProfileId: string; methodType: CimMethodType | null }
  | { linked: false; reason: 'no_linked_profile' | 'cross_merchant' } {
  const confirmed = input.profiles.filter(profile => profile.linkStatus === 'confirmed' && profile.paymentProfileId);
  const here = confirmed.filter(profile => profile.locationId === input.merchantLocationId);
  if (!here.length) {
    const elsewhere = confirmed.some(profile => profile.locationId !== input.merchantLocationId);
    return { linked: false, reason: elsewhere ? 'cross_merchant' : 'no_linked_profile' };
  }
  const picked = selectCimProfile(here, input.autopayMethod);
  if (!picked) return { linked: false, reason: 'no_linked_profile' };
  return {
    linked: true,
    customerProfileId: picked.customerProfileId,
    paymentProfileId: picked.paymentProfileId,
    methodType: picked.methodType ?? null,
  };
}

/** A card is usable through the end of its expiration month. A missing date is not treated as expired. */
export function cardIsExpired(expMonth: number | null | undefined, expYear: number | null | undefined, on: string): boolean {
  if (expMonth == null || expYear == null) return false;
  const month = Number(expMonth);
  const year = Number(expYear);
  if (!Number.isInteger(month) || !Number.isInteger(year) || month < 1 || month > 12) return true;
  const billYear = Number(on.slice(0, 4));
  const billMonth = Number(on.slice(5, 7));
  if (!billYear || !billMonth) return false;
  if (year < billYear) return true;
  if (year === billYear && month < billMonth) return true;
  return false;
}

function profileIdRank(id: string): bigint {
  return /^\d{1,12}$/.test(id) ? BigInt(id) : -1n;
}

/**
 * The saved payment a draft may use. Highest gateway payment profile id wins.
 * An expired card is skipped. A profile on another merchant is skipped.
 * Bank rows are not dropped for a missing expiration.
 */
export function pickSavedPayment<T extends {
  paymentProfileId?: string | null;
  methodType?: CimMethodType | null;
  expMonth?: number | null;
  expYear?: number | null;
  locationId: string;
}>(profiles: T[], input: {
  merchantLocationId: string;
  autopayMethod: CimMethodType | null;
  on: string;
}): T | null {
  const here = profiles.filter(row => row.locationId === input.merchantLocationId && !!row.paymentProfileId);
  const live = here.filter(row => row.methodType === 'bank' || !cardIsExpired(row.expMonth, row.expYear, input.on));
  const ranked = [...live].sort((a, b) => {
    const left = profileIdRank(String(b.paymentProfileId));
    const right = profileIdRank(String(a.paymentProfileId));
    if (left === right) return 0;
    return left > right ? 1 : -1;
  });
  return selectCimProfile(ranked, input.autopayMethod);
}

/**
 * The one method this family charges by default, or null when nobody has chosen one.
 * Every reader uses this rule. A shared card the family itself picked (linkDefault)
 * wins alone, whatever its owner marked. Otherwise the family's own default beats one
 * shared from another family. The GymDesk import marked every method it loaded, so
 * several marks together are not a choice.
 */
export function chosenDefault<T extends { isDefault?: boolean; shared?: boolean; linkDefault?: boolean }>(profiles: T[]): T | null {
  const picked = profiles.filter(row => row.shared && row.linkDefault);
  if (picked.length) return picked.length === 1 ? picked[0] : null;
  const marked = profiles.filter(row => row.isDefault);
  const own = marked.filter(row => !row.shared);
  const chosen = own.length ? own : marked;
  return chosen.length === 1 ? chosen[0] : null;
}

/**
 * The method marked Default is the one charged, whatever type the membership names.
 * When that card has expired nothing is picked, so staff can ask for a new one and no
 * other method is charged in its place.
 *
 * With no single default: the preferred saved method, or the other method when that one is missing.
 * A bank membership with no usable bank profile uses a non-expired card.
 * A card membership with no usable card uses a bank profile.
 * fallbackFrom is the membership method when the other profile is used.
 * Null profile means neither method is usable.
 */
export function pickPaymentWithFallback<T extends {
  paymentProfileId?: string | null;
  methodType?: CimMethodType | null;
  expMonth?: number | null;
  expYear?: number | null;
  locationId: string;
  isDefault?: boolean;
  /** Saved by another family and shared with this one. */
  shared?: boolean;
  /** Shared, and this family chose it as its default. */
  linkDefault?: boolean;
}>(profiles: T[], input: {
  merchantLocationId: string;
  autopayMethod: CimMethodType | null;
  on: string;
}): { profile: T | null; method: CimMethodType | null; fallbackFrom: CimMethodType | null } {
  const preferred = input.autopayMethod;
  const chosen = chosenDefault(profiles.filter(row => row.locationId === input.merchantLocationId && !!row.paymentProfileId));
  if (chosen) {
    const method = chosen.methodType || preferred;
    if (method !== 'bank' && cardIsExpired(chosen.expMonth, chosen.expYear, input.on)) {
      return { profile: null, method, fallbackFrom: null };
    }
    return { profile: chosen, method, fallbackFrom: preferred && method !== preferred ? preferred : null };
  }
  const primary = pickSavedPayment(profiles, input);
  if (primary) {
    const method = primary.methodType === 'bank' || primary.methodType === 'card'
      ? primary.methodType
      : preferred;
    return { profile: primary, method, fallbackFrom: null };
  }
  if (preferred !== 'card' && preferred !== 'bank') {
    return { profile: null, method: null, fallbackFrom: null };
  }
  const other: CimMethodType = preferred === 'bank' ? 'card' : 'bank';
  const fallback = pickSavedPayment(profiles, { ...input, autopayMethod: other });
  if (!fallback) return { profile: null, method: preferred, fallbackFrom: null };
  const method = fallback.methodType === 'bank' || fallback.methodType === 'card' ? fallback.methodType : other;
  if (method !== other) return { profile: null, method: preferred, fallbackFrom: null };
  return { profile: fallback, method, fallbackFrom: preferred };
}

/**
 * SQL fragment. `pp` is payment_profiles and `ms` is memberships.
 * The profile serves the membership when it is on that school's merchant and
 * either owns the family or has a same-school link.
 */
export function profileServesMembershipSql(profileAlias = 'pp', membershipAlias = 'ms'): string {
  return `${profileAlias}.location_id = (select mr.merchant_location_id from merchant_routes mr where mr.location_id = ${membershipAlias}.location_id)
    and (
      ${profileAlias}.family_id = ${membershipAlias}.family_id
      or exists (
        select 1 from payment_profile_links ppl
        where ppl.profile_id = ${profileAlias}.id
          and ppl.family_id = ${membershipAlias}.family_id
          and ppl.location_id = ${membershipAlias}.location_id
          and ppl.merchant_location_id = ${profileAlias}.location_id
      )
    )`;
}

// ---------------------------------------------------------------------------
// Cutover family → CIM profile mapping (mig-cim-link).
//
// This produces the household/member → Authorize.net CIM profile mapping the
// cutover needs, WITHOUT a network call and WITHOUT any card data. It builds on
// matchCimProfiles (gymdesk.ts), which pairs a migrated member to the CIM
// customer profile whose merchantCustomerId equals that member's GymDesk id on
// the same school. A matched profile that carries a paymentProfileId is a usable
// link; a member with no profile, or a profile with no stored payment method, is
// an explicit UNLINKED outcome (never fabricated) so mig-cards and mig-validate
// can act on it. Only opaque CIM ids and masked metadata (brand, last-4, exp)
// are carried — never a PAN, never a charge.
// ---------------------------------------------------------------------------

/** A CIM export entry the normalizer could not accept, with the raw index. */
export type CimProfileRejection = {
  index: number;
  merchantCustomerId: string;
  reason: 'bad_shape' | 'bad_location' | 'bad_customer_id' | 'bad_merchant_id' | 'bad_payment_id' | 'bad_last4' | 'card_not_allowed';
  message: string;
};

const CANONICAL_MERCHANT_IDS = new Set(Object.keys(MERCHANT_ROUTES));

function cleanLast4(raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  return /^[0-9]{4}$/.test(value) ? value : null;
}

function cleanExp(raw: unknown, lo: number, hi: number): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
}

/**
 * Validate and canonicalize a raw CIM export (the offline GymDesk → Authorize.net
 * customer-profile list). Each accepted entry is a CimProfile with a canonical
 * location id and opaque numeric profile ids; a `last4` is kept only when it is
 * exactly four digits (a longer, PAN-looking value rejects the entry). A profile
 * carrying any card payload is rejected outright. No entry is ever defaulted.
 */
export function normalizeCimProfiles(raw: unknown): { profiles: CimProfile[]; rejected: CimProfileRejection[] } {
  const list = Array.isArray(raw) ? raw : [];
  const profiles: CimProfile[] = [];
  const rejected: CimProfileRejection[] = [];
  list.forEach((entry, index) => {
    const record = (entry && typeof entry === 'object') ? (entry as Record<string, unknown>) : null;
    if (!record) {
      rejected.push({ index, merchantCustomerId: '', reason: 'bad_shape', message: `Profile ${index} is not an object.` });
      return;
    }
    const merchantCustomerId = String(record.merchantCustomerId ?? '').trim();
    if (findCardPayload(record)) {
      rejected.push({ index, merchantCustomerId, reason: 'card_not_allowed', message: `Profile ${index} carries a card or account number. CIM links store ids only.` });
      return;
    }
    const rawLoc = String(record.locationId ?? '').trim();
    const locationId = CANONICAL_MERCHANT_IDS.has(rawLoc) ? rawLoc : locationIdFromName(rawLoc);
    if (!locationId || !CANONICAL_MERCHANT_IDS.has(locationId)) {
      rejected.push({ index, merchantCustomerId, reason: 'bad_location', message: `Profile ${index} does not name a canonical school.` });
      return;
    }
    const customerProfileId = String(record.customerProfileId ?? '').trim();
    if (!/^[0-9]{1,12}$/.test(customerProfileId)) {
      rejected.push({ index, merchantCustomerId, reason: 'bad_customer_id', message: `Profile ${index} needs a numeric customer profile id.` });
      return;
    }
    if (!/^[0-9]{4,12}$/.test(merchantCustomerId)) {
      rejected.push({ index, merchantCustomerId, reason: 'bad_merchant_id', message: `Profile ${index} needs a numeric GymDesk merchant customer id.` });
      return;
    }
    const paymentRaw = record.paymentProfileId;
    let paymentProfileId: string | null = null;
    if (paymentRaw != null && String(paymentRaw).trim() !== '') {
      const value = String(paymentRaw).trim();
      if (!/^[0-9]{1,12}$/.test(value)) {
        rejected.push({ index, merchantCustomerId, reason: 'bad_payment_id', message: `Profile ${index} has a non-numeric payment profile id.` });
        return;
      }
      paymentProfileId = value;
    }
    // A last4 that is present but not exactly four digits is treated as a PAN
    // leak and rejects the entry rather than silently dropping it.
    const rawLast4 = record.last4;
    if (rawLast4 != null && String(rawLast4).trim() !== '' && cleanLast4(rawLast4) === null) {
      rejected.push({ index, merchantCustomerId, reason: 'bad_last4', message: `Profile ${index} has a last-4 that is not exactly four digits.` });
      return;
    }
    const methodType = record.methodType === 'card' || record.methodType === 'bank' ? record.methodType : null;
    profiles.push({
      locationId,
      customerProfileId,
      merchantCustomerId,
      paymentProfileId,
      brand: record.brand != null && String(record.brand).trim() !== '' ? String(record.brand).trim() : null,
      methodType,
      last4: cleanLast4(rawLast4),
      expMonth: cleanExp(record.expMonth, 1, 12),
      expYear: cleanExp(record.expYear, 2000, 2199),
    });
  });
  return { profiles, rejected };
}

export type CimLinkState = 'linked' | 'unlinked';
export type CimUnlinkedReason = 'no_profile' | 'no_payment_method';

/** The mapping decided for one migrated member: a usable CIM link, or why not. */
export type CimLinkPlanRow = {
  gymdeskMemberId: string;
  locationId: string;
  linkState: CimLinkState;
  unlinkedReason: CimUnlinkedReason | null;
  customerProfileId: string | null;
  paymentProfileId: string | null;
  methodType: CimMethodType | null;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
};

/**
 * Pure household/member → CIM profile mapping. Given the migrated members (their
 * numeric GymDesk id and canonical school) and the normalized CIM export, decide
 * each member's link:
 *  - a matched profile WITH a payment profile id → `linked`, carrying the
 *    customer/payment profile ids and masked brand/last-4/exp;
 *  - a matched profile with NO payment method → `unlinked` (`no_payment_method`),
 *    keeping the customer profile id for reference but no chargeable method;
 *  - no matching profile → `unlinked` (`no_profile`), nothing fabricated.
 * `orphanProfiles` are CIM customer profiles that matched no migrated member
 * (for mig-validate). This function never calls the network and stores no card.
 */
export function planCimLinks(
  members: { memberId: string; locationId: string }[],
  profiles: CimProfile[],
): { rows: CimLinkPlanRow[]; orphanProfiles: string[] } {
  const report = matchCimProfiles(members, profiles);
  const matchByMember = new Map(report.matched.map(m => [m.memberId, m]));
  const noProfile = new Set(report.memberWithoutProfile);
  const rows: CimLinkPlanRow[] = [];
  for (const member of members) {
    const match = matchByMember.get(member.memberId);
    if (match) {
      const linked = match.hasPaymentMethod && !!match.paymentProfileId;
      rows.push({
        gymdeskMemberId: member.memberId,
        locationId: member.locationId,
        linkState: linked ? 'linked' : 'unlinked',
        unlinkedReason: linked ? null : 'no_payment_method',
        customerProfileId: match.customerProfileId,
        paymentProfileId: linked ? match.paymentProfileId : null,
        methodType: match.methodType,
        brand: match.brand,
        last4: match.last4,
        expMonth: match.expMonth,
        expYear: match.expYear,
      });
    } else if (noProfile.has(member.memberId)) {
      rows.push({
        gymdeskMemberId: member.memberId,
        locationId: member.locationId,
        linkState: 'unlinked',
        unlinkedReason: 'no_profile',
        customerProfileId: null,
        paymentProfileId: null,
        methodType: null,
        brand: null,
        last4: null,
        expMonth: null,
        expYear: null,
      });
    }
  }
  return { rows, orphanProfiles: report.profileWithoutMember };
}
