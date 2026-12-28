/** Which emails take somebody off newsletters. The whole message has to ask for it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksToStop } from '../src/newsletter-optouts.ts';

test('a message that only asks to stop', () => {
  for (const text of [
    'STOP', 'Stop.', 'stop please', 'Please stop', 'Unsubscribe', 'unsubscribe me', 'Please unsubscribe me from this list. Thank you!', 'Unsubscribe from newsletters',
    'Please remove me from your mailing list', 'take me off this list', 'Take us off the email list please', 'Stop emailing me', 'Stop sending me emails', 'please stop sending these emails',
    'stop the newsletters', 'No more emails', 'no more newsletters please', 'I want to unsubscribe', "I'd like to unsubscribe from these emails", 'I would like to opt out', 'Opt out',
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
    'Remove Ana from the class list', 'Please remove me from the roster', 'stop messages about the camp, but keep the class ones', 'Is there a way to stop emails about camp?', 'I like to stop', '',
  ]) assert.equal(asksToStop('Re: This week at LVLUP', text), false, text);
  assert.equal(asksToStop('Stop', 'Where is the bus stop for the camp?'), false);
  assert.equal(asksToStop('How to unsubscribe', 'Hi'), false);
});
