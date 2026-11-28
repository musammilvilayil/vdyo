import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWhatsAppSignature, verifyRazorpayWebhookSignature, verifyRazorpayCheckoutSignature } from './webhookSignatures.js';
const raw = Buffer.from('{"hello":"vdyo"}'); const secret = 'test-secret';
test('WhatsApp verifies exact raw body and header format', () => {
 const h = 'sha256=' + createHmac('sha256',secret).update(raw).digest('hex');
 assert.equal(verifyWhatsAppSignature(raw,h,secret),true);
 assert.equal(verifyWhatsAppSignature(Buffer.from('{}'),h,secret),false);
 assert.equal(verifyWhatsAppSignature(raw,h.slice(7),secret),false);
 assert.equal(verifyWhatsAppSignature(raw,'sha256=bad',secret),false);
});
test('Razorpay webhook verifies raw body HMAC', () => {
 const h = createHmac('sha256',secret).update(raw).digest('hex');
 assert.equal(verifyRazorpayWebhookSignature(raw,h,secret),true);
 assert.equal(verifyRazorpayWebhookSignature(raw,h,''),false);
});
test('Razorpay checkout signature binds both provider IDs', () => {
 const h = createHmac('sha256',secret).update('order_1|pay_1').digest('hex');
 assert.equal(verifyRazorpayCheckoutSignature('order_1','pay_1',h,secret),true);
 assert.equal(verifyRazorpayCheckoutSignature('order_2','pay_1',h,secret),false);
});