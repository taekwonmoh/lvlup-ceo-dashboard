/**
 * Newsletters for a bot key (Grok, Claude or any other agent). Off until three switches are on:
 * bot_access, newsletter_studio and newsletter_bot. See docs/crm/NEWSLETTER-FOR-AGENTS.md.
 *
 *   GET   /v1/bot/newsletters/about            what this key may do, the limits, the block kinds
 *   GET   /v1/bot/newsletters/audience/options the programs, ranks and groups an audience can name
 *   GET   /v1/bot/newsletters                  this key's newsletters
 *   POST  /v1/bot/newsletters                  a new one, from blocks
 *   GET   /v1/bot/newsletters/:id              one, as blocks
 *   PATCH /v1/bot/newsletters/:id              change it
 *   PUT   /v1/bot/newsletters/images           upload one picture (the bytes, as the studio does)
 *   POST  /v1/bot/newsletters/:id/preview      the email as it will be sent, in HTML and plain text
 *   POST  /v1/bot/newsletters/:id/test         one test copy, to the person who made the key
 *   POST  /v1/bot/newsletters/:id/send         to families. Refused while newsletter_bot_send is off
 *
 * A newsletter made here is an ordinary studio draft: a person opens it in the studio, changes it
 * and sends it. What a bot reads back is that same draft, whatever the person changed.
 *
 * A key sees only the newsletters it made. It reads no family's name or address: a preview is
 * filled in for a made-up person and gives counts only.
 */
import { createHash } from 'node:crypto';
import { auditBot, botAsStaff, botCan, type BotActor } from './bot-auth.ts';
import { SIDE_LOCATIONS, type Side } from './brand-side.ts';
import { PICTURE_MAX, savePicture } from './email-pictures.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { audienceOptions, planAudience, readAudience, SCHOOL_NAMES, type NewsletterAudience } from './newsletter-audience.ts';
import { BLOCK_TYPES, COLUMN_WIDTH, DOC_LIMITS, IMAGE_MIN_WIDTH, NAME_TAGS, NEWSLETTER_DOC_VERSION, parseBlocks, readDoc, type NewsletterBlock, type Problem } from './newsletter-doc.ts';
import { NEWSLETTER_BOT_FLAG, NEWSLETTER_BOT_SEND_FLAG, newsletterStudioOn, newsletterSwitchOn } from './newsletter-flag.ts';
import { cidForImage, deliveredParts } from './newsletter-render.ts';
import { imageIdsInHtml, NEWSLETTER_FONTS, newsletterPlainText } from './newsletter-sanitize.ts';
import { queueNewsletterSend, readHtml, sendNewsletterTest } from './newsletter-studio.ts';
import { emailChannelEnabled, outboundRestricted, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { isUuid, type SqlPool } from './query.ts';

type Answer = { status: number; body: unknown };
type Row = Record<string, any>;

export type NewsletterBotInput = {
  method: string;
  parts: string[];
  search: URLSearchParams;
  bot: BotActor;
  body: Record<string, unknown>;
  rawBody?: Uint8Array;
  contentType?: string;
  pool: SqlPool;
  env: OutboundEnv & { CRM_TOKEN_SECRET?: string };
  deps?: OutboundDeps;
  now?: Date;
};

export function isBotNewsletterPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'bot' && parts[2] === 'newsletters';
}

export function isBotNewsletterImageUpload(method: string, parts: string[]): boolean {
  return method === 'PUT' && isBotNewsletterPath(parts) && parts[3] === 'images' && parts.length === 4;
}

/**
 * The most one key may do in 24 hours. A model that loops must not fill the database with pictures,
 * the owner's inbox with tests, or a family's inbox with newsletters.
 */
export const BOT_DAY_LIMITS = { pictures: 40, newsletters: 30, tests: 20, sends: 2 } as const;

