import { createHmac, timingSafeEqual } from 'node:crypto';
function equalHex(expected, supplied) {
  if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const a = Buffer.from(expected, 'hex'); const b = Buffer.from(supplied, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
export function verifyWhatsAppSignature(rawBody, header, secret) {
  if (!Buffer.isBuffer(rawBody) || !secret || typeof header !== 'string') return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(header);
  return Boolean(match && equalHex(createHmac('sha256', secret).update(rawBody).digest('hex'), match[1]));
}
export function verifyRazorpayWebhookSignature(rawBody, header, secret) {
  if (!Buffer.isBuffer(rawBody) || !secret || typeof header !== 'string') return false;
  return equalHex(createHmac('sha256', secret).update(rawBody).digest('hex'), header);
}
export function verifyRazorpayCheckoutSignature(orderId, paymentId, signature, secret) {
  if (!orderId || !paymentId || !secret) return false;
  return equalHex(createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex'), signature);
}