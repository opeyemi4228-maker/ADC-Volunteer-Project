import { test, before } from 'node:test';
import assert from 'node:assert/strict';

let sms, config;
before(async () => {
  sms = await import('../lib/sms.js');
  config = await import('../lib/production-config.js');
});

/** A fake fetch that answers each call in turn and records what was sent. */
function fake(replies, seen = []) {
  return async (url, init) => {
    seen.push({ url, headers: init.headers, body: init.body });
    const [status, data] = replies.shift();
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
}
const form = (body) => Object.fromEntries(new URLSearchParams(body));
const twilioEnv = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_VERIFY_SERVICE_SID: 'VA1' };

test('console is the default and keeps codes on screen', () => {
  assert.deepEqual(sms.smsProviders({}), ['console']);
  assert.equal(sms.otpProvider({}), 'sms');
  assert.equal(sms.isConsoleOnly({}), true);
  assert.equal(sms.isConsoleOnly({ OTP_PROVIDER: 'twilio_verify' }), false);
  assert.equal(sms.isConsoleOnly({ SMS_PROVIDER: 'africastalking' }), false);
});

test('Twilio Verify start sends E.164 number, sms channel and basic auth', async () => {
  const seen = [];
  const sid = await sms.twilioVerifyStart('+2348031234567', 'yo', { env: twilioEnv, fetchImpl: fake([[201, { sid: 'VE123', status: 'pending' }]], seen) });
  assert.equal(sid, 'VE123');
  assert.equal(seen[0].url, 'https://verify.twilio.com/v2/Services/VA1/Verifications');
  assert.deepEqual(form(seen[0].body), { To: '+2348031234567', Channel: 'sms', Locale: 'en' });
  assert.equal(seen[0].headers.Authorization, `Basic ${Buffer.from('AC1:tok').toString('base64')}`);
});

test('Twilio Verify start throws on refusal so the caller can fall back', async () => {
  await assert.rejects(sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, fetchImpl: fake([[429, { message: 'Max send attempts reached' }]]) }), /Max send attempts/);
});

test('Twilio Verify check: approved, wrong, gone, and unreachable', async () => {
  const seen = [];
  const f = fake([[200, { status: 'approved' }], [200, { status: 'pending' }], [404, { message: 'not found' }], [500, {}]], seen);
  assert.equal(await sms.twilioVerifyCheck('VE1', '123456', { env: twilioEnv, fetchImpl: f }), 'approved');
  assert.deepEqual(form(seen[0].body), { VerificationSid: 'VE1', Code: '123456' });
  assert.equal(await sms.twilioVerifyCheck('VE1', '000000', { env: twilioEnv, fetchImpl: f }), 'wrong');
  assert.equal(await sms.twilioVerifyCheck('VE1', '000000', { env: twilioEnv, fetchImpl: f }), 'gone');
  await assert.rejects(sms.twilioVerifyCheck('VE1', '000000', { env: twilioEnv, fetchImpl: f }));
});

test("Africa's Talking sends with apiKey header and sender ID", async () => {
  const seen = [];
  const env = { SMS_PROVIDER: 'africastalking', AT_USERNAME: 'adc', AT_API_KEY: 'k', AT_SENDER_ID: 'ADC' };
  const r = await sms.sendSms('+2348031234567', 'hello', { env, fetchImpl: fake([[201, { SMSMessageData: { Recipients: [{ statusCode: 101, status: 'Success', messageId: 'ATX1' }] } }]], seen) });
  assert.deepEqual(r, { provider: 'africastalking', messageId: 'ATX1' });
  assert.equal(seen[0].url, 'https://api.africastalking.com/version1/messaging');
  assert.equal(seen[0].headers.apiKey, 'k');
  assert.deepEqual(form(seen[0].body), { username: 'adc', to: '+2348031234567', message: 'hello', from: 'ADC' });
});

test('failover: a rejected gateway hands the message to the next one', async () => {
  const seen = [];
  const env = { SMS_PROVIDER: 'africastalking,termii', AT_USERNAME: 'adc', AT_API_KEY: 'k', TERMII_API_KEY: 't', TERMII_SENDER_ID: 'ADC' };
  const r = await sms.sendSms('+2348031234567', 'hi', { env, fetchImpl: fake([
    [201, { SMSMessageData: { Recipients: [{ statusCode: 406, status: 'UserInBlacklist' }] } }],
    [200, { message_id: 'T1' }],
  ], seen) });
  assert.deepEqual(r, { provider: 'termii', messageId: 'T1' });
  assert.equal(JSON.parse(seen[1].body).to, '2348031234567');
});

