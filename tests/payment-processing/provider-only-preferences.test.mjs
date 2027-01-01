import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadIsolatedClosed } from './helpers-inbound.mjs';
import { publicPaymentPreferences, hasBankCredentials } from '../../server/lib/paymentPreferencePrivacy.ts';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { responseHarness } from './helpers-inbound.mjs';
import { isAdminOnlyMode } from '../../shared/adminAccessPolicy.mjs';

// Execute the exact registered handler, without booting workers or providers.
function preferenceHandler(method, url, dependencies, file = 'server/routes.ts', receiver = 'app') {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let handler;
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(source) === receiver && node.expression.name.text === method &&
      node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === url) {
      handler = node.arguments.at(-1).getText(source);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(handler, `${method} ${url} is registered`);
  // These handlers close over the module's actual immutable alert defaults
  // and field allowlist. Preserve that lexical boundary in the VM fixture.
  const declarations = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(declaration => ['securityAlertDefaults', 'securityAlertBooleanFields'].includes(declaration.name.getText(source)))
    .map(declaration => `const ${declaration.getText(source)};`).join('\n');
  return vm.runInNewContext(ts.transpile(`${declarations}\nconst handler = ${handler}; handler;`, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
  }), { publicPaymentPreferences, hasBankCredentials, isAdminOnlyMode, ...dependencies });
}

test('registered generic preference routes reject bank writes and redact historical credentials', async () => {
  const writes = [];
  const dependencies = { db: { update: () => ({ set: value => ({ where: async () => writes.push(value) }) }) },
    users: { id: 'user-id' }, eq: () => true, logger: { warn() {} } };
  const post = preferenceHandler('post', '/api/user/preferences', dependencies);
  const historical = { theme: 'dark', payout: { bankDetails: { accountNumberFull: 'synthetic' }, paypalEmail: 'owner@example.invalid' } };
  const user = { id: 'owner', preferences: historical };
  const denied = responseHarness();
  await post({ user, body: { payoutSettings: { bankDetails: {} } } }, denied);
  assert.equal(denied.statusCode, 400);
  assert.equal(writes.length, 0);
  const put = preferenceHandler('put', '/api/auth/preferences', dependencies);
  const nested = responseHarness();
  await put({ user, body: { language: { bankDetails: { accountNumber: 'synthetic' } } } }, nested);
  assert.equal(nested.statusCode, 400);
  assert.equal(writes.length, 0);
  const saved = responseHarness();
  await post({ user, body: { theme: 'light' } }, saved);
  assert.equal(writes.length, 1);
  assert.equal(saved.body.preferences.theme, 'light');
  assert.equal(hasBankCredentials(saved.body), false);
  for (const url of ['/api/auth/preferences', '/api/user/preferences']) {
    const get = preferenceHandler('get', url, dependencies);
    const response = responseHarness();
    await get({ user }, response);
    assert.equal(hasBankCredentials(response.body), false);
    assert.equal(response.body.payout.paypalEmail, 'owner@example.invalid');
    const unauthorized = responseHarness();
    await get({}, unauthorized);
    assert.equal(unauthorized.statusCode, 401);
  }
  assert.equal(historical.payout.bankDetails.accountNumberFull, 'synthetic');
  // The account answer also says whether payment is waived for it (an administrator's
  // payment pause, or an account made during one). The handler asks the pause service.
  const asked = [];
  const waiver = { value: null };
  const guest = { value: false };
  const me = preferenceHandler('get', '/api/auth/me', { ...dependencies, isProductionEnv: () => false,
    paymentWaiverFor: async account => { asked.push(account.id); return waiver.value; },
    // and whether the account is on the owner's private access list
    privateGuestAccess: { admits: async () => guest.value } });
  const account = responseHarness();
  await me({ user: { ...user, password: 'synthetic-hash', twoFactorSecret: 'synthetic-factor' } }, account);
  assert.equal(hasBankCredentials(account.body), false);
  assert.equal(Object.hasOwn(account.body, 'password'), false);
  assert.equal(Object.hasOwn(account.body, 'twoFactorSecret'), false);
  assert.equal(account.body.paymentWaived, null);
  // Administrator-only mode is told to an ordinary account, and not to one the owner let in.
  assert.equal(account.body.adminOnlyMode, isAdminOnlyMode());
  waiver.value = 'pause_account';
  const kept = responseHarness();
  await me({ user: { ...user, password: 'synthetic-hash', twoFactorSecret: 'synthetic-factor' } }, kept);
  assert.equal(kept.body.paymentWaived, 'pause_account');
  guest.value = true;
  const admitted = responseHarness();
  await me({ user: { ...user, password: 'synthetic-hash' } }, admitted);
  assert.equal(admitted.body.adminOnlyMode, false);
  assert.equal(Object.hasOwn(admitted.body, 'password'), false);
  guest.value = false;
  assert.equal(hasBankCredentials(kept.body), false);
  assert.equal(Object.hasOwn(kept.body, 'password'), false);
  assert.deepEqual(asked, ['owner', 'owner', 'owner']);
  // nobody signed in: nothing to ask
  const anonymous = responseHarness();
  await me({}, anonymous);
  assert.equal(anonymous.body, null);
  assert.equal(asked.length, 3);
});