async function underDayLimit(pool: SqlPool, bot: BotActor, what: keyof typeof BOT_DAY_LIMITS): Promise<void> {
  const sql = what === 'pictures' ? `select count(*)::int as n from newsletter_studio_images where created_by = $1 and created_at > now() - interval '24 hours'`
    : what === 'newsletters' ? `select count(*)::int as n from newsletter_studio_drafts where created_by = $1 and created_at > now() - interval '24 hours'`
    : `select count(*)::int as n from crm_bot_audit where bot_id = $1 and action = '${what === 'tests' ? 'bot_newsletter_test' : 'bot_newsletter_send'}' and at > now() - interval '24 hours'`;
  const used = Number((await pool.query(sql, [what === 'pictures' || what === 'newsletters' ? bot.email : bot.id])).rows[0]?.n || 0);
  if (used < BOT_DAY_LIMITS[what]) return;
  const said = {
    pictures: `This key uploaded ${used} pictures in the last 24 hours, and ${BOT_DAY_LIMITS.pictures} is the most. Use a picture that is already uploaded, or wait.`,
    newsletters: `This key made ${used} newsletters in the last 24 hours, and ${BOT_DAY_LIMITS.newsletters} is the most. Change one it already made with PATCH, or wait.`,
    tests: `This key sent ${used} tests in the last 24 hours, and ${BOT_DAY_LIMITS.tests} is the most. Use the preview to check the newsletter, or wait.`,
    sends: `This key sent ${used} newsletters to families in the last 24 hours, and ${BOT_DAY_LIMITS.sends} is the most. A person can send this one from the studio.`,
  }[what];
  throw new CrmError(429, 'bot_day_limit', said);
}

/** A made-up person, so no family's name is merged into what a bot reads. */
const SAMPLE = { first: 'Alex', last: 'Example', familyLast: 'Example', name: 'Alex Example' };
/** The audience fields a bot may set. It may not pick single people: it does not know who they are. */
const AUDIENCE_FIELDS = ['locationIds', 'includeMembers', 'includeLeads', 'programs', 'ranks', 'presets', 'leadStatuses', 'groupIds'];

/** What was sent has problems. Each says where it is and what to do, so a model can fix it and try again. */
function refuse(problems: Problem[]): Answer {
  return {
    status: 400,
    body: {
      error: {
        code: 'bad_newsletter',
        message: problems.length === 1 ? problems[0].problem : `The newsletter has ${problems.length} problems. Fix each one and send it again.`,
        problems,
      },
    },
  };
}

function sidesOfBot(bot: BotActor): Side[] {
  return (['lvlup', 'goninja'] as Side[]).filter(side => SIDE_LOCATIONS[side].some(id => bot.locationIds.includes(id)));
}

function sideName(side: string): string {
  return side === 'goninja' ? 'Go Ninja' : 'LVLUP';
}

/** The side a newsletter is for. A key with schools on one side only can leave it out. */
function readBrand(value: unknown, bot: BotActor, problems: Problem[], fallback?: string): Side | null {
  const sides = sidesOfBot(bot);
  const asked = value === undefined || value === null ? fallback : String(value);
  if (asked === undefined) {
    if (sides.length === 1) return sides[0];
    problems.push({ at: 'brand', problem: 'Say which side this newsletter is for: "brand": "lvlup" or "brand": "goninja".' });
    return null;
  }
  if (asked !== 'lvlup' && asked !== 'goninja') {
    problems.push({ at: 'brand', problem: '"brand" is "lvlup" or "goninja".' });
    return null;
  }
  if (!sides.includes(asked)) {
    problems.push({ at: 'brand', problem: `This key has no ${sideName(asked)} school, so it cannot write a ${sideName(asked)} newsletter.` });
    return null;
  }
  return asked;
}

/**
 * Who the newsletter is for. Only the key's own schools, and only schools of the newsletter's side:
 * a Go Ninja newsletter never goes to LVLUP families and the reverse.
 */
