import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('../ui/floor-desk.js');
await import('../ui/portal.js');

const desk = (globalThis as typeof globalThis & {
  CrmFloorDesk: {
    buildRefundRequest: (payment: {
      id: string;
      personId: string;
      school: string;
      label: string;
      originalCents: number;
      transId: string;
      invoice: string;
      refundedCents: number;
    }, amount: string, reason: string) => {
      ok: boolean;
      partial?: boolean;
      message?: string;
      body?: { kind: string; amountCents: number; gateway: boolean; originalAmountCents: number; originalTransId: string };
    };
    dollarsToCents: (text: string) => number | null;
    ownsHash: (hash: string) => boolean;
  };
  CrmUi: {
    chooseBearer: (firebaseToken: string, sessionToken: string) => string;
    isFirebaseIdToken: (value: string) => boolean;
  };
}).CrmFloorDesk;

const ui = (globalThis as typeof globalThis & {
  CrmUi: {
    chooseBearer: (firebaseToken: string, sessionToken: string) => string;
    isFirebaseIdToken: (value: string) => boolean;
  };
}).CrmUi;

const payment = {
  id: 'pay-riley',
  personId: 'riley',
  school: 'waunakee',
  label: 'Core tuition',
  originalCents: 20900,
  transId: '9001001',
  invoice: 'SAMPLE-INV-1',
  refundedCents: 0,
};

test('a smaller amount is a partial refund and does not ask the gateway', () => {
  const built = desk.buildRefundRequest(payment, '50.00', 'Sample partial refund');
  assert.equal(built.ok, true);
  assert.equal(built.partial, true);
  assert.equal(built.body?.kind, 'refund');
  assert.equal(built.body?.amountCents, 5000);
  assert.equal(built.body?.gateway, false);
  assert.ok((built.body?.amountCents || 0) < (built.body?.originalAmountCents || 0));
});

test('the full sample amount is still a refund request', () => {
  const built = desk.buildRefundRequest(payment, '209.00', 'Sample full refund');
  assert.equal(built.ok, true);
  assert.equal(built.partial, false);
  assert.equal(built.body?.amountCents, 20900);
});

test('a refund over the sample payment is refused', () => {
  const built = desk.buildRefundRequest(payment, '300.00', 'Too much');
  assert.equal(built.ok, false);
  assert.equal(built.body, undefined);
});

test('floor hashes stay on the sample desk', () => {
  assert.equal(desk.ownsHash('#checkin'), true);
  assert.equal(desk.ownsHash('#cutover'), true);
  assert.equal(desk.ownsHash('#today'), false);
  assert.equal(desk.dollarsToCents('50.00'), 5000);
});

test('live calls send a Firebase ID token ahead of a demo session token', () => {
  assert.equal(ui.chooseBearer('aaa.bbb.ccc', 'session.sig'), 'aaa.bbb.ccc');
  assert.equal(ui.chooseBearer('', 'session.sig'), 'session.sig');
  assert.equal(ui.chooseBearer('  ', ''), '');
  assert.equal(ui.isFirebaseIdToken('aaa.bbb.ccc'), true);
  assert.equal(ui.isFirebaseIdToken('session.sig'), false);
});