test('every gateway failing throws with all reasons', async () => {
  const env = { SMS_PROVIDER: 'twilio,nope', ...twilioEnv, TWILIO_FROM: 'ADC' };
  await assert.rejects(sms.sendSms('+2348031234567', 'hi', { env, fetchImpl: fake([[400, { message: 'bad To' }]]) }), /bad To.*nope/);
});

test('production config validates the OTP and SMS settings', () => {
  const base = { APP_SECRET: 'x'.repeat(48), SITE_URL: 'https://example.com', APP_DATABASE_URL: 'postgres://t', STORAGE_BACKEND: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 't', R2_SECRET_ACCESS_KEY: 't', R2_BUCKET: 'b', SMTP_URL: 'smtps://e', EMAIL_FROM: 'n@example.com', CRON_SECRET: 'x'.repeat(48), NEXT_PUBLIC_RECAPTCHA_SITE_KEY: 's', RECAPTCHA_SECRET_KEY: 's' };
  assert.deepEqual(config.productionConfig({ ...base, OTP_PROVIDER: 'twilio_verify', ...twilioEnv, SMS_PROVIDER: 'africastalking', AT_USERNAME: 'adc', AT_API_KEY: 'k', AT_SENDER_ID: 'ADC' }).errors, []);
  const bad = config.productionConfig({ ...base, OTP_PROVIDER: 'twilio_verify', SMS_PROVIDER: 'africastalking,carrierpigeon' }).errors.join('\n');
  assert.match(bad, /TWILIO_ACCOUNT_SID/);
  assert.match(bad, /TWILIO_VERIFY_SERVICE_SID/);
  assert.match(bad, /AT_USERNAME/);
  assert.match(bad, /carrierpigeon/);
});

test('a code is shown on screen only when no real sender is set up', () => {
  assert.equal(sms.consoleCodeAction({}), 'show');
  assert.equal(sms.consoleCodeAction({ SMS_PROVIDER: 'console' }), 'show');
  // Twilio Verify is on but failed and fell back to console: never show it.
  assert.equal(sms.consoleCodeAction({ OTP_PROVIDER: 'twilio_verify', SMS_PROVIDER: 'console', ...twilioEnv }), 'fail');
  assert.equal(sms.consoleCodeAction({ SMS_PROVIDER: 'termii,console' }), 'fail');
});

test('Twilio Verify: a transient failure is retried once, then succeeds', async () => {
  const seen = [];
  const sid = await sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, retryDelayMs: 0, fetchImpl: fake([[503, { code: 20503, message: 'busy' }], [201, { sid: 'VE9' }]], seen) });
  assert.equal(sid, 'VE9');
  assert.equal(seen.length, 2);
});

test('Twilio Verify: a network error is retried once, then reported as transient', async () => {
  let calls = 0;
  const down = async () => { calls += 1; throw new TypeError('fetch failed'); };
  const err = await sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, retryDelayMs: 0, fetchImpl: down }).catch((e) => e);
  assert.equal(calls, 2);
  assert.ok(err instanceof sms.TwilioError && err.transient);
  assert.equal(sms.otpRefusal(err), null, 'transient failures fall back instead of refusing');
});

test('Twilio Verify: definite refusals are not retried and get a clear message', async () => {
  const seen = [];
  const err = await sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, retryDelayMs: 0, fetchImpl: fake([[429, { code: 60203, message: 'Max send attempts reached' }]], seen) }).catch((e) => e);
  assert.equal(seen.length, 1);
  assert.equal(err.code, 60203);
  assert.deepEqual(sms.otpRefusal(err), { status: 429, error: 'Too many codes were sent to this number. Wait 10 minutes, then try again.' });
  const invalid = await sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, fetchImpl: fake([[400, { code: 60200, message: 'Invalid parameter' }]]) }).catch((e) => e);
  assert.match(sms.otpRefusal(invalid).error, /can't receive a code/);
  const unknown = await sms.twilioVerifyStart('+2348031234567', 'en', { env: twilioEnv, fetchImpl: fake([[400, { code: 99999, message: '?' }]]) }).catch((e) => e);
  assert.equal(sms.otpRefusal(unknown), null);
});

