#!/usr/bin/env node
/**
 * Build the curriculum video catalog from the public members site.
 *
 * Source of truth: https://github.com/taekwonmoh/lvlupma-website
 * Pinned commit: 4b4186f6302db1cb27a7c7c5438199c8b6b68ebd (main on 2026-12-10).
 *
 * The site hard-codes Vimeo iframes and data-c{n}-src attributes. This script
 * parses those files and writes:
 *   crm/src/curriculum-catalog.ts
 *   crm/migrations/132_curriculum_video_catalog.sql
 *
 *   node crm/scripts/build-curriculum-catalog.mjs --dir /path/to/lvlupma-website
 *   node crm/scripts/build-curriculum-catalog.mjs --dir /path/to/lvlupma-website --write
 *
 * --dir is a checkout of the pinned commit. The default iframe on a cycle
 * card duplicates cycle 4 and is skipped. The three YouTube bonus videos in
 * Belief go in the TypeScript catalog, which is what the CRM reads. They stay
 * out of the SQL, which has already run and only has room for Vimeo ids.
 * bb_weapons_html_snippet.html, portal-model.js, lv-video.js, and welcome.html
 * are not read.
 *
 * Cycles 2 and 3 often have no data-c{n}-title. Those rows keep the card's
 * default title and title_confidence = 'low'. Titles are not invented.
 * Cycle 1, Mini Tigers, and Go Ninja have no videos on the site.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA = '4b4186f6302db1cb27a7c7c5438199c8b6b68ebd';
const REPO = 'taekwonmoh/lvlupma-website';
/** CrmBelts taekwondo index of 1st Degree Black Belt. Red / Black is 15. */
const BLACK_BELT_RANK_INDEX = 16;
const RED_BLACK_RANK_INDEX = 15;

const THEMES = {
  1: 'Discipline',
  2: 'Belief',
  3: 'Communication',
  4: 'Respect',
  5: 'Self-Esteem',
  6: 'Honesty',
};

const CYCLE_LEVELS = ['tigers', 'beginners', 'intermediate', 'advanced'];
const CONTENT_SECTIONS = ['comp-forms', 'comp-weapons', 'bb-forms', 'bb-weapons', 'legacy', 'xma'];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function unescape(value) {
  return String(value || '')
    .replace(/&middot;|&#183;/g, '·')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function attrs(tag) {
  const out = {};
  const re = /([:@\w-]+)="([^"]*)"/g;
  let match;
  while ((match = re.exec(tag))) out[match[1]] = unescape(match[2]);
  return out;
}

function textOf(html, cls) {
  const match = html.match(new RegExp(`class="${cls}"[^>]*>([\\s\\S]*?)</div>`));
  if (!match) return '';
  return unescape(match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
}

function parseVimeo(url) {
  const id = String(url || '').match(/player\.vimeo\.com\/video\/(\d+)/);
  if (!id) return null;
  const hash = String(url).match(/[?&]h=([A-Za-z0-9]+)/);
  return {
    vimeoId: id[1],
    vimeoHash: hash ? hash[1] : null,
    texttrack: /[?&]texttrack=false(?:&|$)/.test(String(url)),
  };
}

function parseYoutube(url) {
  const id = String(url || '').match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]+)/);
  return id ? id[1] : null;
}

function categoryFor(label, title) {
  const blob = `${label || ''} ${title || ''}`.toLowerCase();
  if (blob.includes('board break')) return 'board_break';
  if (blob.includes('self-defense') || blob.includes('self defense') || blob.includes('one-step') || blob.includes('one step')) {
    return 'one_step';
  }
  if (blob.includes('sparring') || blob.includes('boxing')) return 'sparring';
  if (/\bkick/.test(blob)) return 'kick';
  if (/\bstripe\b/.test(blob)) return 'stripe';
  if (/nunchuck|bo staff|sword|weapon|kama|staff|stick|bahng|ssahng|jahng/.test(blob)) return 'weapon';
  if (blob.includes('form')) return 'form';
  if (blob.includes('bonus')) return 'stripe';
  return 'form';
}