function readBotAudience(value: unknown, bot: BotActor, brand: Side, problems: Problem[]): NewsletterAudience | null {
  const mine = SIDE_LOCATIONS[brand].filter(id => bot.locationIds.includes(id));
  const bag = value === undefined || value === null ? {} : value;
  if (typeof bag !== 'object' || Array.isArray(bag)) {
    problems.push({ at: 'audience', problem: '"audience" is an object like { "locationIds": ["verona"], "includeMembers": true }.' });
    return null;
  }
  const count = problems.length;
  const given = bag as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (key === 'memberIds' || key === 'leadIds') {
      if (Array.isArray(given[key]) && !(given[key] as unknown[]).length) continue;
      problems.push({ at: `audience.${key}`, problem: 'A bot cannot pick single people. Choose schools, programs, ranks, presets or a saved group. A person can add single people in the studio.' });
    } else if (!AUDIENCE_FIELDS.includes(key)) {
      problems.push({ at: `audience.${key.slice(0, 40)}`, problem: `An audience has no "${key.slice(0, 40)}". Its fields are ${AUDIENCE_FIELDS.join(', ')}.` });
    }
  }
  const asked = Array.isArray(given.locationIds) ? given.locationIds.map(String) : [];
  for (const id of asked) {
    if (!bot.locationIds.includes(id)) problems.push({ at: 'audience.locationIds', problem: `"${id.slice(0, 40)}" is not one of this key's schools. Its schools are ${bot.locationIds.join(', ')}.` });
    else if (!SIDE_LOCATIONS[brand].includes(id)) problems.push({ at: 'audience.locationIds', problem: `${SCHOOL_NAMES[id] || id} is not a ${sideName(brand)} school. A ${sideName(brand)} newsletter goes to ${mine.join(', ')} only.` });
  }
  if (problems.length !== count) return null;
  try {
    return readAudience({ ...given, memberIds: [], leadIds: [], locationIds: asked.length ? asked : mine }, botAsStaff(bot));
  } catch (err) {
    problems.push({ at: 'audience', problem: err instanceof CrmError ? err.message : 'The audience could not be read.' });
    return null;
  }
}

/** The stored audience checked again before anything is counted or sent: a person may have changed it. */
function storedAudience(draft: Row, bot: BotActor): { audience: NewsletterAudience } | { problems: Problem[] } {
  const brand = draft.brand === 'goninja' ? 'goninja' : 'lvlup';
  const stored = (draft.audience || {}) as Record<string, unknown>;
  const problems: Problem[] = [];
  if (!sidesOfBot(bot).includes(brand)) problems.push({ at: 'brand', problem: `This key has no ${sideName(brand)} school, so it cannot preview or send a ${sideName(brand)} newsletter.` });
  const schools = (Array.isArray(stored.locationIds) ? stored.locationIds.map(String) : []);
  for (const id of schools) {
    if (!bot.locationIds.includes(id) || !SIDE_LOCATIONS[brand].includes(id)) {
      problems.push({ at: 'audience.locationIds', problem: `The audience names ${SCHOOL_NAMES[id] || id.slice(0, 40)}, which is not a ${sideName(brand)} school of this key. Send "audience" again with this key's schools.` });
    }
  }
  if (problems.length) return { problems };
  const mine = SIDE_LOCATIONS[brand].filter(id => bot.locationIds.includes(id));
  try {
    return { audience: readAudience({ ...stored, locationIds: schools.length ? schools : mine }, botAsStaff(bot)) };
  } catch (err) {
    return { problems: [{ at: 'audience', problem: err instanceof CrmError ? err.message : 'The audience could not be read.' }] };
  }
}

function listed(row: Row) {
  return {
    id: String(row.id),
    brand: String(row.brand),
    subject: String(row.subject || ''),
    status: String(row.status),
    updatedAt: row.updated_at,
    scheduledAt: row.scheduled_at || null,
  };
}

/** A stored newsletter in the shape a bot writes. `canEdit` is false once a person scheduled or sent it. */
function asDoc(row: Row) {
  return {
    ...listed(row),
    version: NEWSLETTER_DOC_VERSION,
    preheader: String(row.preheader || ''),
    audience: row.audience || {},
    canEdit: String(row.status) === 'draft',
    blocks: parseBlocks(String(row.html || '')),
  };
}

async function ownDraft(pool: SqlPool, bot: BotActor, id: string): Promise<Row> {
  if (!isUuid(id)) throw new CrmError(404, 'not_found', 'Not found.');
  const row = (await pool.query(`select * from newsletter_studio_drafts where id = $1 and created_by = $2`, [id, bot.email])).rows[0];
  // A newsletter made by a person or by another key is not there, as far as this key can tell.
  if (!row) throw new CrmError(404, 'not_found', 'No newsletter of this key has that id. GET /v1/bot/newsletters lists them.');
  return row;
}