test('legacy payout routes fail closed and historical bank records are never treated as verified', async () => {
  const dependencies = { logger: { warn() {} }, instantPayoutService: {
    verifyStripeAccount: async () => ({ verified: false, requiresOnboarding: true }),
  } };
  const file = 'server/routes/payouts.ts';
  const bank = preferenceHandler('post', '/preferences/bank', dependencies, file, 'router');
  const response = responseHarness();
  await bank({ user: { id: 'owner' }, body: { accountNumber: 'synthetic' } }, response);
  assert.equal(response.statusCode, 410);
  const user = { id: 'owner', preferences: { payout: { bankDetails: { verified: true, accountNumberFull: 'synthetic' } } } };
  const read = preferenceHandler('get', '/preferences', dependencies, file, 'router');
  const visible = responseHarness();
  await read({ user }, visible);
  assert.equal(visible.body.bankDetails, null);
  assert.equal(visible.body.preferredMethod, 'stripe');
  const verify = preferenceHandler('get', '/verify', dependencies, file, 'router');
  const verification = responseHarness();
  await verify({ user }, verification);
  assert.equal(verification.body.verified, false);
  const royalty = preferenceHandler('post', '/api/royalties/payment-methods', dependencies);
  const rejected = responseHarness();
  await royalty({ user, body: { type: 'bank_transfer', bankDetails: {} } }, rejected);
  assert.equal(rejected.statusCode, 410);
});

test('paid and administrator dashboard account responses redact banking and verification secrets', async () => {
  for (const [file, receiver] of [['server/routes/paid.ts', 'paidRouter'], ['server/routes/admin.ts', 'adminRouter']]) {
    const dashboard = preferenceHandler('get', '/dashboard', {}, file, receiver);
    const response = responseHarness();
    await dashboard({ user: { id: 'owner', password: 'synthetic', emailVerificationToken: 'synthetic',
      preferences: { payout: { bankDetails: { accountNumberFull: 'synthetic' }, paypalEmail: 'owner@example.invalid' } } } }, response);
    assert.equal(Object.hasOwn(response.body.user, 'password'), false);
    assert.equal(Object.hasOwn(response.body.user, 'emailVerificationToken'), false);
    assert.equal(hasBankCredentials(response.body.user), false);
    assert.equal(response.body.user.preferences.payout.paypalEmail, 'owner@example.invalid');
  }
});

test('generic preference privacy preserves settings without exposing historical banking fields', () => {
  const stored = { theme: 'dark', payout: { bankDetails: { accountNumberFull: 'synthetic' },
    paypalEmail: 'owner@example.invalid' }, payoutSettings: { routingNumber: 'synthetic',
    stripeAccountId: 'acct_fixture' }, nested: [{ IBAN: 'synthetic', label: 'saved' }] };
  assert.equal(hasBankCredentials(stored), true);
  const visible = publicPaymentPreferences(stored);
  assert.deepEqual(visible, { theme: 'dark', payout: { paypalEmail: 'owner@example.invalid' },
    payoutSettings: { stripeAccountId: 'acct_fixture' }, nested: [{ label: 'saved' }] });
  assert.equal(hasBankCredentials(visible), false);
  assert.equal(stored.payout.bankDetails.accountNumberFull, 'synthetic');
  assert.equal(hasBankCredentials({ payout: { bankDetails: {} } }), true);
  assert.equal(hasBankCredentials({ theme: 'light', defaultBPM: 120 }), false);
});