const kudiEnv = { SMS_PROVIDER: 'kudisms', KUDISMS_API_KEY: 'k', KUDISMS_SENDER_ID: 'ADC', KUDISMS_APPNAME_CODE: '11', KUDISMS_TEMPLATE_CODE: '22' };

test('KudiSMS sends codes through /otp and other texts through /corporate', async () => {
  const seen = [];
  const f = fake([[200, { status: 'success', error_code: '000', data: '2348031234567|ID1' }], [200, { status: 'success', error_code: '000', data: ['2348031234567|ID2'] }]], seen);
  assert.deepEqual(await sms.sendSms('+2348031234567', 'Your code is 482913', { env: kudiEnv, fetchImpl: f, code: '482913' }), { provider: 'kudisms', messageId: 'ID1', route: 'otp' });
  assert.equal(seen[0].url, 'https://my.kudisms.net/api/otp');
  assert.ok(seen[0].body instanceof FormData, 'KudiSMS ignores urlencoded bodies');
  assert.deepEqual(Object.fromEntries(seen[0].body), { token: 'k', senderID: 'ADC', recipients: '2348031234567', otp: '482913', appnamecode: '11', templatecode: '22' });
  assert.deepEqual(await sms.sendSms('+2348031234567', 'hello', { env: kudiEnv, fetchImpl: f }), { provider: 'kudisms', messageId: 'ID2', route: 'corporate' });
  assert.equal(seen[1].url, 'https://my.kudisms.net/api/corporate');
  assert.ok(seen[1].body instanceof FormData, 'KudiSMS ignores urlencoded bodies');
  assert.deepEqual(Object.fromEntries(seen[1].body), { token: 'k', senderID: 'ADC', recipients: '2348031234567', message: 'hello' });
});

test('KudiSMS: an error in a 200 reply is a failure, and the next gateway is tried', async () => {
  const refused = [200, { status: 'error', error_code: '188', msg: 'The sender ID is unapproved' }];
  await assert.rejects(sms.sendSms('+2348031234567', 'x', { env: kudiEnv, fetchImpl: fake([refused]) }), /188.*unapproved/);
  const env = { ...kudiEnv, SMS_PROVIDER: 'kudisms,termii', TERMII_API_KEY: 't', TERMII_SENDER_ID: 'ADC' };
  assert.equal((await sms.sendSms('+2348031234567', 'x', { env, fetchImpl: fake([refused, [200, { message_id: 'T' }]]) })).provider, 'termii');
});

test('KudiSMS: if the OTP route refuses, the code still goes by the corporate route', async () => {
  const seen = [];
  const r = await sms.sendSms('+2348031234567', 'Your ADC code is 482913', { env: kudiEnv, code: '482913', fetchImpl: fake([
    [200, { status: 'error', error_code: '300', msg: 'There are missing parameters.' }],
    [200, { status: 'success', error_code: '000', data: '2348031234567|ID3' }],
  ], seen) });
  assert.deepEqual(r, { provider: 'kudisms', messageId: 'ID3', route: 'corporate' });
  assert.equal(seen[1].url, 'https://my.kudisms.net/api/corporate');
  assert.equal(Object.fromEntries(seen[1].body).message, 'Your ADC code is 482913');
});

