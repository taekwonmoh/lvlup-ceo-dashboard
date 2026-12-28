/** Which emails take somebody off newsletters. The whole message has to ask for it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksToStop } from '../src/newsletter-optouts.ts';

test('a message that only asks to stop', () => {
  for (const text of [
    'STOP', 'Stop.', 'stop please', 'Please stop', 'Unsubscribe', 'unsubscribe me', 'Please unsubscribe me from this list. Thank you!', 'Unsubscribe from newsletters',
    'Please remove me from your mailing list', 'take me off this list', 'Take us off the email list please', 'Stop emailing me', 'Stop sending me emails', 'please stop sending these emails',
    'stop the newsletters', 'No more emails', 'no more newsletters please', 'I want to unsubscribe', "I'd like to unsubscribe from these emails", 'I would like to opt out', 'Opt out',
    'Hi,\n\nPlease unsubscribe me.\n\nThank you,\nJane Sample', 'Unsubscribe\n\nJane Sample\n608-555-0100', 'Good morning, please unsubscribe me', 'STOP\n\nJane Sample\n(608) 555-0100',
    'Unsubscribe\njane.sample@example.test', 'Unsubscribe jane.sample@example.test', 'Please stop emailing me. I am no longer a member.', 'Unsubscribe. We moved away.', 'Please unsubscribe me from this',
    'I no longer want to receive these emails', 'Do not email me', 'Don’t send me any more emails', 'We do not want these emails anymore', 'Dear LVLUP team,\n\nPlease take me off your mailing list.\n\nJane Sample\n1 Sample St\nWaunakee, WI 53597\nwww.example.test',
    'Please unsubscribe me from\nthis list.\nJane', 'Please unsubscribe me, we moved to Texas', 'Can you please unsubscribe me?', 'Unsubscribe me please. When is the next testing?', 'Hello\n\nplease stop emailing us', 'Take us off your list', 'No more updates please', 'STOP\n\nThank you!\nJane Sample-Example\nCell: 608.555.0100',
    'I would like to be removed from your email list', 'Stop all',
    'Hi, please unsubscribe me', 'STOP\n\nThanks,\nPat Example', 'Unsubscribe\nSent from my iPhone', 'stop\n________________________________\nFrom LVLUP', 'Stop\n--\nPat Example\n555 0101',
  ]) assert.equal(asksToStop('Re: This week at LVLUP', text), true, text);
  assert.equal(asksToStop('unsubscribe', ''), true);
  assert.equal(asksToStop('Unsubscribe', 'This message was made by the mail app'), true);
  assert.equal(asksToStop('STOP', ''), true);
});

test('an ordinary message with the word in it', () => {
  for (const text of [
    'Can you stop by the front desk at 5?', 'Stop by any time', 'We will stop training in June', 'Please stop my membership', 'I want to stop classes', 'Stop\nby the desk at 5 with the belt?',
    'Do not stop!', 'How do I unsubscribe my son from the camp?', 'Bus stop', 'Please cancel', 'cancel', 'Stop charging my card', 'Stop sending Ana home without her jacket',
    'Stop\nTomorrow', 'Stop\nMonday', 'Stop?', 'Hi', 'Hi,\n\nWhen is class?\nJane', 'Stop. I will pay on Friday.', 'Take us off the list', 'Do not email me the form, I will pick it up', 'I no longer want to do sparring', 'Can you stop by?', 'Unsubscribe Ana from the Tuesday class',
    'Remove Ana from the class list', 'Please remove me from the roster', 'stop messages about the camp, but keep the class ones', 'Is there a way to stop emails about camp?', 'I like to stop', '',
  ]) assert.equal(asksToStop('Re: This week at LVLUP', text), false, text);
  assert.equal(asksToStop('Stop', 'Where is the bus stop for the camp?'), false);
  assert.equal(asksToStop('How to unsubscribe', 'Hi'), false);
});

test('under an email about a waitlist, a class, or an event, "take us off the list" is about that', () => {
  for (const subject of ['Re: You are on the waitlist for Kids Class', 'Re: Summer camp', 'Re: Class change on Tuesday', 'Re: Your spot in the tournament']) {
    for (const text of ['Take us off the list', 'Take us off this list', 'Please remove me', 'No more updates', 'No more updates please\nPat']) assert.equal(asksToStop(subject, text), false, subject + ' / ' + text);
    for (const text of ['STOP', 'Unsubscribe', 'Take us off your mailing list', 'No more emails please']) assert.equal(asksToStop(subject, text), true, subject + ' / ' + text);
  }
});

test('the subject "Unsubscribe" does not turn a question about something else into a stop', () => {
  for (const text of ['Is there sparring on Tuesday?', 'Hi,\n\nWhen is sparring on Tuesday\n\nThanks,\nPat']) assert.equal(asksToStop('Unsubscribe', text), false, text);
  for (const text of ['Can you take me off?', 'Thanks,\nPat', 'We moved away.', 'Pat Example']) assert.equal(asksToStop('Unsubscribe', text), true, text);
  assert.equal(asksToStop('STOP', 'Pat Example'), true);
});

test('a very long line is read at once', () => {
  for (const text of ['A'.repeat(200000) + '!', 'Stop\n' + 'A'.repeat(2500) + '!', 'Stop\n' + 'Ab '.repeat(3000) + '!', 'please '.repeat(30000), 'stop ' + 'the '.repeat(30000), 'Stop\n' + '1'.repeat(60000) + 'x', ('unsubscribe from ' + 'any more '.repeat(17)).slice(0, 159) + '!', 'Hi' + ' '.repeat(100000) + 'x']) {
    const at = performance.now();
    assert.equal(asksToStop('Re: '.repeat(20000) + 'x', text), false);
    assert.ok(performance.now() - at < 200, text.slice(0, 20) + ' took ' + Math.round(performance.now() - at) + ' ms');
  }
});