test('payment preferences reject bank credentials before persistence and preserve provider settings', async () => {
  const writes = [];
  globalThis.__providerOnlyPrefs = {
    insert: () => ({ values: value => ({ onConflictDoUpdate: async () => writes.push(value) }) }),
  };
  try {
    const { PayoutService } = await loadIsolatedClosed('server/services/payoutService.ts', {
      '../db.js': 'export const db = globalThis.__providerOnlyPrefs;',
    });
    const service = new PayoutService();
    const base = { userId: 'fixture-owner', minimumThreshold: 100, currency: 'USD',
      frequency: 'monthly', preferredMethod: 'paypal', paypalEmail: 'owner@example.invalid', autoPayoutEnabled: false };
    for (const bankDetails of [{ accountNumber: 'synthetic-account', routingNumber: 'synthetic-routing' }, {}, 'unexpected']) {
      await assert.rejects(service.setPaymentPreferences({ ...base, bankDetails }), /bank account details/);
    }
    assert.equal(writes.length, 0);
    assert.equal(await service.getPaymentPreferences(base.userId), null);
    await service.setPaymentPreferences(base);
    assert.deepEqual(writes, [{ key: 'payment_prefs:fixture-owner', value: base }]);
    assert.deepEqual(await service.getPaymentPreferences(base.userId), base);
  } finally { delete globalThis.__providerOnlyPrefs; }
});

test('royalty split acceptance rejects bank credentials without storage writes and preserves provider identity', async () => {
  const writes = [];
  globalThis.__providerOnlySplits = { updateRoyaltySplit: async (id, value) => {
    writes.push({ id, value }); return { id, ...value };
  } };
  try {
    const { DistributionService } = await loadIsolatedClosed('server/services/distributionService.ts', {
      '../storage': 'export const storage = globalThis.__providerOnlySplits;',
    });
    const service = new DistributionService();
    for (const details of [{ payoutMethod: 'bank' }, { payoutMethod: 'stripe', bankDetails: {} },
      { payoutMethod: 'paypal', bankDetails: { accountNumber: 'synthetic-account' } }]) {
      await assert.rejects(service.acceptRoyaltySplit('split', 'owner', details), /Direct bank details/);
    }
    assert.equal(writes.length, 0);
    for (const details of [{ payoutMethod: 'stripe', stripeAccountId: 'acct_fixture' },
      { payoutMethod: 'paypal', paypalEmail: 'owner@example.invalid' }]) {
      const result = await service.acceptRoyaltySplit('split', 'owner', details);
      assert.equal(result.userId, 'owner');
      assert.equal(result.status, 'accepted');
      assert.equal(result.payoutMethod, details.payoutMethod);
      assert.equal(result.stripeAccountId, details.stripeAccountId);
      assert.equal(result.paypalEmail, details.paypalEmail);
      assert.equal(Object.hasOwn(result, 'bankDetails'), false);
    }
    assert.equal(writes.length, 2);
  } finally { delete globalThis.__providerOnlySplits; }
});

test('generic preference guard rejects common bank credential key spellings', () => {
  for (const key of [
    'bank_details', 'bank-account', 'bankAccountNumber', 'bank_routing_number',
    'account_number', 'routing-number', 'Bank Account Number', 'SWIFT_CODE',
    'sort_code', 'BIC',
  ]) {
    assert.equal(hasBankCredentials({ profile: [{ [key]: 'fixture-only' }] }), true, key);
  }
  assert.equal(hasBankCredentials({ payout: { stripeAccountId: 'acct_fixture', paypalEmail: 'test@example.invalid', bankTransferEnabled: true } }), false);
});