/** Every picture named must be one this key uploaded, or one already in the newsletter (a person may have added it). */
async function checkPictures(pool: SqlPool, bot: BotActor, images: { id: string; at: string }[], already: string[], problems: Problem[]): Promise<void> {
  const ids = [...new Set(images.map(image => image.id))];
  if (!ids.length) return;
  const rows = (await pool.query(
    `select id::text as id, created_by from newsletter_studio_images where id = any($1::uuid[]) and not in_message`,
    [ids],
  )).rows;
  const known = new Map(rows.map(row => [String(row.id), String(row.created_by)]));
  for (const image of images) {
    if (known.get(image.id) === bot.email || already.includes(image.id)) continue;
    problems.push({ at: image.at, problem: 'No picture uploaded by this key has this id. Upload the picture with PUT /v1/bot/newsletters/images and use the "imageId" it answers with.' });
  }
}

/** What an uploaded picture is good for, by its size. */
function pictureAdvice(width: number, height: number): string[] {
  const advice: string[] = [];
  if (width < COLUMN_WIDTH) advice.push(`This picture is ${width} pixels wide. As a banner it would be stretched and look soft. Use it in an image block with "width" ${Math.max(IMAGE_MIN_WIDTH, width)} or less, or upload one 1200 wide for a banner.`);
  else if (width < 1200) advice.push(`This picture is ${width} pixels wide. It fills the email. On a sharp phone or laptop screen a banner looks best at 1200 wide.`);
  if (height > width * 1.2) advice.push('This picture is tall. A banner works best wide and short, about 3 to 1. A tall picture is better in an image block.');
  return advice;
}

/** A mark of exactly what was previewed: the words, the look and who it is for. A send must name it. */
function previewHash(draft: Row, audience: NewsletterAudience): string {
  return createHash('sha256')
    .update(JSON.stringify([String(draft.brand), String(draft.subject || ''), String(draft.preheader || ''), String(draft.html || ''), audience]))
    .digest('hex').slice(0, 32);
}

function heldCounts(held: { reason: string }[]): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of held) counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }));
}

/** Small things that make an email look better, said when the newsletter does not have them. */
async function lookAdvice(pool: SqlPool, draft: Row, blocks: NewsletterBlock[]): Promise<string[]> {
  const advice: string[] = [];
  const subject = String(draft.subject || '');
  if (subject.length > 60) advice.push(`The subject is ${subject.length} characters long. A phone shows about 40. Put the news in the first words.`);
  if (!draft.preheader) advice.push('There is no preview line. Add "preheader": one short sentence an inbox shows after the subject.');
  const banner = blocks[0]?.type === 'banner' ? blocks[0] : null;
  const pictures = blocks.filter(block => block.type === 'image' || block.type === 'banner').length;
  if (pictures > 4) advice.push(`There are ${pictures} pictures. Each one is sent inside the email, and a heavy email is cut short by Gmail. One banner and one or two pictures is plenty.`);
  if (banner) {
    const row = (await pool.query(`select width from newsletter_studio_images where id = $1`, [banner.imageId])).rows[0];
    if (row && Number(row.width) < COLUMN_WIDTH) advice.push(`The banner picture is ${Number(row.width)} pixels wide and is stretched to ${COLUMN_WIDTH}. Upload one 1200 wide.`);
  }
  if (!blocks.some(block => block.type === 'button')) advice.push('There is no button. If the reader should do one thing, like sign up, give it a button.');
  if (blocks.some(block => block.type === 'html')) advice.push('Some parts were made by a person in the studio and come back as html blocks. Send them back as they are to keep them.');
  const words = newsletterPlainText(String(draft.html || '')).split(/\s+/).filter(Boolean).length;
  if (words > 450) advice.push(`The newsletter has about ${words} words. Families read the first screen. Under 250 words is read more.`);
  return advice;
}

