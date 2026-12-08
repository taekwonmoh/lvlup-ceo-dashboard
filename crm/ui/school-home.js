/* Generated from crm/src/school-home-browser.ts for the staff preview. */
"use strict";
(() => {
  var __defProp = Object.defineProperty;
  var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
  var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

  // src/billing.ts
  function addDays(iso, days) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }
  function addMonths(iso, months) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + months, 1));
    const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
    const day = Math.min(d, last);
    return dt.toISOString().slice(0, 8) + String(day).padStart(2, "0");
  }
  function draftDates(input) {
    if (input.cadence === "prepaid_term") return [];
    const out = [];
    if (input.cadence === "every_4_weeks") {
      let cursor2 = input.anchor;
      while (cursor2 < input.from) cursor2 = addDays(cursor2, 28);
      while (cursor2 <= input.through) {
        out.push(cursor2);
        cursor2 = addDays(cursor2, 28);
      }
      return out;
    }
    let cursor = input.anchor;
    while (cursor < input.from) cursor = addMonths(cursor, 1);
    while (cursor <= input.through) {
      out.push(cursor);
      cursor = addMonths(cursor, 1);
    }
    return out;
  }

  // src/school-scope.ts
  var SCHOOL_SCOPE_KEY = "lvlupStaffSchoolScope";
  var SCHOOL_LIST = [
    { id: "waunakee", name: "Waunakee", brand: "lvlup" },
    { id: "verona", name: "Verona", brand: "lvlup" },
    { id: "eastmad", name: "East Madison", brand: "lvlup" },
    { id: "deforest", name: "DeForest", brand: "lvlup" },
    { id: "goninjaW", name: "Go Ninja Waunakee", brand: "goninja" },
    { id: "goninjaV", name: "Go Ninja Verona", brand: "goninja" }
  ];
  var IDS = new Set(SCHOOL_LIST.map((school) => school.id));
  function isSchoolId(value) {
    return IDS.has(value);
  }
  function schoolsForStaff(allowed) {
    const visible = allowed == null ? SCHOOL_LIST : SCHOOL_LIST.filter((school) => allowed.includes(school.id));
    if (!visible.length) return [];
    if (visible.length === 1) return visible.map((school) => ({ ...school }));
    return [{ id: "all", name: "All Schools", brand: "all" }, ...visible.map((school) => ({ ...school }))];
  }
  function resolveSchoolScope(stored, options) {
    if (stored && options.some((option) => option.id === stored)) return stored;
    return options[0] ? options[0].id : "";
  }
  function parseHomeSchool(value, allowed) {
    if (value == null || value === "") return { ok: true, value: null };
    const text = String(value);
    if (text === "all") return { ok: true, value: "all" };
    if (!isSchoolId(text)) return { ok: false, error: "bad" };
    if (allowed != null && !allowed.includes(text)) return { ok: false, error: "forbidden" };
    return { ok: true, value: text };
  }

  // src/scheduled-tuition.ts
  var BILLABLE = /* @__PURE__ */ new Set(["active", "past_due", "pending_cancel"]);
  var HOLD_SKIPS = /* @__PURE__ */ new Set(["approved", "active"]);
  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var TuitionInputError = class extends Error {
    constructor(status, code, message) {
      super(message);
      __publicField(this, "status");
      __publicField(this, "code");
      this.status = status;
      this.code = code;
    }
  };
  var COUNTS = {
    waunakee: 120,
    verona: 100,
    eastmad: 80,
    deforest: 60,
    goninjaW: 40,
    goninjaV: 30
  };
  function planFor(brand, index) {
    const slot = index % 20;
    if (brand === "goninja") {
      return slot < 14 ? { amountCents: 8900, cadence: "every_4_weeks" } : { amountCents: 5e3, cadence: "monthly" };
    }
    if (slot < 11) return { amountCents: 20900, cadence: "every_4_weeks" };
    if (slot < 15) return { amountCents: 24900, cadence: "every_4_weeks" };
    if (slot < 17) return { amountCents: 29900, cadence: "every_4_weeks" };
    if (slot < 19) return { amountCents: 11900, cadence: "monthly" };
    return { amountCents: 34900, cadence: "every_4_weeks" };
  }
  function demoMemberships() {
    const rows = [];
    for (const school of SCHOOL_LIST) {
      const count = COUNTS[school.id];
      for (let i = 0; i < count; i += 1) {
        const plan = planFor(school.brand, i);
        const day = String(i % 28 + 1).padStart(2, "0");
        rows.push({
          id: school.id + "-" + i,
          locationId: school.id,
          status: i % 17 === 0 ? "past_due" : "active",
          anchor: "2024-01-" + day,
          cadence: plan.cadence,
          amountCents: plan.amountCents,
          kind: "tuition"
        });
      }
    }
    rows.push({
      id: "waunakee-hold",
      locationId: "waunakee",
      status: "active",
      anchor: "2026-11-03",
      cadence: "every_4_weeks",
      amountCents: 20900,
      kind: "tuition"
    });
    const noise = [
      { id: "noise-shop", locationId: "waunakee", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 4500, kind: "proshop" },
      { id: "noise-camp", locationId: "eastmad", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 12e3, kind: "camp" },
      { id: "noise-event", locationId: "verona", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 8e3, kind: "event" },
      { id: "noise-party", locationId: "goninjaW", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 18900, kind: "party" },
      { id: "noise-test", locationId: "deforest", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 4500, kind: "testing" },
      { id: "noise-fee", locationId: "waunakee", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 3500, kind: "fee" },
      { id: "noise-proc", locationId: "waunakee", status: "active", anchor: "2026-11-01", cadence: "monthly", amountCents: 607, kind: "processing_fee", feeCents: 607 },
      { id: "noise-cancel", locationId: "waunakee", status: "cancelled", anchor: "2026-11-01", cadence: "monthly", amountCents: 20900, kind: "tuition" },
      { id: "noise-trial", locationId: "verona", status: "trial", anchor: "2026-11-01", cadence: "monthly", amountCents: 0, kind: "tuition" },
      { id: "noise-frozen", locationId: "eastmad", status: "hold", anchor: "2026-11-01", cadence: "monthly", amountCents: 20900, kind: "tuition" }
    ];
    return rows.concat(noise);
  }
  function demoHolds() {
    return [{ membershipId: "waunakee-hold", startOn: "2026-12-01", endOn: "2026-12-31", status: "approved" }];
  }
  function monthKey(iso) {
    return iso.slice(0, 7);
  }
  function shiftMonth(key, offset) {
    const [y, m] = key.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + offset, 1));
    const year = dt.getUTCFullYear();
    const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
    return year + "-" + month;
  }
  function monthLabel(key) {
    const [y, m] = key.split("-").map(Number);
    return MONTH_NAMES[m - 1] + " " + y;
  }
  function monthEnd(key) {
    const [y, m] = key.split("-").map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return key + "-" + String(last).padStart(2, "0");
  }
  function held(holds, membershipId, day) {
    return holds.some((hold) => hold.membershipId === membershipId && HOLD_SKIPS.has(hold.status) && hold.startOn <= day && hold.endOn >= day);
  }
  function draftsFor(row, from, through, holds) {
    if ((row.kind || "tuition") !== "tuition") return [];
    if (!BILLABLE.has(row.status)) return [];
    if (!row.amountCents || row.amountCents < 0) return [];
    if (row.cadence === "prepaid_term") return [];
    return draftDates({ anchor: row.anchor, cadence: row.cadence, from, through }).filter((day) => {
      if (row.cancelEffectiveOn && day >= row.cancelEffectiveOn) return false;
      if (row.endsOn && day > row.endsOn) return false;
      return !held(holds, row.id, day);
    });
  }
  function blankMonth(key, currentKey) {
    return {
      month: key,
      label: monthLabel(key),
      scheduledCents: 0,
      remainingCents: 0,
      chargeCount: 0,
      memberCount: 0,
      current: key === currentKey
    };
  }
  function addDraft(bucket, key, row, day, asOf) {
    const found = bucket.get(key) || { cents: 0, remaining: 0, charges: 0, members: /* @__PURE__ */ new Set() };
    found.cents += row.amountCents;
    if (day >= asOf) found.remaining += row.amountCents;
    found.charges += 1;
    found.members.add(row.id);
    bucket.set(key, found);
  }
  function monthsFrom(rows, holds, keys, asOf) {
    const from = keys[0] + "-01";
    const through = monthEnd(keys[keys.length - 1]);
    const currentKey = monthKey(asOf);
    const bucket = /* @__PURE__ */ new Map();
    for (const row of rows) {
      for (const day of draftsFor(row, from, through, holds)) {
        const key = monthKey(day);
        if (!keys.includes(key)) continue;
        addDraft(bucket, key, row, day, asOf);
      }
    }
    return keys.map((key) => {
      const found = bucket.get(key);
      if (!found) return blankMonth(key, currentKey);
      return {
        month: key,
        label: monthLabel(key),
        scheduledCents: found.cents,
        remainingCents: found.remaining,
        chargeCount: found.charges,
        memberCount: found.members.size,
        current: key === currentKey
      };
    });
  }
  function seriesFor(label, brand, parts) {
    if (!parts.length) return null;
    const months = parts[0].map((month, index) => {
      const rows = parts.map((part) => part[index]);
      return {
        month: month.month,
        label: month.label,
        scheduledCents: rows.reduce((sum, row) => sum + row.scheduledCents, 0),
        remainingCents: rows.reduce((sum, row) => sum + row.remainingCents, 0),
        chargeCount: rows.reduce((sum, row) => sum + row.chargeCount, 0),
        memberCount: rows.reduce((sum, row) => sum + row.memberCount, 0),
        current: month.current
      };
    });
    return { label, brand, months, current: months[0] };
  }
  function scheduledTuitionReport(input) {
    const asOf = input.asOf && /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) ? input.asOf : "2026-11-24";
    const count = input.months == null ? 12 : input.months;
    if (!Number.isInteger(count) || count < 1 || count > 13) {
      throw new TuitionInputError(400, "bad_months", "months must be a whole number from 1 to 13.");
    }
    const requested = !input.locationId || input.locationId === "all" ? "all" : input.locationId;
    if (requested !== "all" && !isSchoolId(requested)) {
      throw new TuitionInputError(400, "bad_location", "Unknown school.");
    }
    if (requested !== "all" && input.allowedLocationIds != null && !input.allowedLocationIds.includes(requested)) {
      throw new TuitionInputError(403, "forbidden", "That school is outside this login.");
    }
    const allowed = input.allowedLocationIds;
    const schools = SCHOOL_LIST.filter((school) => {
      if (requested !== "all" && school.id !== requested) return false;
      if (allowed != null && !allowed.includes(school.id)) return false;
      return true;
    });
    const keys = Array.from({ length: count }, (_, index) => shiftMonth(monthKey(asOf), index));
    const holds = input.holds || [];
    const bySchool = schools.map((school) => {
      const rows = input.memberships.filter((row) => row.locationId === school.id);
      const months = monthsFrom(rows, holds, keys, asOf);
      return { locationId: school.id, name: school.name, brand: school.brand, months, current: months[0] };
    });
    const lvlup = bySchool.filter((school) => school.brand === "lvlup");
    const goninja = bySchool.filter((school) => school.brand === "goninja");
    const lvlupLabel = requested === "all" ? "LVLUP Martial Arts" : lvlup[0] ? lvlup[0].name : "LVLUP Martial Arts";
    const goninjaLabel = goninja.length === 1 ? goninja[0].name : "Go Ninja";
    return {
      fixture: input.fixture !== false,
      live: false,
      charges: false,
      asOf,
      locationId: requested === "all" ? "all" : requested,
      beltTesting: "included",
      excludes: ["pro shop", "events", "camps", "parties", "fees", "processing fees"],
      months: count,
      lvlup: seriesFor(lvlupLabel, "lvlup", lvlup.map((school) => school.months)),
      goninja: seriesFor(goninjaLabel, "goninja", goninja.map((school) => school.months)),
      schools: bySchool
    };
  }
  function demoReport(input = {}) {
    return scheduledTuitionReport({
      memberships: demoMemberships(),
      holds: demoHolds(),
      locationId: input.locationId,
      months: input.months,
      asOf: input.asOf,
      allowedLocationIds: input.allowedLocationIds,
      fixture: true
    });
  }
  function projectMonth(collectedCents, remainingTuitionCents) {
    return collectedCents + Math.round(Math.max(0, remainingTuitionCents) * 0.96);
  }
  function formatTuition(cents) {
    const sign = cents < 0 ? "-" : "";
    const abs = Math.abs(Math.round(cents));
    const dollars = Math.floor(abs / 100).toLocaleString("en-US");
    const coins = abs % 100;
    return coins ? sign + "$" + dollars + "." + String(coins).padStart(2, "0") : sign + "$" + dollars;
  }

  // src/school-home-browser.ts
  var root = globalThis;
  root.LvlupSchoolHome = {
    SCHOOLS: SCHOOL_LIST,
    STORAGE_KEY: SCHOOL_SCOPE_KEY,
    schoolsForStaff,
    resolveSchoolScope,
    parseHomeSchool,
    demoReport,
    formatTuition,
    projectMonth
  };
})();
