/**
 * Read-only "safe to cancel GymDesk" report.
 *
 * The cancel click deletes GymDesk immediately and only the owner does it.
 * This module never deletes a row, never calls GymDesk, and never cancels an
 * account. `safeToCancel` is a recommendation the owner reads. It is not a
 * command.
 *
 * Green requires every capture category to be loaded, mig-validate to pass,
 * an off-git archive manifest whose row counts match both the loaded counts
 * and GymDesk's own screens, CIM counts for every school merchant, a reviewed
 * Jan 1–15 window with no skipped or double-charge items, and messaging and
 * Zapier both repointed. The Jan 1–15 figures are evidence the caller supplies.
 * This file does not compute charges.
 */
import { MERCHANT_ROUTES } from './billing.ts';

export const CAPTURE_CATEGORIES = [
  'members',
  'guardians',
  'emergencyContacts',
  'billingSchedules',
  'balances',
  'checkins',
  'rankHistory',
  'cimLinks',
  'payments',
  'bookings',
  'leads',
  'notes',
  'proShop',
  'waiverDocuments',
  'emailOptOuts',
  'smsOptOuts',
] as const;

export type CaptureCategory = (typeof CAPTURE_CATEGORIES)[number];

/** One merchant per school. Go Ninja Verona is included so a zero is explicit. */
export const CIM_MERCHANT_ACCOUNTS = Object.keys(MERCHANT_ROUTES);

export type CategoryLoad = {
  /** The import table was readable. A confirmed zero is still loaded. */
  loaded: boolean;
  rows: number;
};

export type BillingWindowEvidence = {
  from: string;
  to: string;
  skipped: number;
  doubleCharges: number;
};

/**
 * Row counts kept on the box, outside git. `screenCounts` are the numbers read
 * off GymDesk's own screens before anyone clicks cancel.
 */
export type ArchiveManifest = {
  generatedAt: string;
  location: string;
  counts: Partial<Record<CaptureCategory, number>>;
  screenCounts: Partial<Record<CaptureCategory, number>>;
  cimByAccount: Record<string, number>;
  formerMembers: number;
  formerCheckins: number;
  formerRanks: number;
  billingWindow?: BillingWindowEvidence;
  messagingRepointed?: boolean;
  zapierRepointed?: boolean;
};

export type SafeToCancelInput = {
  generatedAt?: string;
  categories: Partial<Record<CaptureCategory, CategoryLoad>>;
  migValidatePass: boolean;
  manifest: ArchiveManifest | null;
  /** Loaded CIM profile counts keyed by school merchant. */
  cimByAccount: Record<string, number>;
  formerMembersLoaded: CategoryLoad;
  formerCheckinsLoaded: CategoryLoad;
  formerRanksLoaded: CategoryLoad;
};

export type CategoryLine = {
  category: CaptureCategory;
  loaded: boolean;
  rows: number;
  manifestRows: number | null;
  screenRows: number | null;
  pass: boolean;
};

export type SafeToCancelCheck = {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
};

export type SafeToCancelReport = {
  generatedAt: string;
  readOnly: true;
  /** This report does not delete anything. */
  deletes: false;
  /** This report does not cancel GymDesk. */
  cancels: false;
  live: false;
  /** Recommendation only. The owner still has to click cancel. */
  safeToCancel: boolean;
  checks: SafeToCancelCheck[];
  categories: CategoryLine[];
};

type QueryClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function manifestOutsideGit(location: string): boolean {
  const value = String(location || '').trim().toLowerCase();
  if (!value) return false;
  if (value === 'git' || value.includes('crm/fixtures') || value.includes('github.com')) return false;
  return true;
}

function categoryLine(
  category: CaptureCategory,
  load: CategoryLoad | undefined,
  manifest: ArchiveManifest | null,
): CategoryLine {
  const loaded = !!load?.loaded;
  const rows = num(load?.rows);
  const manifestRows = manifest && Object.prototype.hasOwnProperty.call(manifest.counts, category)
    ? num(manifest.counts[category])
    : null;
  const screenRows = manifest && Object.prototype.hasOwnProperty.call(manifest.screenCounts, category)
    ? num(manifest.screenCounts[category])
    : null;
  const pass = loaded
    && manifestRows !== null
    && screenRows !== null
    && rows === manifestRows
    && manifestRows === screenRows;
  return { category, loaded, rows, manifestRows, screenRows, pass };
}

function extraLine(load: CategoryLoad, manifestValue: number | null): boolean {
  return !!load.loaded && manifestValue !== null && load.rows === manifestValue;
}