export async function handleBotNewsletters(input: NewsletterBotInput): Promise<Answer> {
  const { method, parts, bot, pool, body } = input;
  const staff = botAsStaff(bot);
  const third = parts[3] || '';
  const fourth = parts[4] || '';

  // Drafting is the action an owner already grants for a draft. No other name opens these routes.
  botCan(bot, 'messages.draft');
  const studioOn = await newsletterStudioOn(pool);
  const botOn = studioOn && await newsletterSwitchOn(pool, NEWSLETTER_BOT_FLAG);
  const sendOn = botOn && await newsletterSwitchOn(pool, NEWSLETTER_BOT_SEND_FLAG);

  if (method === 'GET' && third === 'about' && parts.length === 4) {
    await auditBot(pool, bot, 'bot_newsletter_about', null, 'newsletter_draft', null);
    return {
      status: 200,
      body: {
        version: NEWSLETTER_DOC_VERSION,
        on: botOn,
        key: {
          name: bot.name,
          schools: bot.locationIds,
          brands: sidesOfBot(bot),
          canDraft: botOn,
          canTest: botOn && bot.scopes.includes('newsletter.test'),
          canSendToFamilies: sendOn && bot.scopes.includes('newsletter.send'),
        },
        blocks: BLOCK_TYPES,
        fonts: Object.keys(NEWSLETTER_FONTS),
        nameTags: NAME_TAGS.map(tag => `{${tag}}`),
        limits: {
          columnWidth: COLUMN_WIDTH,
          imageMinWidth: IMAGE_MIN_WIDTH,
          imageMaxBytes: PICTURE_MAX,
          imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
          ...DOC_LIMITS,
          in24Hours: BOT_DAY_LIMITS,
        },
        guide: 'docs/crm/NEWSLETTER-FOR-AGENTS.md',
      },
    };
  }

  if (!studioOn) throw new CrmError(409, 'newsletter_studio_off', 'The newsletter studio is off.');
  if (!botOn) throw new CrmError(409, 'newsletter_bot_off', 'Newsletters for a bot are off. The owner turns them on with the switch newsletter_bot.');

  if (method === 'GET' && third === 'audience' && fourth === 'options' && parts.length === 5) {
    const schools = String(input.search.get('locationIds') || '').split(',').filter(Boolean);
    for (const id of schools) botCan(bot, 'messages.draft', id);
    const options = await audienceOptions(pool, staff, schools);
    await auditBot(pool, bot, 'bot_newsletter_audience_options', null, 'newsletter_draft', null);
    return { status: 200, body: options };
  }

  if (method === 'GET' && parts.length === 3) {
    const rows = (await pool.query(
      `select * from newsletter_studio_drafts where created_by = $1 order by updated_at desc limit 50`,
      [bot.email],
    )).rows;
    await auditBot(pool, bot, 'bot_newsletter_list', null, 'newsletter_draft', null);
    return { status: 200, body: { newsletters: rows.map(listed) } };
  }

  if (isBotNewsletterImageUpload(method, parts)) {
    await underDayLimit(pool, bot, 'pictures');
    const row = await savePicture(pool, bot.email, input.contentType, input.rawBody, false);
    await auditBot(pool, bot, 'bot_newsletter_image', null, 'newsletter_image', row.id, { width: row.width, height: row.height });
    return { status: 200, body: { imageId: row.id, width: row.width, height: row.height, advice: pictureAdvice(Number(row.width), Number(row.height)) } };
  }

  if (method === 'POST' && parts.length === 3) {
    const read = readDoc(body, { whole: true });
    const problems: Problem[] = read.ok ? [] : read.problems;
    const brand = readBrand(body.brand, bot, problems);
    const audience = brand ? readBotAudience(body.audience ?? (brand === 'lvlup' ? { presets: ['active_taekwondo'] } : {}), bot, brand, problems) : null;
    if (read.ok) await checkPictures(pool, bot, read.doc.images, [], problems);
    if (!read.ok || !brand || !audience || problems.length) return refuse(problems);
    await underDayLimit(pool, bot, 'newsletters');
    const row = (await pool.query(
      `insert into newsletter_studio_drafts (created_by, brand, subject, html, audience, bot_prepared, preheader)
       values ($1, $2, $3, $4, $5::jsonb, true, $6) returning *`,
      [bot.email, brand, read.doc.subject, readHtml(read.doc.html), JSON.stringify(audience), read.doc.preheader || ''],
    )).rows[0];
    await auditBot(pool, bot, 'bot_newsletter_create', null, 'newsletter_draft', String(row.id));
    return { status: 200, body: { newsletter: asDoc(row), sent: false } };
  }

  if (!isUuid(third)) throw new CrmError(404, 'not_found', 'Not found.');
  const draft = await ownDraft(pool, bot, third);

  if (method === 'GET' && parts.length === 4) {
    await auditBot(pool, bot, 'bot_newsletter_read', null, 'newsletter_draft', String(draft.id));
    return { status: 200, body: { newsletter: asDoc(draft) } };
  }

  if (method === 'PATCH' && parts.length === 4) {
    if (String(draft.status) !== 'draft') {
      throw new CrmError(409, 'not_editable', String(draft.status) === 'scheduled'
        ? 'A person scheduled this newsletter. It cannot be changed until they cancel the schedule.'
        : 'This newsletter was sent. It can no longer be changed. Make a new one.');
    }
    const before = parseBlocks(String(draft.html || ''));
    // The parts a person made come back as html blocks. Sent back as they were read, they are kept as they are.
    const keepHtml = new Set(before.flatMap(block => block.type === 'html' ? [block.html] : []));
    const read = readDoc(body, { whole: false, keepHtml });
    const problems: Problem[] = read.ok ? [] : read.problems;
    const brand = readBrand(body.brand, bot, problems, String(draft.brand));
    const audience = !brand ? null
      : body.audience !== undefined && body.audience !== null ? readBotAudience(body.audience, bot, brand, problems)
      // The side changed and the audience did not: the stored schools must still fit.
      : body.brand !== undefined && brand !== draft.brand ? readBotAudience({}, bot, brand, problems)
      : draft.audience as NewsletterAudience;
    if (read.ok) await checkPictures(pool, bot, read.doc.images, imageIdsInHtml(String(draft.html || '')), problems);
    if (!read.ok || !brand || !audience || problems.length) return refuse(problems);
    const row = (await pool.query(
      `update newsletter_studio_drafts
          set html = $2, subject = $3, audience = $4::jsonb, brand = $5, preheader = $6, updated_at = now()
        where id = $1 and status = 'draft' returning *`,
      [
        draft.id,
        read.doc.html !== undefined ? readHtml(read.doc.html) : String(draft.html),
        read.doc.subject !== undefined ? read.doc.subject : String(draft.subject),
        JSON.stringify(audience),
        brand,
        read.doc.preheader !== undefined ? read.doc.preheader : String(draft.preheader || ''),
      ],
    )).rows[0];
    if (!row) throw new CrmError(409, 'not_editable', 'This newsletter was sent or scheduled a moment ago. It can no longer be changed.');
    await auditBot(pool, bot, 'bot_newsletter_save', null, 'newsletter_draft', String(draft.id));
    return { status: 200, body: { newsletter: asDoc(row), saved: true, sent: false } };
  }

  if (method === 'POST' && fourth === 'preview' && parts.length === 5) {
    const stored = storedAudience(draft, bot);
    if ('problems' in stored) return refuse(stored.problems);
    const plan = await planAudience(pool, staff, stored.audience);
    const brand = draft.brand === 'goninja' ? 'goninja' : 'lvlup';
    const html = readHtml(draft.html);
    // The email as a mail program gets it: pictures by content id, and a link that unsubscribes nobody.
    const mail = deliveredParts({
      brand, html, person: SAMPLE, locationId: stored.audience.locationIds[0], unsubscribeUrl: '#', preheader: String(draft.preheader || ''),
    });
    if (!mail) throw new CrmError(400, 'bad_message', 'The newsletter has a name tag that could not be filled in. The name tags are {first}, {last} and {family_last}.');
    const hash = previewHash(draft, stored.audience);
    const blocks = parseBlocks(String(draft.html || ''));
    await auditBot(pool, bot, 'bot_newsletter_preview', null, 'newsletter_draft', String(draft.id), { hash, recipientCount: plan.recipientCount });
    return {
      status: 200,
      body: {
        id: String(draft.id),
        subject: String(draft.subject || ''),
        preheader: String(draft.preheader || ''),
        html: mail.html,
        text: mail.text,
        // Each picture travels inside the email. In the HTML it is named cid:<cid>.
        images: mail.imageIds.map(id => ({ imageId: id, cid: cidForImage(id) })),
        sampleReader: SAMPLE.name,
        recipientCount: plan.recipientCount,
        familyCount: plan.familyCount,
        held: heldCounts(plan.held),
        schools: stored.audience.locationIds,
        advice: await lookAdvice(pool, draft, blocks),
        previewHash: hash,
        deliveryOn: emailChannelEnabled(input.env),
        testMode: outboundRestricted(input.env),
        sent: false,
      },
    };
  }

  if (method === 'POST' && fourth === 'test' && parts.length === 5) {
    botCan(bot, 'newsletter.test');
    const stored = storedAudience(draft, bot);
    if ('problems' in stored) return refuse(stored.problems);
    // The test goes to one address: the person who made this key. Not one a bot names.
    const owner = (await pool.query(`select created_by from crm_bot_credentials where id = $1`, [bot.id])).rows[0];
    const to = String(owner?.created_by || '').trim().toLowerCase();
    if (!isValidEmail(to) || to.startsWith('bot:')) throw new CrmError(409, 'no_test_address', 'This key has no owner with an email address, so there is nowhere to send a test.');
    const gone = (await pool.query(`select 1 from staff_users where lower(btrim(email)) = $1 and not active limit 1`, [to])).rows[0];
    if (gone) throw new CrmError(409, 'no_test_address', 'The person who made this key no longer has a staff login, so the test was not sent.');
    await underDayLimit(pool, bot, 'tests');
    const result = await sendNewsletterTest(input, draft, to, stored.audience.locationIds[0]);
    await auditBot(pool, bot, 'bot_newsletter_test', stored.audience.locationIds[0], 'newsletter_draft', String(draft.id), { sent: result.sent, status: result.status });
    // The address is not given back. The key's owner knows which one it is.
    return { status: 200, body: { sent: result.sent, status: result.status, to: 'the owner of this key', ...(result.message ? { message: result.message } : {}), sentToFamilies: false } };
  }

  if (method === 'POST' && fourth === 'send' && parts.length === 5) {
    // The switch is asked first, so every key gets the plain answer while it is off.
    if (!sendOn) {
      await auditBot(pool, bot, 'bot_newsletter_send_refused', null, 'newsletter_draft', String(draft.id), { reason: 'switch_off' });
      throw new CrmError(403, 'bot_cannot_send', 'A bot cannot send a newsletter to families. Nothing was sent. A person opens it in the newsletter studio and sends it.');
    }
    botCan(bot, 'newsletter.send');
    if (String(draft.status) !== 'draft') throw new CrmError(409, 'already_sent', 'This newsletter is already scheduled, queued, or sent.');
    const stored = storedAudience(draft, bot);
    if ('problems' in stored) return refuse(stored.problems);
    if (body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Send "confirm": true to say this newsletter should go to families now.');
    const hash = previewHash(draft, stored.audience);
    const seen = (await pool.query(
      `select detail from crm_bot_audit
        where bot_id = $1 and action = 'bot_newsletter_preview' and entity_id = $2
        order by at desc limit 1`,
      [bot.id, String(draft.id)],
    )).rows[0];
    if (!seen || String(seen.detail?.hash || '') !== hash || String(body.previewHash || '') !== hash) {
      throw new CrmError(409, 'preview_required', 'Preview this newsletter first, as it is now: POST /v1/bot/newsletters/{id}/preview. Then send the "previewHash" from that answer. Any change after a preview needs a new preview.');
    }
    const plan = await planAudience(pool, staff, stored.audience);
    if (Number(body.recipientCount) !== plan.recipientCount) {
      throw new CrmError(409, 'audience_changed', `Send "recipientCount" with the number the preview gave. The audience is ${plan.recipientCount} people now. Preview again if that is not the number you expect.`);
    }
    await underDayLimit(pool, bot, 'sends');
    // The same request sent twice, by a retry or by two at once, must be one send. Both get the same
    // send id here, and the send path gives each address only one copy for one send id.
    const claimed = (await pool.query(
      `update newsletter_studio_drafts set send_id = coalesce(send_id, gen_random_uuid()) where id = $1 and status = 'draft' returning *`,
      [draft.id],
    )).rows[0];
    if (!claimed) throw new CrmError(409, 'already_sent', 'This newsletter is already scheduled, queued, or sent.');
    const queued = await queueNewsletterSend(input, staff, claimed, stored.audience);
    await auditBot(pool, bot, 'bot_newsletter_send', stored.audience.locationIds[0], 'newsletter_draft', String(draft.id), { hash, recipientCount: queued.plan.recipientCount, sendId: String(queued.send.send_id) });
    return { status: 200, body: { queued: true, recipientCount: queued.plan.recipientCount, status: String(queued.send.status), sentToFamilies: true } };
  }

  throw new CrmError(403, 'bot_scope', 'This bot cannot do that.');
}