function splitCards(html) {
  const re = /<div class="video-card(?:\s[^"]*)?"/g;
  const starts = [];
  let match;
  while ((match = re.exec(html))) starts.push(match.index);
  return starts.map((start, index) => html.slice(start, starts[index + 1] ?? html.length));
}

function cardParts(card) {
  const openEnd = card.indexOf('>');
  const opening = card.slice(0, openEnd);
  const player = card.match(/<div class="video-card__player"([^>]*)>/);
  const iframe = card.match(/<iframe[^>]*\ssrc="([^"]+)"/i);
  const metaTag = card.match(/<div class="video-card__meta"([^>]*)>/);
  return {
    cardAttrs: attrs(opening),
    playerAttrs: player ? attrs(player[1]) : {},
    metaAttrs: metaTag ? attrs(metaTag[1]) : {},
    title: textOf(card, 'video-card__title'),
    metaText: textOf(card, 'video-card__meta'),
    iframe: iframe ? unescape(iframe[1]) : '',
    placeholder: /video-card__placeholder|Coming Soon/i.test(card),
  };
}

function clipsFromAttrs(playerAttrs, cycle) {
  const clips = [];
  for (let n = 1; n <= 6; n++) {
    const srcKey = n === 1 ? `data-c${cycle}-src` : `data-c${cycle}-src${n}`;
    const url = playerAttrs[srcKey];
    if (!url) continue;
    const parsed = parseVimeo(url);
    if (!parsed) continue;
    const lblKey = n === 1 ? `data-c${cycle}-lbl` : `data-c${cycle}-lbl${n}`;
    clips.push({
      clipNo: clips.length + 1,
      vimeoId: parsed.vimeoId,
      vimeoHash: parsed.vimeoHash,
      label: playerAttrs[lblKey] || null,
      texttrack: parsed.texttrack,
    });
  }
  return clips;
}

function sectionsOf(html) {
  const re = /<section class="curriculum-section"[^>]*data-section="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g;
  const out = [];
  let match;
  while ((match = re.exec(html))) out.push({ id: match[1], body: match[2] });
  return out;
}