/**
 * Build the report from counts and a manifest. Pure. No database, no network,
 * no delete, no cancel.
 */
export function buildSafeToCancelReport(input: SafeToCancelInput): SafeToCancelReport {
  const manifest = input.manifest;
  const categories = CAPTURE_CATEGORIES.map(category => categoryLine(category, input.categories[category], manifest));
  const categoriesPass = categories.every(line => line.pass);

  const manifestPresent = !!manifest && manifestOutsideGit(manifest.location);
  const screensPass = categoriesPass;

  const expectedAccounts = CIM_MERCHANT_ACCOUNTS;
  const cimMismatches: string[] = [];
  if (!manifest) {
    cimMismatches.push('no manifest');
  } else {
    for (const account of expectedAccounts) {
      const loaded = num(input.cimByAccount[account]);
      const screen = Object.prototype.hasOwnProperty.call(manifest.cimByAccount, account)
        ? num(manifest.cimByAccount[account])
        : null;
      if (screen === null || loaded !== screen) cimMismatches.push(account);
    }
  }

  const window = manifest?.billingWindow;
  let billingPass = false;
  let billingDetail = 'Jan 1–15 billing review is missing. This report does not compute charges.';
  if (window && window.from <= '2027-01-01' && window.to >= '2027-01-15' && window.skipped === 0 && window.doubleCharges === 0) {
    billingPass = true;
    billingDetail = 'No skipped or double-charge items from 2027-01-01 through 2027-01-15. This report did not charge or change billing.';
  } else if (window) {
    billingDetail = `Jan 1–15 review is not clean (skipped ${num(window.skipped)}, double-charge ${num(window.doubleCharges)}). This report did not change billing.`;
  }

  const messagingPass = manifest?.messagingRepointed === true;
  const zapierPass = manifest?.zapierRepointed === true;

  const formerMembersPass = extraLine(
    input.formerMembersLoaded,
    manifest ? manifest.formerMembers : null,
  );
  const formerCheckinsPass = extraLine(
    input.formerCheckinsLoaded,
    manifest ? manifest.formerCheckins : null,
  );
  const formerRanksPass = extraLine(
    input.formerRanksLoaded,
    manifest ? manifest.formerRanks : null,
  );

  const checks: SafeToCancelCheck[] = [
    {
      id: 'categoriesLoaded',
      label: 'Every data category is loaded and matches the archive manifest and GymDesk screens',
      pass: categoriesPass,
      detail: categoriesPass
        ? `${categories.length} categories match.`
        : categories.filter(line => !line.pass).map(line => line.category).join(', '),
    },
    {
      id: 'migValidate',
      label: 'mig-validate passed',
      pass: input.migValidatePass === true,
      detail: input.migValidatePass ? 'Reconciliation passed.' : 'mig-validate has not passed.',
    },
    {
      id: 'archiveManifest',
      label: 'Archive manifest is present and kept outside git',
      pass: manifestPresent,
      detail: manifestPresent
        ? `Manifest dated ${manifest?.generatedAt} at ${manifest?.location}.`
        : 'No off-git archive manifest was supplied.',
    },
    {
      id: 'screenCounts',
      label: 'Manifest row counts match GymDesk screens',
      pass: manifestPresent && screensPass,
      detail: manifestPresent && screensPass
        ? 'Loaded counts, manifest counts, and screen counts agree.'
        : 'Screen counts do not match the loaded rows.',
    },
    {
      id: 'cimAccountCounts',
      label: 'CIM counts match for every school merchant before cancel',
      pass: cimMismatches.length === 0,
      detail: cimMismatches.length === 0
        ? `CIM counts match for ${expectedAccounts.length} school merchants, including Go Ninja Verona.`
        : `CIM count mismatch: ${cimMismatches.join(', ')}.`,
    },
    {
      id: 'billingWindow',
      label: 'No skipped or double-charge items from Jan 1 through Jan 15',
      pass: billingPass,
      detail: billingDetail,
    },
    {
      id: 'messagingRepointed',
      label: 'Messaging is repointed off GymDesk',
      pass: messagingPass,
      detail: messagingPass ? 'Messaging repoint is recorded on the manifest.' : 'Messaging is not recorded as repointed.',
    },
    {
      id: 'zapierRepointed',
      label: 'Zapier is repointed off GymDesk',
      pass: zapierPass,
      detail: zapierPass ? 'Zapier repoint is recorded on the manifest.' : 'Zapier is not recorded as repointed.',
    },
    {
      id: 'formerMembers',
      label: 'Former and inactive members are in the archive',
      pass: formerMembersPass && formerCheckinsPass && formerRanksPass,
      detail: formerMembersPass && formerCheckinsPass && formerRanksPass
        ? `Former members ${input.formerMembersLoaded.rows}, check-ins ${input.formerCheckinsLoaded.rows}, rank rows ${input.formerRanksLoaded.rows}.`
        : 'Former-member, former check-in, or former rank counts do not match the manifest.',
    },
  ];

  return {
    generatedAt: input.generatedAt || new Date().toISOString(),
    readOnly: true,
    deletes: false,
    cancels: false,
    live: false,
    safeToCancel: checks.every(check => check.pass),
    checks,
    categories,
  };
}

