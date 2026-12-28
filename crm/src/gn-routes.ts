/**
 * Every path under /v1/goninja/, for staff. The Worker calls handleGoNinja with the parts of the
 * path, the search, the body, and the login, beside the party board. A path it does not know is
 * "not found". An error is thrown as everywhere, except a refusal that also says what is there
 * now, which is answered here so the page gets both.
 */
import { afterSchool } from './after-school.ts';
import { addStudent, addToLine, changeRequest, leave, quote, saveSetup, waitlist } from './after-school-spots.ts';
import { chicagoToday } from './dates.ts';
import { door, GnRefusal, notFound, type Answer, type Ctx, type GnInput } from './gn-access.ts';
import { answerBookStop, answerCanceled, booking, deskBook, deskCard, deskOrder, deskQuote, giveDate, keepSpot, moveAnswered, openSession, priceSession, saveBooking, savePrices } from './gn-booking-staff.ts';
import { credits, endCredit, giveCredit, useCredit } from './gn-credits.ts';
import { findAnyone } from './gn-find.ts';
import { changeKid, findKids, sameKid } from './gn-kids.ts';
import { addSession, cancelSession, changeSpots, editSession, listSessions, roster, switches } from './gn-sessions.ts';
import { addKid, changeSpot, moveSpot, putBack, removeSpot, studentSpots } from './gn-spots.ts';
import { answerTold } from './gn-told.ts';
import { checkIn, pickedUp, undoVisit } from './gn-visits.ts';

/** `now` is only for tests around midnight and the clock changes. */
export async function handleGoNinja(input: GnInput, now = new Date()): Promise<Answer> {
  const { actor, sides } = await door(input.pool, input.actor);
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : {};
  const ctx: Ctx = { pool: input.pool, actor, sides, search: input.search, body, now, today: chicagoToday(now), env: (input.env ?? {}) as Ctx['env'], deps: input.deps ?? {} };
  try {
    return await run(ctx, input.method, input.parts.slice(2));
  } catch (err) {
    if (!(err instanceof GnRefusal)) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message }, ...await err.more(input.pool) } };
  }
}

function run(ctx: Ctx, method: string, parts: string[]): Promise<Answer> {
  const [what, id, sub] = parts;
  const route = `${method} ${[what, id === undefined ? null : ':id', sub ?? null].filter(Boolean).join('/')}`;
  if (parts.length > 3) throw notFound();
  switch (route) {
    case 'GET after-school': return afterSchool(ctx);
    case 'PUT after-school': return saveSetup(ctx);
    case 'GET after-school/:id': if (id !== 'waitlist') throw notFound(); return waitlist(ctx);
    case 'POST after-school/:id':
      return id === 'quote' ? quote(ctx) : id === 'students' ? addStudent(ctx) : id === 'waitlist' ? addToLine(ctx) : id === 'leave' ? leave(ctx) : changeRequest(ctx, id);
    case 'POST visits': return checkIn(ctx);
    case 'POST visits/:id/left': return pickedUp(ctx, id);
    case 'POST visits/:id/undo': return undoVisit(ctx, id);
    case 'POST kids': return changeKid(ctx);
    case 'GET kids': return findKids(ctx);
    case 'GET kids/:id': if (id !== 'spots') throw notFound(); return studentSpots(ctx);
    case 'POST kids/:id': if (id !== 'same') throw notFound(); return sameKid(ctx);
    case 'GET find': return findAnyone(ctx);
    case 'GET sessions': return listSessions(ctx);
    case 'POST sessions': return addSession(ctx);
    case 'GET sessions/:id': return roster(ctx, id);
    case 'PATCH sessions/:id': return editSession(ctx, id);
    case 'POST sessions/:id/spots': return changeSpots(ctx, id);
    case 'POST sessions/:id/cancel': return cancelSession(ctx, id);
    case 'POST sessions/:id/kids': return addKid(ctx, id);
    case 'PATCH spots/:id': return changeSpot(ctx, id);
    case 'POST spots/:id/remove': return removeSpot(ctx, id);
    case 'POST spots/:id/move': return moveSpot(ctx, id);
    case 'POST spots/:id/back': return putBack(ctx, id);
    case 'POST spots/:id/keep': return keepSpot(ctx, id);
    case 'POST spots/:id/canceled': return answerCanceled(ctx, id);
    case 'GET credits': return credits(ctx);
    case 'POST credits': return giveCredit(ctx);
    case 'POST credits/:id/use': return useCredit(ctx, id);
    case 'POST credits/:id/end': return endCredit(ctx, id);
    case 'POST book-stops/:id': return answerBookStop(ctx, id);
    case 'POST told/:id': return answerTold(ctx, id);
    case 'GET booking': return booking(ctx);
    case 'PUT booking': return saveBooking(ctx);
    case 'PUT prices': return savePrices(ctx);
    case 'POST sessions/:id/booking': return openSession(ctx, id);
    case 'POST sessions/:id/price': return priceSession(ctx, id);
    case 'GET pay-config': return deskCard(ctx);
    case 'POST orders': return deskBook(ctx);
    case 'POST orders/:id': if (id !== 'quote') throw notFound(); return deskQuote(ctx);
    case 'GET orders/:id': return deskOrder(ctx, id);
    case 'POST orders/:id/place': return giveDate(ctx, id);
    case 'POST moves/:id/done': return moveAnswered(ctx, id);
    case 'GET switches': case 'PUT switches': return switches(ctx, method);
    default: throw notFound();
  }
}
