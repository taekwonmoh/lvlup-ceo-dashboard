/* Split payments on a live profile: two people who each pay part of the tuition, from their
   own card or bank account. GET /v1/billing/splits?memberId= has everything on the page.
   What happens to the very next bill comes from POST splits/preview, and saving sends back
   the previewKey, so what staff saw is what is saved. Saving emails nobody. The two emails
   go out only from their own button, and "Sent" is only shown when the server says so. */
(function (root) {
  var pages = {}; // by member: { state: 'loading' | 'ready' | 'hidden' | 'error', body, message }
  var sheet = null; // the open question, see open()
  var busy = false;
  var BASE = '/v1/billing/splits';

  function typed(id, saved) {
    var node = document.getElementById(id);
    return node ? String(node.value == null ? '' : node.value) : saved;
  }
  function centsOf(text) {
    var cleaned = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    return /^\d+(\.\d{1,2})?$/.test(cleaned) ? Math.round(Number(cleaned) * 100) : null;
  }
  function day(iso) {
    return iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }); }
  function first(name) { return String(name || '').split(' ')[0] || 'This payer'; }
  function listed(names) { return names.length < 3 ? names.join(' and ') : names.slice(0, -1).join(', ') + ', and ' + names[names.length - 1]; }
  function messageOf(res, otherwise) { return (res && res.body && res.body.error && res.body.error.message) || otherwise; }
  function codeOf(res) { return (res && res.body && res.body.error && res.body.error.code) || ''; }
  function detailsOf(res) { return (res && res.body && res.body.error && res.body.error.details) || {}; }
  function btn(ctx, act, label, attrs, primary) {
    var more = Object.keys(attrs || {}).map(function (name) { return ' data-' + name + '="' + ctx.esc(attrs[name]) + '"'; }).join('');
    return '<button type="button" class="big' + (primary ? ' primary' : '') + '" data-act="' + act + '"' + more + (busy ? ' disabled' : '') + '>' + ctx.esc(label) + '</button>';
  }
  function link(ctx, act, label, attrs) { return btn(ctx, act, label, attrs).replace('class="big"', 'class="textbtn"'); }
  function alertHtml(ctx, text) { return text ? '<p class="note" role="alert">' + ctx.esc(text) + '</p>' : ''; }
  function radio(ctx, act, value, on, label) {
    return '<label class="sp-choice"><input type="radio" name="' + act + '" data-act="' + act + '" data-value="' + ctx.esc(value) + '"' + (on ? ' checked' : '') + (busy ? ' disabled' : '') + '><span>' + ctx.esc(label) + '</span></label>';
  }
  function bodyOf(memberId) { return pages[memberId] && pages[memberId].body; }
  function personOf(body, id) { return body.people.filter(function (row) { return row.id === id; })[0] || null; }
  function schoolName(ctx, id) { var row = ctx.school ? ctx.school(id) : null; return (row && row.name) || id; }

  // ---- The section on a profile -----------------------------------------------

  /** Read again each time the profile is. A login without billing access gets no section. */
  function load(ctx, memberId) {
    var mine = { state: 'loading', body: bodyOf(memberId) || null, message: '' };
    pages[memberId] = mine;
    return ctx.api(BASE + '?memberId=' + encodeURIComponent(memberId)).then(function (res) {
      if (pages[memberId] !== mine) return;
      // Turned off: no section, but a family that has a split already is told why nothing is charged.
      if (res && res.ok && res.body && res.body.off) pages[memberId] = { state: res.body.saved ? 'off' : 'hidden', body: null, message: '' };
      else if (res && res.ok && res.body && Array.isArray(res.body.splits)) pages[memberId] = { state: 'ready', body: res.body, message: '' };
      else if (res && (res.status === 403 || res.status === 404)) pages[memberId] = { state: 'hidden', body: null, message: '' };
      else pages[memberId] = { state: 'error', body: mine.body, message: 'Split payments did not load.' };
      ctx.render();
    });
  }

  function put(memberId, split) {
    var body = bodyOf(memberId);
    if (!body || !split) return;
    var found = false;
    body.splits = body.splits.map(function (row) { if (row.id !== split.id) return row; found = true; return split; });
    if (!found) body.splits.unshift(split);
  }

  var ASK_LEAD = 'Copy the link and give it to them, or ask a lead to add the email.';
  var STATE = {
    by_hand: ['', 'Pays by hand'], nothing_to_pay: ['', 'Nothing to pay'], needs_method: ['bad', 'Waiting for a card or bank account'],
    needs_agreement: ['bad', 'Has not agreed yet'], needs_date: ['bad', 'Waiting for the first charge date'], ready: ['ok', 'Ready'],
  };
  var HOW = { portal: 'online', setup_link: 'from the email link', staff_in_person: 'in person, written down by staff' };

  function shareWords(ctx, split, payer) {
    if (split.share.kind === 'percent') return (payer.slot === 1 ? split.share.firstPercent : 100 - split.share.firstPercent) + '%';
    return split.share.slot === payer.slot ? ctx.money(split.share.cents) : 'The rest';
  }
  function methodName(method) { return method.type === 'bank' ? 'Bank account' + (method.last4 ? ' ending ' + method.last4 : '') : (method.brand || 'Card') + (method.last4 ? ' ending ' + method.last4 : ''); }

  function emailedText(payer) {
    var row = payer.emailed;
    if (!payer.email) return 'No email on file.';
    if (!row) return 'Not emailed.';
    if (!row.sent) return 'Could not send on ' + day(row.on) + '. ' + (row.why || '');
    return 'Emailed on ' + day(row.on) + (row.oldAddress ? ' at the old address, ' + row.to + '. That link has ended. Email them again' : '') + '.' + (row.used || row.oldAddress ? '' : row.opened ? ' They opened the link.' : '');
  }

  /** What is done and what is still open, in the order it happens. */
  function stepsHtml(ctx, payer) {
    var esc = ctx.esc;
    if (payer.state === 'by_hand') return '<p class="meta">Staff record each payment.</p>';
    if (payer.state === 'nothing_to_pay') return '';
    var added = payer.methods.length > 0;
    var rows = [
      [!!(payer.emailed && payer.emailed.sent), emailedText(payer)],
      [added, added ? payer.methods.map(function (row) { return methodName(row) + (row.addedBy === 'payer' ? ', added by ' + first(payer.name) : ''); }).join('. ') + '.' : 'No card or bank account yet.'],
      [!!payer.agreed && payer.state !== 'needs_agreement', payer.agreed && payer.state === 'needs_agreement' ? 'Agreed on ' + day(payer.agreed.on) + ', but the card, the price, or the plan changed after that. They have to agree again.' : payer.agreed ? 'Agreed on ' + day(payer.agreed.on) + ', ' + (HOW[payer.agreed.how] || payer.agreed.how) + '.' : 'Has not agreed to be charged.'],
    ];
    if (payer.state === 'needs_date') rows.push([false, 'Tell ' + first(payer.name) + ' the first charge date.' + (payer.nextOn ? ' The next bill is ' + day(payer.nextOn) + '.' : '')]);
    return '<ul class="sp-steps">' + rows.map(function (row) { return '<li class="' + (row[0] ? 'done' : 'open') + '"><span class="sp-mark" aria-hidden="true">' + (row[0] ? '✓' : '○') + '</span><span>' + esc(row[1]) + '</span></li>'; }).join('') + '</ul>';
  }

  /** One link works at a time, so a new one ends the one that was emailed. */
  function linkNote(ctx, payer) {
    return payer.emailed && payer.emailed.sent && !payer.emailed.used ? '<p class="meta">Copy link makes a new link. The one in the email stops working.</p>' : '';
  }

  function payerHtml(ctx, body, split, payer) {
    var esc = ctx.esc;
    var can = body.can;
    var on = { member: body.student.id, id: split.id, slot: payer.slot };
    var state = STATE[payer.state] || ['', payer.state];
    var acts = [];
    var charge = '';
    if (!can.readOnly && !split.endsOn && payer.inFamily) {
      if (payer.state === 'needs_agreement' && payer.agreeText) acts.push(btn(ctx, 'sp-agreed', 'They agreed in person', on));
      if (payer.state === 'needs_date' && payer.nextOn) acts.push(btn(ctx, 'sp-date', 'Told them the first date', on));
      if (payer.state !== 'by_hand' && payer.state !== 'nothing_to_pay') {
        if (payer.state !== 'ready') { if (payer.email) acts.push(btn(ctx, 'sp-emails', payer.emailed && payer.emailed.sent ? 'Email again' : 'Email the link', on)); acts.push(btn(ctx, 'sp-link', 'Copy link', on)); }
        if (can.changeEmails) acts.push(btn(ctx, 'sp-address', payer.email ? 'Change the email' : 'Add an email', on));
        if (payer.agreed) acts.push(btn(ctx, 'sp-unagree', 'Stop charging this payer', on));
      }
    }
    if (payer.nextCharge && !split.endsOn) charge = payer.nextCharge.checking ? 'A payment has to be looked at first, so ' + first(payer.name) + ' has no charge date yet. See Shares not paid yet, or Billing run.' : payer.nextCharge.on ? 'Next charge: ' + day(payer.nextCharge.on) + '.' : '';
    var lines = payer.shares.filter(function (row) { return row.shareCents > 0; }).map(function (row) {
      return (row.whole ? 'All of ' + listed(row.students) + '’s tuition' + (row.until ? ' before ' + day(row.until) : '') + ': ' : payer.shares.length > 1 ? listed(row.students) + ': ' : '') + ctx.money(row.shareCents) + ' ' + row.every + (row.changes || []).map(function (next) { return ', then ' + ctx.money(next.shareCents) + ' from ' + day(next.on); }).join('');
    });
    return '<div class="sp-payer"><div class="split"><strong>' + esc(payer.name) + '</strong><span class="badge ' + state[0] + '">' + esc(state[1]) + '</span></div>' +
      '<p>' + esc([shareWords(ctx, split, payer)].concat(lines).join(' · ')) + '</p>' +
      (payer.inFamily ? '' : '<p class="note">' + esc(first(payer.name)) + ' is not on this family any more, so nothing is billed. Change or end the split.</p>') +
      '<p class="meta">' + esc(payer.email || 'No email on file' + (can.changeEmails ? '' : '. ' + ASK_LEAD)) + '</p>' + stepsHtml(ctx, payer) + (charge ? '<p class="meta">' + esc(charge) + '</p>' : '') +
      (acts.length ? '<div class="sp-acts">' + acts.join('') + '</div>' + (acts.join('').indexOf('sp-link') >= 0 ? linkNote(ctx, payer) : '') : '') + '</div>';
  }

  function studentWords(body, split) {
    if (split.allStudents) return body.students.length > 1 ? 'All students in this family' : body.student.name;
    var kid = body.students.filter(function (row) { return row.id === split.memberId; })[0];
    return kid ? kid.name : body.student.name;
  }

  function chooseHtml(ctx, body, split) {
    var on = { member: body.student.id, id: split.id };
    return '<p class="note"><strong>Nothing is billed until you choose who pays.</strong> Neither payer is charged for the other by itself.</p>' +
      (body.can.readOnly ? '' : '<div class="sp-acts">' + split.payers.filter(function (payer) { return payer.inFamily; }).map(function (payer) {
        return btn(ctx, 'sp-allpay', first(payer.name) + ' pays all of it', { member: on.member, id: on.id, slot: payer.slot });
      }).join('') + btn(ctx, 'sp-again', 'Split it again', on) + btn(ctx, 'sp-choose', 'Back to one family bill', on) + '</div>');
  }

  function splitHtml(ctx, body, split) {
    var esc = ctx.esc;
    var on = { member: body.student.id, id: split.id };
    var over = split.endsOn && split.endsOn <= today();
    return '<div class="card sp-card"><div class="split"><strong>' + esc(studentWords(body, split)) + '</strong><span class="badge ' + (split.ready && !split.endsOn ? 'ok' : split.needsChoice ? 'bad' : '') + '">' +
      esc(split.endsOn ? (over ? 'Ended ' : 'Ends ') + day(split.endsOn) : split.ready ? 'Ready' : 'Not ready yet') + '</span></div>' +
      '<p class="meta">' + esc((split.startOn > today() ? 'Starts with the ' + day(split.startOn) + ' bill.' : 'Since the ' + day(split.startOn) + ' bill.') + (split.endsOn ? ' Bills already open keep their shares.' : '')) + '</p>' +
      (split.chargeBy && split.chargeBy >= today() && !split.endsOn ? '<p class="meta">' + esc('Both payers have until ' + day(split.chargeBy) + ' to agree to the first bill. Each one’s share is charged the morning after they agree, but not before the bill date.') + '</p>' : '') +
      split.payers.map(function (payer) { return payerHtml(ctx, body, split, payer); }).join('') +
      (split.needsChoice ? chooseHtml(ctx, body, split) : '') +
      (split.endsOn || body.can.readOnly ? '' : '<div class="sp-acts">' + btn(ctx, 'sp-change', 'Change the split', on) + btn(ctx, 'sp-end', 'End the split', on) + '</div>') + '</div>';
  }

  /** Two payers, and a saved card nobody said the owner of. It is not charged until somebody does. */
  function ownersHtml(ctx, body) {
    var split = body.splits.filter(function (row) { return !row.endsOn; })[0] || body.splits[0];
    var unknown = split ? body.methods.filter(function (row) { return !row.owner; }) : [];
    if (!unknown.length) return '';
    return '<div class="card sp-card"><strong>Whose is it?</strong><p class="meta">A saved card is used only for the person it belongs to.</p>' + unknown.map(function (method) {
      return '<div class="sp-payer"><strong>' + ctx.esc(method.label) + '</strong>' + (body.can.readOnly ? '' : '<div class="sp-acts">' + split.payers.filter(function (payer) { return payer.inFamily; }).map(function (payer) {
        return btn(ctx, 'sp-owner', 'It is ' + first(payer.name) + '’s', { member: body.student.id, method: method.id, person: payer.guardianId });
      }).join('') + '</div>') + '</div>';
    }).join('') + '</div>';
  }

  function notesHtml(ctx, body) {
    var shown = [];
    var waiting = body.tuition.filter(function (row) { return row.collector === 'gymdesk'; }).map(function (row) { return row.schoolId; });
    waiting.filter(function (id, index) { return waiting.indexOf(id) === index; }).forEach(function (id) {
      shown.push('GymDesk still collects for ' + schoolName(ctx, id) + '. You can set this up now. The CRM charges nothing until that school switches.');
    });
    body.splits.forEach(function (split) {
      split.payers.forEach(function (payer) {
        var person = personOf(body, payer.guardianId);
        if (person && person.sharedWith.length) shown.push(listed(person.sharedWith) + (person.sharedWith.length === 1 ? ' signs in' : ' sign in') + ' with ' + first(payer.name) + '’s email, so they see the same things.');
      });
    });
    return shown.filter(function (text, index) { return shown.indexOf(text) === index; }).map(function (text) { return '<p class="note">' + ctx.esc(text) + '</p>'; }).join('');
  }

  function wholeRows(ctx, bills) {
    return '<ul class="sp-steps">' + bills.map(function (bill) {
      return '<li class="' + (bill.chargeOn ? 'done' : 'open') + '"><span class="sp-mark" aria-hidden="true">' + (bill.chargeOn ? '✓' : '○') + '</span><span>' + ctx.esc(bill.text) + '</span></li>';
    }).join('') + '</ul>';
  }

  /** After a split ended: who staff said pays all of it, and the way to pick somebody else. */
  function choiceHtml(ctx, body, choice, bills) {
    var who = first(choice.name);
    return '<div class="card sp-card"><strong>' + ctx.esc(choice.byHand ? 'Paid by hand' : choice.name + (choice.inFamily ? ' pays the whole bill' : ' is not on this family any more')) + '</strong><p class="meta">' +
      ctx.esc(choice.byHand ? 'The CRM charges nobody for this.' : choice.inFamily ? 'Only ' + who + '’s own card or bank account is used.' : 'Nobody is charged until you choose who pays.') + '</p>' + wholeRows(ctx, bills) +
      (body.can.readOnly ? '' : '<div class="sp-acts">' + btn(ctx, 'sp-choose', 'Change who pays', { member: body.student.id, id: choice.splitId }) + '</div>') + '</div>';
  }

  /** Bills of this family that nobody splits: who pays each one, and whether it will be charged. */
  function wholeHtml(ctx, body) {
    var other = body.otherBills;
    if (!other || !other.bills.length) return '';
    var by = function (kind) { return other.bills.filter(function (bill) { return kind === 'rest' ? ['choice', 'other_bills'].indexOf(bill.decidedBy) < 0 : bill.decidedBy === kind; }); };
    var chosen = other.choices.map(function (choice) { return choiceHtml(ctx, body, choice, by('choice').filter(function (bill) { return bill.splitId === choice.splitId; })); }).join('');
    // Nothing here changes who pays these: one that was tried before, or one the desk collects.
    var rest = by('rest').length ? '<div class="card sp-card"><strong>Other whole bills</strong>' + wholeRows(ctx, by('rest')) + '</div>' : '';
    var open = by('other_bills');
    if (!open.length) return chosen + rest;
    var on = { member: body.student.id, id: other.splitId };
    var acts = body.can.readOnly ? '' : other.payers.filter(function (payer) { return payer.guardianId !== other.guardianId; }).map(function (payer) {
      return btn(ctx, 'sp-whole', first(payer.name) + ' pays these', { member: on.member, id: on.id, person: payer.guardianId });
    }).join('') + (other.agree ? btn(ctx, 'sp-yeswhole', 'They agreed in person', on, true) : '');
    var who = other.payers.filter(function (payer) { return payer.guardianId === other.guardianId; })[0];
    // Before a later start the card that paid until now goes on, so nobody has to agree to that again.
    var goes = open.every(function (bill) { return bill.chargeOn; });
    var says = who ? who.name + ' is set to pay ' + (open.length === 1 ? 'it' : 'them') + '.' + (goes ? '' : ' It is charged only after ' + first(who.name) + ' agrees to all of it.') : goes ? '' : 'Nobody has been chosen to pay these.';
    return chosen + '<div class="card sp-card"><strong>Bills that are not split</strong>' + (says ? '<p class="meta">' + ctx.esc(says) + '</p>' : '') +
      wholeRows(ctx, open) + (acts ? '<div class="sp-acts">' + acts + '</div>' : '') + '</div>' + rest;
  }

  function html(ctx, memberId) {
    var got = pages[memberId];
    if (!got || got.state === 'hidden') return '';
    var head = '<h2>Split payments</h2>';
    if (got.state === 'off') return head + '<p class="note">Split payments are turned off. Two people share this family’s tuition, so nothing is charged by itself. Ask an owner.</p>';
    if (!got.body) return got.state === 'error' ? head + '<p class="note">' + ctx.esc(got.message) + ' <button type="button" class="textbtn" data-act="sp-reload" data-member="' + ctx.esc(memberId) + '">Try again</button></p>' : '';
    var body = got.body;
    var unpaid = body.unpaid.length && root.CrmSplitUnpaid ? root.CrmSplitUnpaid.familyHtml(ctx, memberId, body) : '';
    if (!body.splits.length) {
      if (!unpaid && !body.tuition.length) return '';
      return '<section class="sp-section">' + head + '<div class="card"><p>Two people can each pay part of the tuition, from their own card or bank account.</p>' +
        (body.can.readOnly || !body.tuition.length ? '' : btn(ctx, 'sp-setup', 'Set up split payments', { member: memberId })) + '</div>' + wholeHtml(ctx, body) + unpaid + '</section>';
    }
    var covered = body.splits.some(function (row) { return row.allStudents || row.memberId === body.student.id; });
    return '<section class="sp-section">' + head + notesHtml(ctx, body) + body.splits.map(function (split) { return splitHtml(ctx, body, split); }).join('') + wholeHtml(ctx, body) + ownersHtml(ctx, body) + unpaid +
      (covered || body.can.readOnly ? '' : btn(ctx, 'sp-setup', 'Split ' + first(body.student.name) + '’s tuition too', { member: memberId })) + '</section>';
  }

  // ---- The setup sheet ----------------------------------------------------------

  function people(ctx, id, value, body) {
    return '<select id="' + id + '"' + (busy ? ' disabled' : '') + '><option value="">Choose</option>' + body.people.map(function (row) {
      return '<option value="' + ctx.esc(row.id) + '"' + (row.id === value ? ' selected' : '') + '>' + ctx.esc(row.name + (row.email ? ' · ' + row.email : ' · no email')) + '</option>';
    }).join('') + '</select>';
  }

  /** What is typed now goes into the draft, before the sheet is drawn again or sent. */
  function keep() {
    var d = sheet && sheet.draft;
    if (!d) return;
    d.payer1 = typed('sp-payer1', d.payer1);
    d.payer2 = typed('sp-payer2', d.payer2);
    d.percent = typed('sp-percent', d.percent);
    d.fixed = typed('sp-fixed', d.fixed);
    d.startOn = typed('sp-start', d.startOn);
    d.chargeBy = typed('sp-by', d.chargeBy);
    d.other = typed('sp-other', d.other);
    var body = bodyOf(sheet.memberId);
    if (body) body.methods.forEach(function (row) { d.owners[row.id] = typed('sp-own-' + row.id, d.owners[row.id] || ''); });
    if (sheet.person && sheet.person.first != null) ['first', 'last', 'email', 'phone'].forEach(function (name) { sheet.person[name] = typed('sp-new-' + name, sheet.person[name]); });
  }

  function draftFrom(body, split) {
    var one = body.people[0];
    var two = body.people.filter(function (row) { return one && row.id !== one.id; })[0];
    var d = { all: false, payer1: one ? one.id : '', payer2: two && body.people.length === 2 ? two.id : '', kind: 'percent', percent: '50', slot: 1, fixed: '', startOn: '', chargeBy: '', when: 'next', hand1: false, hand2: false, other: '', owners: {}, replacesId: null };
    body.methods.forEach(function (row) { d.owners[row.id] = row.owner ? row.owner.guardianId : ''; });
    if (!split) return d;
    d.all = split.allStudents;
    d.payer1 = split.payers[0].inFamily ? split.payers[0].guardianId : '';
    d.payer2 = split.payers[1].inFamily ? split.payers[1].guardianId : '';
    d.hand1 = split.payers[0].byHand;
    d.hand2 = split.payers[1].byHand;
    d.kind = split.share.kind;
    if (d.kind === 'percent') d.percent = String(split.share.firstPercent);
    else { d.slot = split.share.slot; d.fixed = (split.share.cents / 100).toFixed(2); }
    d.other = split.otherBillsGuardianId || '';
    return d;
  }

  /** Students with tuition that no split covers once this one is saved. */
  function others(body) {
    var split = body.splits.filter(function (row) { return !row.endsOn && row.id !== sheet.draft.replacesId; });
    return body.students.filter(function (row) {
      return row.id !== body.student.id && body.tuition.some(function (bill) { return bill.memberIds.indexOf(row.id) >= 0; }) && !split.some(function (one) { return one.allStudents || one.memberId === row.id; });
    });
  }

  function whoHtml(ctx, body) {
    var d = sheet.draft;
    var esc = ctx.esc;
    var kids = body.students.filter(function (row) { return row.active; });
    var second = body.people.filter(function (row) { return row.secondContact; })[0];
    var two = second ? second.secondContact.emails || [] : [];
    var form = sheet.person ? '<div class="sp-new"><strong>' + esc(sheet.person.from ? 'Who is ' + (two.length > 1 ? 'the second payer' : second.secondContact.email || second.secondContact.phone) + '?' : 'Add a person') + '</strong>' +
        (sheet.person.from && two.length > 1 ? '<fieldset><legend>Which email is theirs?</legend>' + two.map(function (email) { return radio(ctx, 'sp-which', email, sheet.person.which === email, email); }).join('') + '<p class="meta">The other one stays with ' + esc(first(second.name)) + '.</p></fieldset>' : '') +
        '<div class="sp-pair"><label>First name<input id="sp-new-first" autocomplete="off" maxlength="80" value="' + esc(typed('sp-new-first', sheet.person.first)) + '"></label>' +
        '<label>Last name<input id="sp-new-last" autocomplete="off" maxlength="80" value="' + esc(typed('sp-new-last', sheet.person.last)) + '"></label></div>' +
        (sheet.person.from ? '<p class="meta">' + esc(first(second.name)) + (two.length > 1 ? ' is no longer reached at the one you choose.' : ' is no longer reached there.') + ' This person gets their own place on the family.</p>'
          : (body.can.changeEmails ? '<label>Their own email<input id="sp-new-email" type="email" autocomplete="off" value="' + esc(typed('sp-new-email', sheet.person.email)) + '"></label>' : '<p class="meta">A lead adds the email. You can also copy the link and give it to them.</p>') +
            '<label>Phone<input id="sp-new-phone" type="tel" autocomplete="off" value="' + esc(typed('sp-new-phone', sheet.person.phone)) + '"></label>') +
        '<p class="meta">This saves the person on the family now. It does not change who can pick up a student.</p>' + alertHtml(ctx, sheet.person.message) +
        '<div class="sp-acts">' + btn(ctx, 'sp-person-save', busy ? 'Saving…' : 'Save this person', null, true) + btn(ctx, 'sp-person-close', 'Back') + '</div></div>'
      : '<div class="sp-acts">' + (second ? btn(ctx, 'sp-person', two.length > 1 ? 'Use ' + first(second.name) + '’s other email as the second payer' : 'Use ' + (second.secondContact.email || second.secondContact.phone) + ' as the second payer', { from: second.id }) : '') + btn(ctx, 'sp-person', 'Add a person') + '</div>';
    return (kids.length > 1 ? '<fieldset><legend>Whose tuition?</legend>' + radio(ctx, 'sp-all', '0', !d.all, 'Just ' + body.student.name) + radio(ctx, 'sp-all', '1', d.all, 'All students: ' + listed(kids.map(function (row) { return row.name; }))) + '</fieldset>' : '<p>' + esc(body.student.name) + '</p>') +
      '<label>First payer' + people(ctx, 'sp-payer1', typed('sp-payer1', d.payer1), body) + '</label><label>Second payer' + people(ctx, 'sp-payer2', sheet.pick || typed('sp-payer2', d.payer2), body) + '</label>' +
      (sheet.added ? '<p class="sp-sent" role="status">' + esc(sheet.added) + ' is on the family now.</p>' : '') + form;
  }

  function howHtml(ctx, body) {
    var d = sheet.draft;
    var esc = ctx.esc;
    var one = first((personOf(body, d.payer1) || {}).name);
    var two = first((personOf(body, d.payer2) || {}).name);
    var percent = typed('sp-percent', d.percent);
    var off = busy ? ' disabled' : '';
    var ask = body.methods.filter(function (row) { return !row.owner; });
    var left = d.all ? [] : others(body);
    return '<fieldset><legend>How much?</legend>' + radio(ctx, 'sp-kind', 'percent', d.kind === 'percent', 'By percent') + radio(ctx, 'sp-kind', 'fixed', d.kind === 'fixed', 'A set dollar amount for one payer') + '</fieldset>' +
      (d.kind === 'percent'
        ? '<label>' + esc(one) + ' pays, in percent<input id="sp-percent" inputmode="numeric" autocomplete="off" value="' + esc(percent) + '"' + off + '></label><p class="meta">' + esc(two) + ' pays the rest. 50 is half each. An odd cent goes to ' + esc(one) + '.</p>'
        : '<fieldset><legend>Who pays the set amount?</legend>' + radio(ctx, 'sp-slot', '1', d.slot === 1, one) + radio(ctx, 'sp-slot', '2', d.slot === 2, two) + '</fieldset>' +
          '<label>Dollars each time<input id="sp-fixed" inputmode="decimal" autocomplete="off" value="' + esc(typed('sp-fixed', d.fixed)) + '"' + off + '></label><p class="meta">' + esc(d.slot === 1 ? two : one) + ' pays the rest, even when the price or a credit changes the bill.</p>') +
      '<fieldset><legend>When does it start?</legend>' + radio(ctx, 'sp-when', 'next', d.when === 'next', 'With the next bill') + radio(ctx, 'sp-when', 'date', d.when === 'date', 'On a day I pick') + '</fieldset>' +
      (d.when === 'date' ? '<label>First day<input type="date" id="sp-start" value="' + esc(typed('sp-start', d.startOn)) + '"' + off + '></label><p class="meta">The first bill on or after that day is split.</p>' : '') +
      '<label>Last day to agree (you can leave this empty)<input type="date" id="sp-by" value="' + esc(typed('sp-by', d.chargeBy)) + '"' + off + '></label><p class="meta">Pick a day to give both payers more time for the first split bill. Whoever adds a card or bank account and agrees by then is charged their share the next morning. Empty: a share nobody agreed to by the bill date is not charged by itself.</p>' +
      '<fieldset><legend>Does anyone pay by hand?</legend>' + [[1, one, d.hand1], [2, two, d.hand2]].map(function (row) {
        return '<label class="sp-choice"><input type="checkbox" data-act="sp-hand" data-slot="' + row[0] + '"' + (row[2] ? ' checked' : '') + off + '><span>' + esc(row[1] + ' pays by cash or check, and staff record it') + '</span></label>';
      }).join('') + '</fieldset>' +
      (ask.length ? '<fieldset><legend>Whose saved card is it?</legend><p class="meta">A card is only used for the person it belongs to.</p>' + ask.map(function (row) {
        var now = typed('sp-own-' + row.id, d.owners[row.id] || '');
        return '<label>' + esc(row.label) + '<select id="sp-own-' + esc(row.id) + '"' + off + '><option value="">I do not know. Do not use it.</option>' + [d.payer1, d.payer2].map(function (id) {
          return '<option value="' + esc(id) + '"' + (now === id ? ' selected' : '') + '>' + esc((personOf(body, id) || {}).name) + '</option>';
        }).join('') + '</select></label>';
      }).join('') + '</fieldset>' : '') +
      (left.length ? '<label>Who pays for ' + esc(listed(left.map(function (row) { return row.name; }))) + '?<select id="sp-other"' + off + '><option value="">Choose</option>' + [d.payer1, d.payer2].map(function (id) {
        return '<option value="' + esc(id) + '"' + (typed('sp-other', d.other) === id ? ' selected' : '') + '>' + esc((personOf(body, id) || {}).name) + '</option>';
      }).join('') + '</select></label><p class="meta">That tuition is not split. One person pays all of it.</p>' : '');
  }

  function previewHtml(ctx, body) {
    var esc = ctx.esc;
    var seen = sheet.preview;
    return '<p class="lede">This is what happens to the very next bill.</p>' + seen.bills.map(function (bill) {
      return '<div class="card sp-card"><div class="split"><strong>' + esc(day(bill.dueOn) + ' · ' + listed(bill.students)) + '</strong><strong class="tabular">' + esc(ctx.money(bill.tuitionCents)) + '</strong></div>' +
        '<p class="meta">' + esc([bill.planName, bill.every, bill.creditCents ? ctx.money(bill.priceCents) + ' less a credit of ' + ctx.money(bill.creditCents) : ''].filter(Boolean).join(' · ')) + '</p>' +
        (bill.reasonText ? '<p class="note">' + esc(bill.reasonText) + '</p>' : '') +
        '<ul class="sp-steps">' + bill.shares.map(function (share) {
          return '<li class="' + (share.charged ? 'done' : 'open') + '"><span class="sp-mark" aria-hidden="true">' + (share.charged ? '✓' : '○') + '</span><span>' + esc(share.text + (share.charged && share.feeCents ? ' With the fee of ' + ctx.money(share.feeCents) + ' that is ' + ctx.money(share.totalCents) + '.' : '')) + '</span></li>';
        }).join('') + '</ul></div>';
    }).join('') + (seen.bills.length ? '' : '<p class="note">There is no next bill yet. The split starts with the first one.</p>') +
      (seen.otherBills && seen.otherBills.length ? '<div class="card sp-card"><strong>Bills that are not split</strong>' + wholeRows(ctx, seen.otherBills) + '</div>' : '') +
      seen.notes.map(function (text) { return '<p class="note">' + esc(text) + '</p>'; }).join('') +
      (sheet.draft.replacesId ? '<p class="note">Bills already open keep their old shares. A payer whose amount changes has to agree again.</p>' : '') +
      '<p class="meta">Saving charges nothing and emails nobody. The next step has the two emails.</p>';
  }

  function emailHtml(ctx, body, split, email) {
    var esc = ctx.esc;
    var on = { slot: email.slot };
    var said = sheet.results[email.slot];
    var url = sheet.links[email.slot];
    var editing = sheet.address && sheet.address.slot === email.slot ? sheet.address : null;
    var payer = split.payers.filter(function (row) { return row.slot === email.slot; })[0];
    var none = !email.canSend && (email.to || payer.byHand || payer.state === 'nothing_to_pay');
    return '<div class="card sp-card"><div class="split"><strong>' + esc(email.name) + '</strong><span class="meta">' + esc(email.to || 'No email on file') + '</span></div>' +
      (none ? '<p class="meta">' + esc(email.why) + '</p>'
        : '<details class="sp-mail"' + (sheet.sentAny ? '' : ' open') + '><summary>' + esc(email.subject) + '</summary><div class="sp-text">' + esc(email.text) + '</div><p class="meta">The link is also a button in the email.</p></details>') +
      (said ? '<p class="' + (said.sent ? 'sp-sent' : 'note') + '" role="status">' + esc(said.message) + '</p>' : '') +
      (editing ? '<label>' + esc(first(email.name)) + '’s own email<input id="sp-email" type="email" autocomplete="off" value="' + esc(typed('sp-email', editing.email)) + '"></label>' + alertHtml(ctx, editing.message) +
          '<div class="sp-acts">' + btn(ctx, 'sp-address-save', busy ? 'Saving…' : 'Save the email', null, true) + btn(ctx, 'sp-address-close', 'Cancel') + '</div>'
        : none ? '' : '<div class="sp-acts">' + (email.canSend ? btn(ctx, 'sp-send', (said && said.sent ? 'Send again to ' : 'Send only to ') + first(email.name), on) : '') + btn(ctx, 'sp-link', 'Copy link', { slot: email.slot, member: sheet.memberId, id: split.id }) +
          (body.can.changeEmails ? btn(ctx, 'sp-address', email.to ? 'Change the email' : 'Add an email', { slot: email.slot, member: sheet.memberId, id: split.id }) : !email.to ? '<p class="meta">' + ASK_LEAD + '</p>' : '') + '</div>' + (url ? '' : linkNote(ctx, payer))) +
      (url ? '<label>Link for ' + esc(first(email.name)) + ' only, until ' + esc(day(url.expiresOn)) + '<input readonly id="sp-url-' + email.slot + '" value="' + esc(url.url) + '"></label><p class="meta">' + (url.copied ? 'Copied. ' : 'Copy it from the box. ') + 'Any earlier link for ' + esc(first(email.name)) + ' has stopped working.</p>' : '') + '</div>';
  }

  function emailsHtml(ctx, body, split) {
    if (!sheet.emails) return sheet.message ? '' : '<p class="quiet" role="status">Loading the emails.</p>';
    var ready = sheet.emails.filter(function (row) { return row.canSend; });
    return (sheet.saved ? '<p class="sp-sent" role="status">The split is saved. Nobody has been emailed yet.</p>' : '') +
      '<p class="lede">' + (sheet.sentAny ? 'Each person gets their own private link.' : 'This is exactly what each person will read. Nothing is sent until you press Send.') + '</p>' +
      (sheet.emailOn ? '' : '<p class="note">Sending email is turned off, so these cannot go out from here. Copy each link and send it yourself.</p>') +
      sheet.emails.map(function (row) { return emailHtml(ctx, body, split, row); }).join('') +
      (ready.length === 2 && sheet.emailOn ? btn(ctx, 'sp-send', busy ? 'Sending…' : sheet.sentAny ? 'Send to both parents again' : 'Send to both parents', { slot: 'both' }, !sheet.sentAny) : '');
  }

  var TITLE = { who: 'Who pays?', how: 'How is it split?', preview: 'What happens next', emails: 'Email both payers' };
  var STEPS = ['who', 'how', 'preview', 'emails'];

  /** The second payer's address is on the first parent's record too, so two people would read it. */
  function moveHtml(ctx) {
    var move = sheet.move;
    return move ? '<div class="sp-new"><p class="note">' + ctx.esc(move.email + ' is also on ' + move.fromName + '’s record, so both would get the emails sent there.') + '</p><div class="sp-acts">' +
      btn(ctx, 'sp-move', busy ? 'Moving…' : 'Take it off ' + first(move.fromName) + '. It is ' + first(move.toName) + '’s.', null, true) + '</div></div>' : '';
  }

  function setupHtml(ctx, body) {
    var split = sheet.splitId && body.splits.filter(function (row) { return row.id === sheet.splitId; })[0];
    var inner = sheet.step === 'who' ? whoHtml(ctx, body) : sheet.step === 'how' ? howHtml(ctx, body) : sheet.step === 'preview' ? previewHtml(ctx, body) : emailsHtml(ctx, body, split);
    var next = sheet.step === 'who' ? btn(ctx, 'sp-to-how', 'Next', null, true) : sheet.step === 'how' ? btn(ctx, 'sp-to-preview', busy ? 'Checking…' : 'See what happens next', null, true)
      : sheet.step === 'preview' ? btn(ctx, 'sp-save', busy ? 'Saving…' : sheet.draft.replacesId ? 'Save the change' : 'Save the split', null, true) : '';
    var back = sheet.step === 'how' ? btn(ctx, 'sp-back', 'Back', { step: 'who' }) : sheet.step === 'preview' ? btn(ctx, 'sp-back', 'Back', { step: 'how' }) : '';
    return (sheet.draft ? '<p class="meta">Step ' + (STEPS.indexOf(sheet.step) + 1) + ' of 4</p>' : '') + '<h2>' + TITLE[sheet.step] + '</h2>' + inner + alertHtml(ctx, sheet.message) + moveHtml(ctx) +
      '<div class="sp-acts sp-foot">' + (sheet.person ? '' : next + back) + btn(ctx, 'sp-close', sheet.step === 'emails' ? 'Done' : 'Cancel', null, sheet.step === 'emails' && sheet.sentAny) + '</div>';
  }

  // ---- The short questions --------------------------------------------------------

  function dateField(id, label, value) { return '<label>' + label + '<input type="date" id="' + id + '" max="' + today() + '" value="' + typed(id, value) + '"' + (busy ? ' disabled' : '') + '></label>'; }

  function footHtml(ctx, label) { return alertHtml(ctx, sheet.message) + '<div class="sp-acts sp-foot">' + btn(ctx, 'sp-yes', busy ? 'Saving…' : label, null, true) + btn(ctx, 'sp-close', 'Cancel') + '</div>'; }

  function agreedHtml(ctx, name, text) {
    var esc = ctx.esc;
    return '<h2>' + esc(name) + ' agreed in person</h2><p>Read this to ' + esc(name) + ' first:</p><blockquote class="sp-text">' + esc(text) + '</blockquote>' +
      '<label class="sp-choice"><input type="checkbox" data-act="sp-tick"' + (sheet.tick ? ' checked' : '') + '><span>' + esc(name + ' heard this and said yes') + '</span></label>' + dateField('sp-day', 'What day?', sheet.day) +
      '<p class="meta">Your name is saved with it.</p>' + footHtml(ctx, 'Save');
  }

  function questionHtml(ctx, body) {
    var esc = ctx.esc;
    var split = body.splits.filter(function (row) { return row.id === sheet.splitId; })[0];
    if (sheet.kind === 'yeswhole' && body.otherBills && body.otherBills.agree) {
      var asked = body.otherBills.payers.filter(function (row) { return row.guardianId === body.otherBills.guardianId; })[0];
      return agreedHtml(ctx, first(asked && asked.name), body.otherBills.agree.text);
    }
    if (!split && sheet.kind === 'choose' && choiceNow(body)) return chooseSheet(ctx, body, function (label) { return footHtml(ctx, label); });
    if (!split) return '<p>This split changed. Close this and look again.</p><div class="sp-acts">' + btn(ctx, 'sp-close', 'Close') + '</div>';
    var payer = split.payers.filter(function (row) { return row.slot === sheet.slot; })[0];
    var name = payer ? first(payer.name) : '';
    var foot = function (label) { return footHtml(ctx, label); };
    if (sheet.kind === 'agreed') return agreedHtml(ctx, name, payer.agreeText);
    if (sheet.kind === 'unagree') return '<h2>Stop charging ' + esc(name) + '?</h2><p>' + esc(name) + '’s share is not charged until they agree again. The other payer still pays only their own share.</p><label>Why? Only staff see this.<input id="sp-why" maxlength="300" autocomplete="off" value="' + esc(typed('sp-why', sheet.why)) + '"></label>' + foot('Stop charging');
    if (sheet.kind === 'date') return '<h2>First charge date</h2><p>Tell ' + esc(name) + ' that the first charge is on <strong>' + esc(day(payer.nextOn)) + '</strong>. Until you do, their share is not charged.</p>' + foot('I told ' + name);
    if (sheet.kind === 'address') return '<h2>' + esc(payer.name) + '</h2><label>Their own email<input id="sp-email" type="email" autocomplete="off" value="' + esc(typed('sp-email', sheet.email)) + '"></label><p class="meta">They sign in with this address too. Links sent to the old one stop working.</p>' + foot('Save the email');
    if (sheet.kind === 'link') return '<h2>Link for ' + esc(name) + ' only</h2>' + (sheet.url ? '<label>Works until ' + esc(day(sheet.url.expiresOn)) + '<input readonly id="sp-url" value="' + esc(sheet.url.url) + '"></label><p class="meta">' + (sheet.url.copied ? 'Copied. ' : 'Copy it from the box. ') + 'Give it only to ' + esc(name) + '. Any earlier link has stopped working.</p>' : alertHtml(ctx, sheet.message) || '<p class="quiet">Making the link.</p>') + '<div class="sp-acts sp-foot">' + btn(ctx, 'sp-close', 'Done') + '</div>';
    if (sheet.kind === 'end') return '<h2>End the split?</h2><p>It ends with the next bill. Bills already open keep their shares.</p><p class="note"><strong>Then nobody is billed until you choose who pays.</strong> The other payer is never charged for the whole bill by itself.</p>' + foot('End the split');
    return chooseSheet(ctx, body, foot);
  }

  /** The answer this sheet changes. Null while the split still waits for its first one. */
  function choiceNow(body) { return (body.otherBills ? body.otherBills.choices : []).filter(function (row) { return row.splitId === sheet.splitId; })[0] || null; }

  function chooseSheet(ctx, body, foot) {
    var esc = ctx.esc;
    var now = choiceNow(body);
    if (sheet.unknown) {
      return '<h2>Whose are these?</h2><p>Say whose each saved card is, so the bill never goes to the wrong parent.</p>' + sheet.unknown.map(function (method) {
        return '<label>' + esc(method.label) + '<select id="sp-own-' + esc(method.id) + '"><option value="">Choose</option>' + body.people.map(function (row) {
          return '<option value="' + esc(row.id) + '"' + (typed('sp-own-' + method.id, '') === row.id ? ' selected' : '') + '>' + esc(row.name) + '</option>';
        }).join('') + '</select></label>';
      }).join('') + foot('Next');
    }
    if (sheet.choice) {
      return '<h2>What happens next</h2>' + (sheet.choice.bills.length ? wholeRows(ctx, sheet.choice.bills) : '<p class="note">There is no next bill yet.</p>') +
        '<p class="meta">Saving charges nothing now. A student who is not in this split stays with the person who already pays for them.</p>' + alertHtml(ctx, sheet.message) +
        '<div class="sp-acts sp-foot">' + btn(ctx, 'sp-yes', busy ? 'Saving…' : 'Save', null, true) + btn(ctx, 'sp-unchoose', 'Back') + btn(ctx, 'sp-close', 'Cancel') + '</div>';
    }
    var who = personOf(body, sheet.person);
    var mine = body.methods.filter(function (row) { return !row.expired && (!row.owner || row.owner.guardianId === sheet.person); });
    return (now ? '<h2>Change who pays</h2><p class="meta">' + esc(now.byHand ? 'Now it is paid by hand.' : 'Now ' + now.name + ' pays the whole bill.') + ' This is for the next bill on. A bill that was already tried stays with the person whose card it was.</p>'
      : '<h2>Back to one family bill</h2><p class="meta">One person pays the whole price from the next bill on. Their own card stays private to them.</p>') + '<fieldset><legend>Who pays?</legend>' +
      body.people.map(function (row) { return radio(ctx, 'sp-one', row.id, sheet.person === row.id, row.name); }).join('') + radio(ctx, 'sp-one', 'hand', sheet.person === 'hand', 'Paid by hand. The CRM charges nobody.') + '</fieldset>' +
      (!who ? '' : !mine.length ? '<p class="note">' + esc(first(who.name)) + ' has no saved card or bank account. Add one first, or choose paid by hand.</p>'
        : '<label>Charge<select id="sp-card">' + mine.map(function (row) { return '<option value="' + esc(row.id) + '"' + (typed('sp-card', sheet.card) === row.id ? ' selected' : '') + '>' + esc(row.label) + '</option>'; }).join('') + '</select></label>' +
          '<label class="sp-choice"><input type="checkbox" data-act="sp-tick"' + (sheet.tick ? ' checked' : '') + '><span>' + esc(first(who.name) + ' agreed to pay the whole price') + '</span></label>' + dateField('sp-day', 'What day?', sheet.day)) + foot('See what happens next');
  }

  /** Drawn on every staff page, over the profile. */
  function dialog(ctx) {
    var body = sheet && bodyOf(sheet.memberId);
    if (!body || !ctx.live) return '';
    return '<div class="sheet sp-sheet"><button type="button" class="sheet-back" data-act="sp-close" aria-label="Close"' + (busy ? ' disabled' : '') + '></button><div class="panel" role="dialog" aria-modal="true" aria-label="Split payments">' +
      (sheet.kind === 'setup' ? setupHtml(ctx, body) : questionHtml(ctx, body)) + '</div></div>';
  }

  // ---- Sending --------------------------------------------------------------------

  function post(ctx, path, body, done, failed) {
    var mine = sheet;
    busy = true;
    if (mine) mine.message = '';
    ctx.render();
    return ctx.api(BASE + path, { method: 'POST', body: body || {} }).then(function (res) {
      busy = false;
      if (res && res.ok && res.body) done(res.body);
      else if (!failed || !failed(res)) {
        var said = messageOf(res, 'No answer came back. Close this and look again to see what was saved.');
        if (sheet && sheet === mine) mine.message = said; else ctx.toast('bad', said);
      }
      ctx.render();
    });
  }

  function request() {
    var d = sheet.draft;
    var cents = centsOf(d.fixed);
    var body = {
      memberId: sheet.memberId, allStudents: d.all, payers: [{ guardianId: d.payer1, byHand: d.hand1 }, { guardianId: d.payer2, byHand: d.hand2 }],
      share: d.kind === 'fixed' ? { kind: 'fixed', slot: d.slot, cents: cents } : { kind: 'percent', firstPercent: Number(d.percent) },
      owners: Object.keys(d.owners).filter(function (id) { return d.owners[id] && (d.owners[id] === d.payer1 || d.owners[id] === d.payer2) && !ownerNow(id); }).map(function (id) { return { profileId: id, guardianId: d.owners[id] }; }),
    };
    if (d.when === 'date' && d.startOn) body.startOn = d.startOn;
    if (d.chargeBy) body.chargeBy = d.chargeBy;
    if (!d.all && d.other) body.otherBillsGuardianId = d.other;
    if (d.replacesId) body.replacesId = d.replacesId;
    return body;
  }
  function ownerNow(id) { return bodyOf(sheet.memberId).methods.some(function (row) { return row.id === id && row.owner; }); }

  function wrong(body) {
    var d = sheet.draft;
    if (sheet.step === 'who') return !d.payer1 || !d.payer2 ? 'Choose both payers.' : d.payer1 === d.payer2 ? 'Choose two different people.' : '';
    if (d.kind === 'percent' && !(/^\d{1,3}$/.test(d.percent.trim()) && Number(d.percent) <= 100)) return 'Enter a whole percent from 0 to 100.';
    if (d.kind === 'fixed' && !centsOf(d.fixed)) return 'Enter the dollar amount one payer pays.';
    if (d.when === 'date' && !d.startOn) return 'Choose the first day.';
    if (!d.all && others(body).length && !d.other) return 'Choose who pays for the other students.';
    return '';
  }

  function preview(ctx, note) {
    post(ctx, '/preview', request(), function (body) { sheet.preview = body; sheet.step = 'preview'; sheet.message = note || ''; }, function (res) {
      var details = detailsOf(res);
      if (codeOf(res) === 'same_address' && details.move) { sheet.move = details.move; return true; }
      if (codeOf(res) === 'bad_charge_by') { sheet.step = 'how'; sheet.message = messageOf(res, 'Choose another last day to agree.'); return true; }
      if (codeOf(res) !== 'too_early' || !details.earliest) return false;
      sheet.step = 'how';
      sheet.message = messageOf(res, '') + (messageOf(res, '').indexOf(day(details.earliest)) < 0 ? ' The first day you can pick is ' + day(details.earliest) + '.' : '');
      return true;
    });
  }

  function save(ctx) {
    var asked = request();
    asked.previewKey = sheet.preview.previewKey;
    var mine = sheet;
    post(ctx, '', asked, function (body) {
      put(mine.memberId, body.split);
      mine.saved = true;
      showEmails(ctx, body.split.id);
      load(ctx, mine.memberId);
      if (ctx.memberChanged) ctx.memberChanged(mine.memberId);
    }, function (res) {
      if (codeOf(res) !== 'preview_changed') return false;
      preview(ctx, 'Something changed since you looked. This is what happens now. Nothing was saved yet.');
      return true;
    });
  }

  function showEmails(ctx, splitId) {
    var mine = sheet;
    mine.step = 'emails';
    mine.splitId = splitId;
    mine.emails = null;
    mine.message = '';
    ctx.render();
    return ctx.api(BASE + '/' + encodeURIComponent(splitId) + '/emails').then(function (res) {
      if (sheet !== mine) return;
      if (res && res.ok && res.body && Array.isArray(res.body.emails)) { mine.emails = res.body.emails; mine.emailOn = res.body.emailOn === true; }
      else mine.message = messageOf(res, 'The emails did not load. The split is saved. Close this and press “Email the link”.');
      ctx.render();
    });
  }

  function send(ctx, slot) {
    var mine = sheet;
    var rows = mine.emails.filter(function (row) { return row.canSend && (slot === 'both' || String(row.slot) === String(slot)); });
    var what = rows.map(function (row) { return row.slot + row.emailKey; }).join('|');
    // A press nobody answered is sent again with the same key, so it cannot email twice.
    if (!mine.press || mine.press.what !== what) mine.press = { what: what, key: root.crypto.randomUUID() };
    mine.saved = false;
    post(ctx, '/' + encodeURIComponent(mine.splitId) + '/emails/send', { send: rows.map(function (row) { return { slot: row.slot, emailKey: row.emailKey }; }), requestKey: mine.press.key }, function (body) {
      mine.press = null;
      body.results.forEach(function (row) { mine.results[row.slot] = row; if (row.sent) mine.sentAny = true; });
      load(ctx, mine.memberId);
    }, function (res) {
      if (codeOf(res) === 'email_changed') { mine.press = null; var said = messageOf(res, ''); showEmails(ctx, mine.splitId).then(function () { mine.message = said; ctx.render(); }); return true; }
      if (!res || !res.status || res.status >= 500) { mine.message = 'No answer came back, so an email may or may not have gone out. Press Send again. It will not send twice.'; return true; }
      mine.press = null;
      return false;
    });
  }

  function copy(text) {
    var board = root.navigator && root.navigator.clipboard;
    return board && board.writeText ? board.writeText(text).then(function () { return true; }, function () { return false; }) : Promise.resolve(false);
  }

  function makeLink(ctx, splitId, slot) {
    var mine = sheet;
    post(ctx, '/' + encodeURIComponent(splitId) + '/payers/' + slot + '/link', {}, function (body) {
      var made = { url: body.url, expiresOn: body.expiresOn, copied: false };
      if (mine.kind === 'setup') mine.links[slot] = made; else mine.url = made;
      copy(body.url).then(function (ok) { made.copied = ok; ctx.render(); });
    });
  }

  function open(kind, el, more) {
    sheet = Object.assign({
      kind: kind, memberId: el.getAttribute('data-member'), splitId: el.getAttribute('data-id') || '', slot: Number(el.getAttribute('data-slot')) || 0, message: '', day: today(), tick: false, why: '', email: '',
      step: 'who', draft: null, person: null, preview: null, emails: null, emailOn: true, results: {}, links: {}, address: null, sentAny: false, saved: false, press: null, unknown: null, url: null, pick: '', added: '', card: '', move: null, choice: null,
    }, more);
  }

  function savePerson(ctx) {
    var mine = sheet;
    var p = mine.person;
    var body = bodyOf(mine.memberId);
    var from = p.from && personOf(body, p.from);
    if (from && (from.secondContact.emails || []).length > 1 && !p.which) { p.message = 'Choose which email is theirs.'; ctx.render(); return; }
    if (!p.first.trim() || !p.last.trim()) { p.message = 'Type the first and last name.'; ctx.render(); return; }
    var ask = { memberId: mine.memberId, firstName: p.first.trim(), lastName: p.last.trim() };
    if (p.from) { ask.fromGuardianId = p.from; if (p.which) ask.email = p.which; }
    else { if (p.email.trim()) ask.email = p.email.trim(); if (p.phone.trim()) ask.phone = p.phone.trim(); }
    post(ctx, '/payer', ask, function (made) {
      mine.person = null;
      if (p.from) body.people.forEach(function (row) { if (row.id === p.from) row.secondContact = null; });
      body.people.push({ id: made.guardianId, name: made.name, email: made.email, phone: null, firstPayer: false, secondContact: null, sharedWith: [] });
      mine.draft.payer2 = made.guardianId;
      mine.pick = made.guardianId;
      mine.added = made.name;
      load(ctx, mine.memberId);
    }, function (res) {
      if (codeOf(res) === 'already_here' && detailsOf(res).guardianId) {
        mine.person = null;
        mine.pick = mine.draft.payer2 = detailsOf(res).guardianId;
        mine.message = messageOf(res, '');
      } else p.message = messageOf(res, 'No answer came back. Close this and look again to see what was saved.');
      return true;
    });
  }

  function answer(ctx) {
    var mine = sheet;
    var id = mine.memberId;
    var body = bodyOf(id);
    var split = body.splits.filter(function (row) { return row.id === mine.splitId; })[0];
    var payer = split && split.payers.filter(function (row) { return row.slot === mine.slot; })[0];
    var whole = mine.kind === 'yeswhole' && body.otherBills && body.otherBills.agree;
    if (whole) payer = { name: body.otherBills.payers.filter(function (row) { return row.guardianId === body.otherBills.guardianId; })[0].name, agreeKey: whole.key };
    var at = '/' + encodeURIComponent(mine.splitId);
    var done = function (text) {
      return function (res) {
        if (res.split) put(id, res.split);
        if (sheet === mine) sheet = null;
        ctx.toast('ok', text);
        load(ctx, id);
        if (root.CrmSplitUnpaid) root.CrmSplitUnpaid.reload();
        if (ctx.memberChanged) ctx.memberChanged(id);
      };
    };
    mine.day = typed('sp-day', mine.day);
    var say = function (text) { mine.message = text; ctx.render(); };
    if (mine.kind === 'agreed' || whole) {
      if (!mine.tick) return say('Tick the box once they said yes.');
      return post(ctx, at + '/payers/' + (whole ? whole.slot : mine.slot) + '/agreed', { agreedOn: mine.day, agreeKey: payer.agreeKey }, done('Saved. ' + first(payer.name) + ' agreed.'), function (res) {
        if (codeOf(res) !== 'terms_changed') return false;
        mine.tick = false;
        mine.message = messageOf(res, '');
        load(ctx, id);
        return true;
      });
    }
    if (mine.kind === 'unagree') { mine.why = typed('sp-why', '').trim(); if (!mine.why) return say('Say why.'); return post(ctx, at + '/payers/' + mine.slot + '/agreed', { agreed: false, reason: mine.why }, done('Saved. ' + first(payer.name) + ' is not charged until they agree again.')); }
    if (mine.kind === 'date') return post(ctx, at + '/payers/' + mine.slot + '/date-told', { firstChargeOn: payer.nextOn }, done('Saved. The first charge is on ' + day(payer.nextOn) + '.'));
    if (mine.kind === 'address') { mine.email = typed('sp-email', '').trim(); if (!mine.email) return say('Type the email.'); return post(ctx, at + '/payers/' + mine.slot + '/address', { email: mine.email }, done('The email is saved. Nothing was sent.')); }
    if (mine.kind === 'end') return post(ctx, at + '/end', {}, done('The split ends with the next bill. Choose who pays now.'));
    if (mine.unknown) {
      var rows = mine.unknown.map(function (method) { return { id: method.id, person: typed('sp-own-' + method.id, '') }; });
      if (rows.some(function (row) { return !row.person; })) return say('Say whose each one is.');
      var next = function () {
        var row = rows.shift();
        if (row) return post(ctx, '/methods/' + encodeURIComponent(row.id) + '/owner', { memberId: id, guardianId: row.person }, next);
        mine.unknown = null;
        look(ctx, mine);
      };
      return next();
    }
    if (mine.choice) return choose(ctx, mine, done);
    if (!mine.person) return say('Choose who pays.');
    if (mine.person !== 'hand') {
      mine.card = typed('sp-card', '');
      if (!mine.card) return say('Choose a card or bank account.');
      if (!mine.tick) return say('Tick the box once they agreed to the whole price.');
    }
    return look(ctx, mine);
  }

  /** What the next bills would do with this choice. Nothing is saved yet. */
  function look(ctx, mine, note) {
    var ask = mine.person === 'hand' ? { byHand: true } : { guardianId: mine.person, profileId: mine.card, agreed: true, agreedOn: mine.day };
    if (choiceNow(bodyOf(mine.memberId))) ask.change = true;
    return post(ctx, '/' + encodeURIComponent(mine.splitId) + '/choose-preview', ask, function (body) {
      mine.choice = { ask: Object.assign({}, ask, { previewKey: body.previewKey }), bills: body.otherBills };
      mine.message = note || '';
    }, function (res) {
      if (codeOf(res) !== 'whose_card') return false;
      mine.unknown = detailsOf(res).methods || [];
      return true;
    });
  }

  function choose(ctx, mine, done) {
    return post(ctx, '/' + encodeURIComponent(mine.splitId) + '/choose', mine.choice.ask, done(mine.person === 'hand' ? 'Saved. This tuition is paid by hand.' : 'Saved. One person pays the whole bill from the next one on.'), function (res) {
      if (codeOf(res) !== 'preview_changed') return false;
      look(ctx, mine, 'Something changed since you looked. This is what happens now. Nothing was saved yet.');
      return true;
    });
  }

  function handle(act, el, ctx) {
    if (act.slice(0, 3) !== 'sp-') return false;
    if (busy) return true;
    var member = el.getAttribute('data-member');
    if (act === 'sp-reload') { load(ctx, member); ctx.render(); return true; }
    if (act === 'sp-close') { sheet = null; ctx.render(); return true; }
    keep();
    if (sheet && act !== 'sp-move') sheet.move = null;
    if (sheet && sheet.pick) sheet.pick = '';
    var body = bodyOf(member || (sheet && sheet.memberId));
    if (!body) return true;
    var split = body.splits.filter(function (row) { return row.id === el.getAttribute('data-id'); })[0];
    var value = el.getAttribute('data-value');
    if (act === 'sp-setup') open('setup', el, { draft: draftFrom(body, null) });
    else if (act === 'sp-change' && split) { open('setup', el, { draft: draftFrom(body, split) }); sheet.draft.replacesId = split.id; }
    else if (act === 'sp-again' && split) open('setup', el, { draft: draftFrom(body, split) });
    else if (act === 'sp-allpay' && split) {
      open('setup', el, { draft: draftFrom(body, split), step: 'how' });
      Object.assign(sheet.draft, { kind: 'percent', percent: sheet.slot === 1 ? '100' : '0' });
      if (!sheet.draft.payer1 || !sheet.draft.payer2) sheet.step = 'who';
    } else if (act === 'sp-emails' && split) { open('setup', el, {}); showEmails(ctx, split.id); return true; }
    else if (act === 'sp-link') { if (!sheet || sheet.kind !== 'setup') open('link', el); makeLink(ctx, el.getAttribute('data-id'), Number(el.getAttribute('data-slot'))); return true; }
    else if (act === 'sp-address' && sheet && sheet.kind === 'setup') sheet.address = { slot: Number(el.getAttribute('data-slot')), email: '', message: '' };
    else if (act === 'sp-address' && split) open('address', el);
    else if (act === 'sp-agreed' || act === 'sp-unagree' || act === 'sp-date' || act === 'sp-end' || act === 'sp-choose' || act === 'sp-yeswhole') open(act.slice(3), el);
    else if (act === 'sp-whole') {
      sheet = null;
      post(ctx, '/' + encodeURIComponent(el.getAttribute('data-id')) + '/other-bills', { guardianId: el.getAttribute('data-person') }, function () { ctx.toast('ok', 'Saved. It is charged only after they agree to all of it.'); load(ctx, member); }, function (res) {
        if (codeOf(res) !== 'nothing_to_change') return false;
        ctx.toast('bad', messageOf(res, ''));
        load(ctx, member);
        return true;
      });
      return true;
    } else if (act === 'sp-owner') {
      sheet = null;
      post(ctx, '/methods/' + encodeURIComponent(el.getAttribute('data-method')) + '/owner', { memberId: member, guardianId: el.getAttribute('data-person') }, function () { ctx.toast('ok', 'Saved.'); load(ctx, member); });
      return true;
    } else if (!sheet) return true;
    else if (act === 'sp-all') sheet.draft.all = value === '1';
    else if (act === 'sp-kind') sheet.draft.kind = value;
    else if (act === 'sp-slot') sheet.draft.slot = Number(value);
    else if (act === 'sp-when') sheet.draft.when = value;
    else if (act === 'sp-hand') { var hand = 'hand' + el.getAttribute('data-slot'); sheet.draft[hand] = !sheet.draft[hand]; }
    else if (act === 'sp-unchoose') { sheet.choice = null; sheet.message = ''; }
    else if (act === 'sp-tick') sheet.tick = !sheet.tick;
    else if (act === 'sp-one') { sheet.person = value; sheet.tick = false; sheet.message = ''; }
    else if (act === 'sp-person') { sheet.added = ''; sheet.person = { from: el.getAttribute('data-from') || '', first: '', last: '', email: '', phone: '', which: '', message: '' }; }
    else if (act === 'sp-which' && sheet.person) sheet.person.which = value;
    else if (act === 'sp-person-close') sheet.person = null;
    else if (act === 'sp-person-save') { savePerson(ctx); return true; }
    else if (act === 'sp-back') { sheet.step = el.getAttribute('data-step'); sheet.message = ''; }
    else if (act === 'sp-to-how') { sheet.message = wrong(body); if (!sheet.message) { sheet.step = 'how'; sheet.added = ''; } }
    else if (act === 'sp-to-preview') { sheet.message = wrong(body); if (!sheet.message) { preview(ctx); return true; } }
    else if (act === 'sp-move') {
      var moving = sheet;
      post(ctx, '/payer/move-email', { memberId: moving.memberId, fromGuardianId: moving.move.fromGuardianId, toGuardianId: moving.move.toGuardianId }, function () {
        moving.move = null;
        load(ctx, moving.memberId);
        preview(ctx);
      });
      return true;
    }
    else if (act === 'sp-save') { save(ctx); return true; }
    else if (act === 'sp-send') { send(ctx, el.getAttribute('data-slot')); return true; }
    else if (act === 'sp-address-close') sheet.address = null;
    else if (act === 'sp-address-save') {
      var mine = sheet;
      var email = typed('sp-email', '').trim();
      mine.address.email = email;
      if (!email) mine.address.message = 'Type the email.';
      else {
        post(ctx, '/' + encodeURIComponent(mine.splitId) + '/payers/' + mine.address.slot + '/address', { email: email }, function (res) {
          put(mine.memberId, res.split);
          delete mine.results[mine.address.slot];
          delete mine.links[mine.address.slot];
          mine.address = null;
          showEmails(ctx, mine.splitId);
        }, function (res) { mine.address.message = messageOf(res, 'No answer came back. Try again.'); return true; });
        return true;
      }
    } else if (act === 'sp-yes') { answer(ctx); return true; }
    ctx.render();
    return true;
  }

  /** The two payers of this student's tuition, for "Who paid?" and "Whose is it?" on other cards. */
  function payersOf(memberId) {
    var body = bodyOf(memberId);
    if (!body || !body.twoPayers) return [];
    var out = [];
    body.splits.forEach(function (split) {
      split.payers.forEach(function (payer) { if (payer.inFamily && !out.some(function (row) { return row.id === payer.guardianId; })) out.push({ id: payer.guardianId, name: payer.name }); });
    });
    return out;
  }

  // ---- Keyboard -----------------------------------------------------------------------
  // The page is drawn again after every press, so the sheet has to put the focus back itself.

  var seat = null; // while a sheet is open: { opener, title, key }

  function panelNow() { return document.querySelector('.sp-sheet .panel'); }
  /** The same control after the page was drawn again. */
  function keyOf(el) {
    if (!el || !el.getAttribute || el === document.body) return '';
    if (el.id) return '#' + el.id;
    if (!el.getAttribute('data-act')) return '';
    return ['data-act', 'data-id', 'data-member', 'data-slot', 'data-value', 'data-person', 'data-method', 'data-from', 'data-step'].map(function (name) {
      var value = el.getAttribute(name);
      return value == null ? '' : '[' + name + '="' + String(value).replace(/["\\]/g, '\\$&') + '"]';
    }).join('');
  }
  function sitOn(el) { if (el && el.focus) { if (el.tagName === 'H2') el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); } }

  /** Just before the page is drawn. */
  function beforeDraw() {
    var active = document.activeElement;
    var panel = panelNow();
    if (!panel) return { key: keyOf(active) };
    if (seat && active && panel.contains(active) && keyOf(active)) {
      seat.key = keyOf(active);
      try { seat.caret = active.selectionStart; } catch (err) { seat.caret = null; }
    }
    return { key: '' };
  }

  /** Just after. */
  function afterDraw(was) {
    var panel = panelNow();
    if (!panel) {
      // Saving can take away the button that opened it. Then the section it was in.
      if (seat) sitOn((seat.opener && document.querySelector(seat.opener)) || document.querySelector('.sp-section h2'));
      seat = null;
      return;
    }
    var head = panel.querySelector('h2');
    var title = head ? head.textContent : '';
    if (!seat || seat.title !== title) {
      seat = { opener: seat ? seat.opener : was && was.key, title: title, key: '', caret: null };
      sitOn(head);
      return;
    }
    var again = seat.key && panel.querySelector(seat.key);
    // A button that is saving cannot hold the focus. It gets it back when it is done.
    if (!again || again.disabled) { sitOn(head); return; }
    sitOn(again);
    if (seat.caret != null) { try { again.setSelectionRange(seat.caret, seat.caret); } catch (err) { /* not a text box */ } }
  }

  function onKey(event) {
    if (event.key !== 'Escape' && event.key !== 'Tab') return;
    var panel = panelNow();
    if (!panel) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      var back = document.querySelector('.sp-sheet .sheet-back');
      if (back && !back.disabled) back.click();
      return;
    }
    var stops = Array.prototype.filter.call(panel.querySelectorAll('button, input, select, textarea, summary, a[href]'), function (el) { return !el.disabled && el.getClientRects().length; });
    var at = stops.indexOf(document.activeElement);
    var leaving = !stops.length || (event.shiftKey ? at <= 0 : at === stops.length - 1 || !panel.contains(document.activeElement));
    if (!leaving) return;
    event.preventDefault();
    if (stops.length) stops[event.shiftKey ? stops.length - 1 : 0].focus();
  }
  if (root.document) root.document.addEventListener('keydown', onKey, true);

  /** Who the bill of this day goes to: { names } while it is split, { waiting: true } when nobody has been chosen, or null. */
  function onBill(memberId, dueOn) {
    var body = bodyOf(memberId);
    var covers = !body || !dueOn ? [] : body.splits.filter(function (row) { return (row.allStudents || row.memberId === body.student.id) && row.startOn <= dueOn; });
    var live = covers.filter(function (row) { return !row.endsOn || row.endsOn > dueOn; })[0];
    if (live) return { names: live.payers.map(function (payer) { return first(payer.name); }) };
    return covers.some(function (row) { return row.needsChoice; }) ? { waiting: true } : null;
  }

  root.CrmSplitPay = { onBill: onBill, beforeDraw: beforeDraw, afterDraw: afterDraw, html: html, dialog: dialog, load: load, handle: handle, payersOf: payersOf };
})(typeof globalThis !== 'undefined' ? globalThis : window);