const CATEGORY_SQL: Record<CaptureCategory, string> = {
  members: `select count(*)::int as n from crm_private.identity_crosswalk where gymdesk_member_id is not null`,
  guardians: `select count(*)::int as n from guardians`,
  emergencyContacts: `select count(*)::int as n from member_contacts where gymdesk_ref is not null`,
  billingSchedules: `select count(*)::int as n from imported_billing_schedules where source = 'gymdesk'`,
  balances: `select count(*)::int as n from imported_account_balances`,
  checkins: `select count(*)::int as n from imported_checkins`,
  rankHistory: `select count(*)::int as n from imported_rank_history`,
  cimLinks: `select count(*)::int as n from imported_cim_links`,
  payments: `select count(*)::int as n from imported_payments`,
  bookings: `select count(*)::int as n from imported_bookings`,
  leads: `select count(*)::int as n from imported_leads`,
  notes: `select count(*)::int as n from imported_member_notes`,
  proShop: `select count(*)::int as n from imported_pro_shop_sales`,
  waiverDocuments: `select count(*)::int as n from imported_waiver_documents`,
  emailOptOuts: `select count(*)::int as n from imported_message_suppressions where channel = 'email'`,
  smsOptOuts: `select count(*)::int as n from imported_message_suppressions where channel = 'sms'`,
};

async function countQuery(client: QueryClient, sql: string): Promise<CategoryLoad> {
  try {
    const result = await client.query(sql);
    return { loaded: true, rows: num(result.rows[0]?.n) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/does not exist|42P01/i.test(message)) return { loaded: false, rows: 0 };
    throw err;
  }
}

/**
 * Read capture counts. Every statement is a SELECT. A missing archive table
 * is reported as not loaded. Nothing is written.
 */
export async function readSafeToCancelInputs(
  client: QueryClient,
  extras: {
    generatedAt?: string;
    migValidatePass: boolean;
    manifest: ArchiveManifest | null;
  },
): Promise<SafeToCancelInput> {
  const categories = {} as Partial<Record<CaptureCategory, CategoryLoad>>;
  for (const category of CAPTURE_CATEGORIES) {
    const sql = CATEGORY_SQL[category];
    if (!sql.trim().toLowerCase().startsWith('select')) {
      throw new Error('safe-to-cancel count query must be a SELECT');
    }
    categories[category] = await countQuery(client, sql);
  }
  const cimByAccount: Record<string, number> = {};
  for (const account of CIM_MERCHANT_ACCOUNTS) cimByAccount[account] = 0;
  try {
    const cim = await client.query(
      `select location_id, count(*)::int as n from imported_cim_links group by location_id`,
    );
    for (const row of cim.rows) cimByAccount[String(row.location_id)] = num(row.n);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/does not exist|42P01/i.test(message)) throw err;
  }

  const formerMembersLoaded = await countQuery(
    client,
    `select count(*)::int as n from imported_former_members`,
  );
  const formerCheckinsLoaded = await countQuery(
    client,
    `select count(*)::int as n from imported_former_checkins`,
  );
  const formerRanksLoaded = await countQuery(
    client,
    `select count(*)::int as n from imported_former_rank_history`,
  );

  return {
    generatedAt: extras.generatedAt,
    categories,
    migValidatePass: extras.migValidatePass,
    manifest: extras.manifest,
    cimByAccount,
    formerMembersLoaded,
    formerCheckinsLoaded,
    formerRanksLoaded,
  };
}

export function parseArchiveManifest(raw: string | undefined | null): ArchiveManifest | null {
  if (!raw || !raw.trim()) return null;
  try {
    const value = JSON.parse(raw) as ArchiveManifest;
    if (!value || typeof value !== 'object' || typeof value.location !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}