test('routine preference responses redact key variants without mutating stored JSON', () => {
  const stored = {
    theme: 'dark',
    payout: { bank_details: { account_number: 'fixture-only' }, paypalEmail: 'test@example.invalid' },
    alternate: [{ bankAccountNumber: 'fixture-only', label: 'retained' }, { 'routing-number': 'fixture-only', safe: true }],
  };
  const original = structuredClone(stored);
  assert.deepEqual(publicPaymentPreferences(stored), {
    theme: 'dark',
    payout: { paypalEmail: 'test@example.invalid' },
    alternate: [{ label: 'retained' }, { safe: true }],
  });
  assert.deepEqual(stored, original);
});

test('authenticated user preference routes reject nested banking fields and redact historical values', async () => {
  const historical = {
    artistType: 'solo',
    theme: 'dark',
    payout: { bank_details: { account_number: 'fixture-only' }, paypalEmail: 'owner@example.invalid' },
    custom: [{ bankAccountNumber: 'fixture-only', label: 'retained' }],
  };
  let writes = 0;
  const dependencies = {
    userPreferencesService: {
      getUserPreferences: async () => historical,
      getDefaultPreferences: () => ({ artistType: 'solo' }),
      updateUserPreferences: async (_userId, updates) => {
        writes++;
        return { ...historical, ...updates };
      },
    },
    logger: { warn() {} },
  };
  const file = 'server/routes/preferences.ts';
  const get = preferenceHandler('get', '/user', dependencies, file, 'router');
  const put = preferenceHandler('put', '/user', dependencies, file, 'router');

  const read = responseHarness();
  await get({ user: { id: 'owner' } }, read);
  assert.equal(read.statusCode, 200);
  assert.equal(hasBankCredentials(read.body), false);
  assert.equal(read.body.payout.paypalEmail, 'owner@example.invalid');
  assert.equal(read.body.custom[0].label, 'retained');

  const rejected = responseHarness();
  await put({ user: { id: 'owner' }, body: { custom: [{ 'routing-number': 'fixture-only' }] } }, rejected);
  assert.equal(rejected.statusCode, 400);
  assert.equal(writes, 0);

  const allowed = responseHarness();
  await put({ user: { id: 'owner' }, body: { studioPreferences: { defaultBPM: 128 } } }, allowed);
  assert.equal(writes, 1);
  assert.equal(allowed.body.studioPreferences.defaultBPM, 128);
  assert.equal(hasBankCredentials(allowed.body), false);
  assert.equal(hasBankCredentials(historical), true);
});


test('security alert preference responses redact legacy banking fields on reads and updates', async () => {
  const historical = {
    securityAlerts: {
      emailOnNewLogin: false,
      bank_details: { account_number: 'fixture-only' },
      alternate: [{ bankAccountNumber: 'fixture-only', label: 'retained' }],
    },
  };
  let writes = 0;
  const dependencies = {
    users: { id: 'user-id', preferences: 'preferences-column' },
    eq: () => true,
    sql: () => 'mocked-sql',
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ preferences: historical }] }) }) }),
      update: () => ({ set: () => ({ where: () => ({
        returning: async () => {
          writes++;
          return [{ preferences: historical }];
        },
      }) }) }),
    },
    logger: { warn() {} },
  };
  const file = 'server/routes/preferences.ts';
  const get = preferenceHandler('get', '/security-alerts', dependencies, file, 'router');
  const put = preferenceHandler('put', '/security-alerts', dependencies, file, 'router');

  const read = responseHarness();
  await get({ user: { id: 'owner' } }, read);
  assert.equal(read.body.emailOnNewLogin, false);
  assert.equal(read.body.alternate[0].label, 'retained');
  assert.equal(hasBankCredentials(read.body), false);

  const updated = responseHarness();
  await put({ user: { id: 'owner' }, body: { pushOnLogin: true } }, updated);
  assert.equal(writes, 1);
  assert.equal(updated.body.emailOnNewLogin, false);
  assert.equal(updated.body.alternate[0].label, 'retained');
  assert.equal(hasBankCredentials(updated.body), false);
  assert.equal(hasBankCredentials(historical), true);
});