function h2(body) {
  const match = body.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
  return match ? unescape(match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim() : '';
}

function buildCycleLessons(membersHtml, skipped) {
  const lessons = [];
  const byLevel = new Map();
  for (const section of sectionsOf(membersHtml)) {
    if (!CYCLE_LEVELS.includes(section.id)) continue;
    byLevel.set(section.id, section);
  }
  for (const level of CYCLE_LEVELS) {
    const section = byLevel.get(level);
    if (!section) throw new Error(`missing curriculum section ${level}`);
    const bonusAt = section.body.search(/<div\s+data-cycle-bonus="(\d+)"/);
    const bonusCycle = bonusAt >= 0 ? Number(section.body.match(/data-cycle-bonus="(\d+)"/)[1]) : null;
    const mainHtml = bonusAt >= 0 ? section.body.slice(0, bonusAt) : section.body;
    const bonusHtml = bonusAt >= 0 ? section.body.slice(bonusAt) : '';
    const mainCards = splitCards(mainHtml).map(cardParts);
    if (mainCards.length !== 3) skipped.push(`${level} has ${mainCards.length} main cards`);
    mainCards.forEach((card, index) => {
      const slot = index + 1;
      const fallbackMeta = card.metaAttrs['data-cycle-meta'] || card.metaText;
      for (const cycleNo of [2, 3, 4, 5, 6]) {
        const cycleTitle = card.cardAttrs[`data-c${cycleNo}-title`] || '';
        const cycleMeta = card.cardAttrs[`data-c${cycleNo}-meta`] || '';
        const noteRaw = card.cardAttrs[`data-c${cycleNo}-note`] || '';
        const clips = clipsFromAttrs(card.playerAttrs, cycleNo);
        if (!cycleTitle && !cycleMeta && !noteRaw && !clips.length) continue;
        const title = cycleTitle || card.title;
        const label = cycleMeta || fallbackMeta;
        const low = !cycleTitle && cycleNo !== 4;
        const notes = [];
        if (noteRaw) notes.push(noteRaw);
        else if (!clips.length) notes.push('Coming soon.');
        if (low) notes.push('Low-confidence title: this cycle has no data-cN-title, so the card default is kept.');
        lessons.push({
          level,
          cycleNo,
          slot,
          category: categoryFor(label, title),
          title,
          meta: `${THEMES[cycleNo]} · ${label}`,
          vimeoId: clips[0]?.vimeoId || null,
          vimeoHash: clips[0]?.vimeoHash || null,
          titleConfidence: low ? 'low' : 'high',
          sample: false,
          note: notes.length ? notes.join(' ') : null,
          clips: clips.map(({ texttrack, ...clip }) => clip),
          texttracks: clips.map(clip => clip.texttrack),
        });
      }
    });
    let slot = mainCards.length;
    for (const card of splitCards(bonusHtml).map(cardParts)) {
      const parsed = parseVimeo(card.iframe);
      const youtubeId = parsed ? null : parseYoutube(card.iframe);
      if (youtubeId) skipped.push(`youtube bonus ${level}: ${card.title}`);
      if (!parsed && !youtubeId) continue;
      slot += 1;
      const label = card.metaAttrs['data-cycle-meta'] || card.metaText || 'Bonus';
      if (youtubeId) {
        lessons.push({
          level,
          cycleNo: bonusCycle || 2,
          slot,
          category: 'form',
          title: card.title,
          meta: `${THEMES[bonusCycle || 2]} · ${label}`,
          vimeoId: null,
          vimeoHash: null,
          titleConfidence: 'high',
          sample: false,
          note: null,
          clips: [{ clipNo: 1, vimeoId: null, vimeoHash: null, youtubeId, label: null }],
          texttracks: [],
        });
        continue;
      }
      lessons.push({
        level,
        cycleNo: bonusCycle || 2,
        slot,
        category: categoryFor(label, card.title),
        title: card.title,
        meta: `${THEMES[bonusCycle || 2]} · ${label}`,
        vimeoId: parsed.vimeoId,
        vimeoHash: parsed.vimeoHash,
        titleConfidence: 'high',
        sample: false,
        note: null,
        clips: [{ clipNo: 1, vimeoId: parsed.vimeoId, vimeoHash: parsed.vimeoHash, label: null }],
        texttracks: [parsed.texttrack],
      });
    }
    for (const card of mainCards) {
      const label = card.metaAttrs['data-cycle-meta'] || card.metaText || 'Practice';
      lessons.push({
        level,
        cycleNo: 1,
        slot: lessons.filter(row => row.level === level && row.cycleNo === 1).length + 1,
        category: categoryFor(label, card.title),
        title: 'Coming soon',
        meta: 'Discipline · Coming soon',
        vimeoId: null,
        vimeoHash: null,
        titleConfidence: 'high',
        sample: false,
        note: 'Coming soon. Cycle 1 (Discipline) has no videos on the members site.',
        clips: [],
        texttracks: [],
      });
    }
  }
  return lessons;
}

function pageOrder(html, folder) {
  const hrefs = [];
  const re = new RegExp(`${folder}/([a-z0-9-]+\\.html)`, 'g');
  let match;
  while ((match = re.exec(html))) {
    if (!hrefs.includes(match[1])) hrefs.push(match[1]);
  }
  return hrefs;
}

function groupsOf(html) {
  const chunks = html.split(/<div class="(?:section-group|stripe-group)"/);
  if (chunks.length === 1) return [{ label: 'Video', html }];
  return chunks.slice(1).map(chunk => {
    const label = chunk.match(/class="(?:section-label|stripe-group__label)"[^>]*>([\s\S]*?)<\/div>/);
    return {
      label: label ? unescape(label[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim() : 'Video',
      html: chunk,
    };
  });
}

function contentTitle(sectionId, pageTitle, cardTitle) {
  if (sectionId === 'legacy') return `Legacy · ${cardTitle}`;
  if (sectionId === 'comp-forms') return `Competition · ${cardTitle}`;
  if (pageTitle && cardTitle && !cardTitle.toLowerCase().includes(pageTitle.toLowerCase().slice(0, 8))) {
    return `${pageTitle} — ${cardTitle}`;
  }
  return cardTitle;
}

function buildContent(membersHtml, readPage, skipped) {
  const items = [];
  let sort = 0;
  const push = (item) => {
    sort += 1;
    const title = item.title.slice(0, 160);
    items.push({ ...item, title, sortOrder: sort });
  };
  for (const section of sectionsOf(membersHtml)) {
    if (!CONTENT_SECTIONS.includes(section.id)) continue;
    const sectionTitle = h2(section.body);
    splitCards(section.body).map(cardParts).forEach((card, index) => {
      const parsed = parseVimeo(card.iframe);
      if (!parsed && /youtube\.com|youtu\.be/i.test(card.iframe)) {
        skipped.push(`youtube ${section.id}: ${card.title}`);
        return;
      }
      const placeholder = !parsed;
      if (!placeholder && !card.title) return;
      if (!card.title && placeholder && !card.placeholder) return;
      const minRankIndex = section.id === 'bb-weapons'
        ? BLACK_BELT_RANK_INDEX
        : section.id === 'bb-forms'
          ? RED_BLACK_RANK_INDEX
          : 0;
      push({
        sourceKey: `members.html#${section.id}:${index + 1}`,
        title: contentTitle(section.id, '', card.title || 'Coming soon'),
        kind: 'video',
        system: 'taekwondo',
        minRankIndex,
        vimeoId: parsed?.vimeoId || null,
        vimeoHash: parsed?.vimeoHash || null,
        group: sectionTitle || section.id,
        page: 'members.html',
        placeholder,
        texttrack: parsed ? parsed.texttrack : true,
      });
    });
  }
  const folders = [
    ['cb-weapons', 'comp-weapons', 0],
    ['bb-weapons', 'bb-weapons', BLACK_BELT_RANK_INDEX],
  ];
  for (const [folder, groupName, minRankIndex] of folders) {
    for (const file of pageOrder(membersHtml, folder)) {
      const html = readPage(join(folder, file));
      const pageTitle = unescape((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [, file])[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      let index = 0;
      for (const group of groupsOf(html)) {
        for (const card of splitCards(group.html).map(cardParts)) {
          index += 1;
          const parsed = parseVimeo(card.iframe);
          if (!parsed && /youtube\.com|youtu\.be/i.test(card.iframe)) {
            skipped.push(`youtube ${folder}/${file}: ${card.title}`);
            continue;
          }
          const placeholder = !parsed;
          if (!card.title && !placeholder) continue;
          push({
            sourceKey: `${folder}/${file}#${index}`,
            title: contentTitle(groupName, pageTitle, card.title || 'Coming soon'),
            kind: 'video',
            system: 'taekwondo',
            minRankIndex,
            vimeoId: parsed?.vimeoId || null,
            vimeoHash: parsed?.vimeoHash || null,
            group: `${pageTitle} · ${group.label}`,
            page: `${folder}/${file}`,
            placeholder,
            texttrack: parsed ? parsed.texttrack : true,
          });
        }
      }
    }
  }
  return items;
}

function sqlQuote(value) {
  if (value == null) return 'null';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function summarize(lessons, items) {
  const cycleClips = lessons.flatMap(row => row.clips);
  const byCycle = { 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, bonus2: 0 };
  for (const row of lessons) {
    if (row.cycleNo === 1) continue;
    const bonus = row.cycleNo === 2 && row.slot > 3;
    if (bonus) byCycle.bonus2 += row.clips.length;
    else byCycle[row.cycleNo] = (byCycle[row.cycleNo] || 0) + row.clips.length;
  }
  const ids = new Set();
  for (const clip of cycleClips) if (clip.vimeoId) ids.add(clip.vimeoId);
  for (const item of items) if (item.vimeoId) ids.add(item.vimeoId);
  const contentVideos = items.filter(item => item.vimeoId).length;
  const comingSoon = items.filter(item => !item.vimeoId).length;
  const groups = {};
  for (const item of items) {
    const key = item.page.startsWith('cb-weapons/')
      ? 'cb_weapons'
      : item.page.startsWith('bb-weapons/')
        ? 'bb_weapons_pages'
        : item.sourceKey.includes('#bb-weapons:')
          ? 'bb_weapons_overview'
          : item.sourceKey.includes('#comp-forms:')
            ? 'comp_forms'
            : item.sourceKey.includes('#comp-weapons:')
              ? 'comp_weapons'
              : item.sourceKey.includes('#bb-forms:')
                ? 'bb_forms'
                : item.sourceKey.includes('#legacy:')
                  ? 'legacy'
                  : item.sourceKey.includes('#xma:')
                    ? 'xma'
                    : 'other';
    const bucket = item.vimeoId ? key : `${key}_soon`;
    groups[bucket] = (groups[bucket] || 0) + 1;
  }
  return {
    cycleVideos: cycleClips.length,
    byCycle,
    contentVideos,
    comingSoon,
    uniqueVimeoIds: ids.size,
    lowConfidence: lessons.filter(row => row.titleConfidence === 'low').length,
    groups,
    lessonRows: lessons.length,
    missingTexttrack: [
      ...lessons.flatMap(row => row.texttracks || []),
      ...items.map(item => item.texttrack),
    ].filter(flag => flag === false).length,
  };
}

function emitCatalog(lessons, items, summary) {
  const lessonRows = lessons.map(({ texttracks, ...row }) => row);
  const contentRows = items.map(({ texttrack, ...row }) => row);
  return `/** Generated by crm/scripts/build-curriculum-catalog.mjs. Do not edit by hand.
 *  Source: ${REPO}@${SHA}
 *  Cycle videos ${summary.cycleVideos} (c2 ${summary.byCycle[2]}, c3 ${summary.byCycle[3]}, c4 ${summary.byCycle[4]}, c5 ${summary.byCycle[5]}, c6 ${summary.byCycle[6]}, cycle-2 bonus ${summary.byCycle.bonus2}).
 *  All-cycle videos ${summary.contentVideos}. Coming soon placeholders ${summary.comingSoon}. Unique Vimeo ids ${summary.uniqueVimeoIds}.
 *  Low-confidence titles ${summary.lowConfidence}: cycles 2 and 3 keep the card default when data-cN-title is absent.
 *  Gaps: no cycle 1 videos, no Mini Tigers videos, no Go Ninja videos.
 *  YouTube videos ${lessons.flatMap(row => row.clips).filter(clip => clip.youtubeId).length}, all in the cycle-2 bonus.
 *  Vimeo player URLs are built with vimeoPlayerUrl and always include texttrack=false.
 */

export const CATALOG_SOURCE = {
  repo: '${REPO}',
  sha: '${SHA}',
} as const;

/** 1st Degree Black Belt on the CrmBelts taekwondo ladder. Red / Black is ${RED_BLACK_RANK_INDEX}. */
export const BLACK_BELT_RANK_INDEX = ${BLACK_BELT_RANK_INDEX};
export const RED_BLACK_RANK_INDEX = ${RED_BLACK_RANK_INDEX};

export type CatalogClip = {
  clipNo: number;
  /** Null only for a YouTube clip. */
  vimeoId: string | null;
  vimeoHash: string | null;
  youtubeId?: string;
  label: string | null;
};

export type CatalogLesson = {
  level: 'tigers' | 'beginners' | 'intermediate' | 'advanced';
  cycleNo: number;
  slot: number;
  category: 'kick' | 'one_step' | 'form' | 'weapon' | 'sparring' | 'board_break' | 'stripe';
  title: string;
  meta: string;
  vimeoId: string | null;
  vimeoHash: string | null;
  titleConfidence: 'low' | 'high';
  sample: false;
  note: string | null;
  clips: CatalogClip[];
};

export type CatalogContent = {
  sourceKey: string;
  title: string;
  kind: 'video';
  system: 'taekwondo';
  minRankIndex: number;
  sortOrder: number;
  vimeoId: string | null;
  vimeoHash: string | null;
  group: string;
  page: string;
  placeholder: boolean;
};

export const CURRICULUM_LESSONS: CatalogLesson[] = ${JSON.stringify(lessonRows, null, 2)};

export const CONTENT_ITEMS: CatalogContent[] = ${JSON.stringify(contentRows, null, 2)};
`;
}

function emitSql(lessons, items, summary, skipped) {
  const lines = [];
  lines.push(`-- Curriculum videos copied from ${REPO} @ ${SHA}.
-- Vimeo ids and unlisted hashes only. Player URLs are built in crm/src/curriculum.ts
-- and always include texttrack=false, plus h= when a hash is stored.
-- Cycle videos: ${summary.cycleVideos} (c2=${summary.byCycle[2]}, c3=${summary.byCycle[3]}, c4=${summary.byCycle[4]}, c5=${summary.byCycle[5]}, c6=${summary.byCycle[6]}, bonus2=${summary.byCycle.bonus2}).
-- All-cycle videos: ${summary.contentVideos}. Coming soon placeholders: ${summary.comingSoon}. Unique Vimeo ids: ${summary.uniqueVimeoIds}.
-- Low-confidence titles: ${summary.lowConfidence}. Cycles 2 and 3 keep the card default when data-cN-title is absent.
-- Groups: ${Object.entries(summary.groups).filter(([key]) => !key.endsWith('_placeholder_rows')).map(([key, count]) => `${key}=${count}`).join(', ')}.
-- Gaps: cycle 1 (Discipline, starts 2026-12-14) has no videos. Mini Tigers and Go Ninja have no videos.
-- Coming soon slots are stored with a null vimeo id. c6 board-break slots store technique options in note and have no video.
-- c5 self-defense for intermediate and advanced has a title and no video.
-- YouTube embeds are not imported${skipped.length ? `: ${skipped.join('; ')}` : ''}.
-- The default iframe on a cycle card duplicates cycle 4 and is not a second video.
-- count cycle_videos=${summary.cycleVideos}
-- count content_videos=${summary.contentVideos}
-- count coming_soon=${summary.comingSoon}
-- count unique_vimeo_ids=${summary.uniqueVimeoIds}
-- count low_confidence=${summary.lowConfidence}
-- count lesson_rows=${summary.lessonRows}
-- Idempotent upserts. RLS stays on. No client policy is created.
-- DO NOT APPLY to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy this file.`);
  lines.push('');
  lines.push(`alter table curriculum_lessons add column if not exists vimeo_hash text;`);
  lines.push(`alter table curriculum_lessons add column if not exists title_confidence text;`);
  lines.push(`alter table content_items add column if not exists vimeo_hash text;`);
  lines.push(`alter table content_items add column if not exists source_key text;`);
  lines.push('');
  lines.push(`do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'curriculum_lessons_title_confidence_chk'
  ) then
    alter table curriculum_lessons
      add constraint curriculum_lessons_title_confidence_chk
      check (title_confidence is null or title_confidence in ('low', 'high'));
  end if;
end $$;`);
  lines.push('');
  lines.push(`create unique index if not exists content_items_source_key_uidx on content_items (source_key);`);
  lines.push('');
  lines.push(`create table if not exists curriculum_lesson_clips (
  level text not null,
  cycle_no integer not null check (cycle_no between 1 and 6),
  slot integer not null,
  clip_no integer not null check (clip_no >= 1),
  vimeo_id text not null,
  vimeo_hash text,
  label text,
  primary key (level, cycle_no, slot, clip_no),
  foreign key (level, cycle_no, slot) references curriculum_lessons (level, cycle_no, slot)
);`);
  lines.push('');
  lines.push(`comment on table curriculum_lesson_clips is
  'Extra Vimeo clips for one curriculum card. clip_no 1 is the card primary. Unlisted hash is h=. No client policy.';`);
  lines.push('');
  lines.push(`alter table curriculum_lesson_clips enable row level security;`);
  lines.push('');
  lines.push(`do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on curriculum_lesson_clips from anon, authenticated';
  end if;
end $$;`);
  lines.push('');
  for (const row of lessons) {
    lines.push(`insert into curriculum_lessons (level, cycle_no, slot, category, title, meta, vimeo_id, vimeo_hash, sample, note, title_confidence)
values (${sqlQuote(row.level)}, ${row.cycleNo}, ${row.slot}, ${sqlQuote(row.category)}, ${sqlQuote(row.title)}, ${sqlQuote(row.meta)}, ${sqlQuote(row.vimeoId)}, ${sqlQuote(row.vimeoHash)}, false, ${sqlQuote(row.note)}, ${sqlQuote(row.titleConfidence)})
on conflict (level, cycle_no, slot) do update set
  category = excluded.category,
  title = excluded.title,
  meta = excluded.meta,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  sample = excluded.sample,
  note = excluded.note,
  title_confidence = excluded.title_confidence;`);
  }
  const keys = lessons.map(row => `('${row.level}', ${row.cycleNo}, ${row.slot})`).join(', ');
  lines.push('');
  lines.push(`update curriculum_lessons set
  vimeo_id = null,
  vimeo_hash = null,
  title_confidence = null,
  note = 'Not on the members-site card list.'
where level in ('tigers', 'beginners', 'intermediate', 'advanced')
  and cycle_no between 1 and 6
  and (level, cycle_no, slot) not in (${keys});`);
  lines.push('');
  for (const row of lessons) {
    for (const clip of row.clips) {
      lines.push(`insert into curriculum_lesson_clips (level, cycle_no, slot, clip_no, vimeo_id, vimeo_hash, label)
values (${sqlQuote(row.level)}, ${row.cycleNo}, ${row.slot}, ${clip.clipNo}, ${sqlQuote(clip.vimeoId)}, ${sqlQuote(clip.vimeoHash)}, ${sqlQuote(clip.label)})
on conflict (level, cycle_no, slot, clip_no) do update set
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  label = excluded.label;`);
    }
  }
  lines.push('');
  for (const item of items) {
    lines.push(`insert into content_items (title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, sort_order, source_key, active)
values (${sqlQuote(item.title)}, 'video', null, ${sqlQuote(item.vimeoId)}, ${sqlQuote(item.vimeoHash)}, 'taekwondo', ${item.minRankIndex}, ${item.sortOrder}, ${sqlQuote(item.sourceKey)}, true)
on conflict (source_key) do update set
  title = excluded.title,
  kind = excluded.kind,
  vimeo_id = excluded.vimeo_id,
  vimeo_hash = excluded.vimeo_hash,
  system = excluded.system,
  min_rank_index = excluded.min_rank_index,
  sort_order = excluded.sort_order,
  active = excluded.active;`);
  }
  lines.push('');
  return lines.join('\n');
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

async function main() {
  const dir = arg('--dir');
  if (!dir) {
    console.error('Pass --dir pointing at a checkout of ' + REPO + ' @ ' + SHA);
    process.exit(1);
  }
  const membersHtml = await readFile(join(dir, 'members.html'), 'utf8');
  const pages = new Map();
  const readPage = (rel) => {
    if (!pages.has(rel)) throw new Error('missing ' + rel);
    return pages.get(rel);
  };
  for (const folder of ['cb-weapons', 'bb-weapons']) {
    for (const file of pageOrder(membersHtml, folder)) {
      pages.set(join(folder, file), await readFile(join(dir, folder, file), 'utf8'));
    }
  }
  const skipped = [];
  const lessons = buildCycleLessons(membersHtml, skipped);
  const vimeoLessons = lessons.filter(row => !row.clips.some(clip => clip.youtubeId));
  const items = buildContent(membersHtml, readPage, skipped);
  const summary = summarize(lessons, items);
  const long = items.filter(item => item.title.length > 160);
  if (long.length) throw new Error('title over 160: ' + long.map(item => item.title).join(' | '));
  console.log(JSON.stringify({ summary, skipped }, null, 2));
  if (!process.argv.includes('--write')) return;
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'migrations'), { recursive: true });
  await writeFile(join(root, 'src/curriculum-catalog.ts'), emitCatalog(lessons, items, summary));
  await writeFile(join(root, 'migrations/132_curriculum_video_catalog.sql'), emitSql(vimeoLessons, items, summarize(vimeoLessons, items), skipped));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