test('KudiSMS: without the app name or template code, codes go by the corporate route', async () => {
  const env = { ...kudiEnv, KUDISMS_TEMPLATE_CODE: '' };
  const seen = [];
  await sms.sendSms('+2348031234567', 'Your ADC code is 1', { env, code: '1', fetchImpl: fake([[200, { error_code: '000', data: 'x|ID4' }]], seen) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://my.kudisms.net/api/corporate');
  assert.match(config.productionConfig(env).warnings.join(' '), /KUDISMS_TEMPLATE_CODE/);
});

test('KudiSMS: a resend can ask for the corporate route first, and falls back to /otp', async () => {
  const seen = [];
  const r = await sms.sendSms('+2348031234567', 'Your ADC code is 482913', { env: kudiEnv, code: '482913', route: 'corporate', fetchImpl: fake([
    [200, { status: 'error', error_code: '188', msg: 'The sender ID is unapproved' }],
    [200, { status: 'success', error_code: '000', data: '2348031234567|ID5' }],
  ], seen) });
  assert.deepEqual(r, { provider: 'kudisms', messageId: 'ID5', route: 'otp' });
  assert.deepEqual(seen.map((x) => x.url), ['https://my.kudisms.net/api/corporate', 'https://my.kudisms.net/api/otp']);
});

/** A fake KudiSMS that answers each route after its own delay. */
function routes(byPath, seen = []) {
  return async (url) => {
    const path = url.split('/api/')[1];
    seen.push({ path, at: Date.now() });
    const [ms, status, data] = byPath[path];
    await new Promise((r) => setTimeout(r, ms));
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
}
const accepted = (id) => [200, { status: 'success', error_code: '000', data: `2348031234567|${id}` }];

test('KudiSMS: a slow code route is hedged, and the other route wins', async () => {
  const seen = [];
  const start = Date.now();
  const r = await sms.sendSms('+2348031234567', 'Your ADC code is 482913', { env: { ...kudiEnv, KUDISMS_HEDGE_MS: '30' }, code: '482913', fetchImpl: routes({
    otp: [2000, ...accepted('SLOW')],
    corporate: [5, ...accepted('FAST')],
  }, seen) });
  assert.deepEqual(r, { provider: 'kudisms', messageId: 'FAST', route: 'corporate' });
  assert.ok(Date.now() - start < 500, 'the person does not wait for the slow route');
  assert.deepEqual(seen.map((x) => x.path), ['otp', 'corporate']);
});

test('KudiSMS: a quick answer on the first route sends nothing by the other', async () => {
  const seen = [];
  const r = await sms.sendSms('+2348031234567', 'Your ADC code is 1', { env: { ...kudiEnv, KUDISMS_HEDGE_MS: '50' }, code: '1', fetchImpl: routes({
    otp: [5, ...accepted('OTP')],
    corporate: [5, ...accepted('CORP')],
  }, seen) });
  assert.equal(r.route, 'otp');
  await new Promise((res) => setTimeout(res, 80));
  assert.deepEqual(seen.map((x) => x.path), ['otp'], 'no second text after the hedge time');
});

test('KudiSMS: when the hedged route fails, the slow first route can still deliver', async () => {
  const r = await sms.sendSms('+2348031234567', 'Your ADC code is 1', { env: { ...kudiEnv, KUDISMS_HEDGE_MS: '10' }, code: '1', fetchImpl: routes({
    otp: [60, ...accepted('LATE')],
    corporate: [5, 200, { status: 'error', error_code: '188', msg: 'unapproved' }],
  }) });
  assert.deepEqual(r, { provider: 'kudisms', messageId: 'LATE', route: 'otp' });
});

test('KudiSMS: both routes failing is a failure, with the last reason', async () => {
  await assert.rejects(sms.sendSms('+2348031234567', 'x', { env: { ...kudiEnv, KUDISMS_HEDGE_MS: '10' }, code: '1', fetchImpl: routes({
    otp: [30, 200, { status: 'error', error_code: '300', msg: 'missing' }],
    corporate: [5, 200, { status: 'error', error_code: '188', msg: 'unapproved' }],
  }) }), /300.*missing/);
});

test('KudiSMS delivery reports are read into plain outcomes', () => {
  const ok = sms.parseDeliveryReport({ status: 'DELIVRD', api_reference: 'R1', data: { code: '000', recipient: '2348012345678', network: 'MTN', description: 'Recipient has received the message successfully' } });
  assert.deepEqual(ok, { delivery: 'delivered', code: '000', detail: 'Delivered', recipient: '2348012345678', network: 'MTN', reference: 'R1' });
  const dnd = sms.parseDeliveryReport({ status: 'UNDELIVRD', data: { code: '99', recipient: '2348012345678', network: 'Airtel' } });
  assert.equal(dnd.delivery, 'undelivered');
  assert.match(dnd.detail, /Do-Not-Disturb/);
  assert.equal(dnd.reference, null);
  assert.equal(sms.parseDeliveryReport({ status: 'REJECTD', data: { code: '102' } }).delivery, 'rejected');
  assert.equal(sms.parseDeliveryReport({ status: 'WHATEVER', data: { description: 'odd' } }).detail, 'odd');
  assert.equal(sms.parseDeliveryReport({}), null);
  assert.equal(sms.parseDeliveryReport(null), null);
});

test('no code or reset link is ever sent to the browser', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|jsx|mjs)$/.test(e.name) && /devCode|devLink|ScreenCode/.test(fs.readFileSync(p, 'utf8'))) offenders.push(p);
    }
  };
  for (const d of ['app', 'components', 'lib']) walk(d);
  assert.deepEqual(offenders, [], 'codes must only ever go by text message');
});
