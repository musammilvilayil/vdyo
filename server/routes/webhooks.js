import { Router } from 'express';
import express from 'express';
import { env } from '../config/env.js';
import { Payment } from '../models/Payment.js';
import { WebhookEvent } from '../models/WebhookEvent.js';
import { verifyWhatsAppSignature, verifyRazorpayWebhookSignature } from '../security/webhookSignatures.js';
const router=Router();
router.get('/whatsapp',(req,res)=>{
 const {['hub.mode']:mode,['hub.verify_token']:token,['hub.challenge']:challenge}=req.query;
 if(mode==='subscribe'&&env.WHATSAPP_VERIFY_TOKEN&&token===env.WHATSAPP_VERIFY_TOKEN&&typeof challenge==='string') return res.status(200).type('text/plain').send(challenge);
 return res.sendStatus(403);
});
router.post('/whatsapp',express.raw({type:'application/json',limit:'2mb'}),async(req,res)=>{
 if(!verifyWhatsAppSignature(req.body,req.get('x-hub-signature-256'),env.WHATSAPP_APP_SECRET)) return res.sendStatus(401);
 let payload; try{payload=JSON.parse(req.body.toString('utf8'));}catch{return res.status(400).json({error:'Invalid JSON payload.'});}
 if(payload.object!=='whatsapp_business_account') return res.sendStatus(404);
 const messages=(payload.entry||[]).flatMap(entry=>entry.changes||[]).flatMap(change=>change.value?.messages||[]);
 for(const message of messages){
  if(!message.id||!message.from) continue;
  try{await WebhookEvent.create({provider:'whatsapp',eventId:message.id});}catch(error){if(error.code===11000) continue; throw error;}
  if(env.WHATSAPP_ACCESS_TOKEN&&env.WHATSAPP_PHONE_NUMBER_ID&&message.type==='text'){
   const text=message.text?.body?.trim()||'';
   const responseText=/^(help|start)$/i.test(text)?'Welcome to VDYO. Send your editing brief and our team will guide you. Reply WEB for the secure upload workspace.':/^(web|upload)$/i.test(text)?`Open your secure VDYO workspace: ${env.PUBLIC_APP_URL||env.WEB_ORIGIN}`:'Message received by VDYO. Reply WEB to open your secure workspace for video uploads.';
   const sent=await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{method:'POST',headers:{Authorization:`Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',to:message.from,type:'text',text:{body:responseText}})});
   if(!sent.ok) console.error('[whatsapp] Meta send failed:',sent.status);
  }
 }
 res.sendStatus(200);
});
router.post('/razorpay',express.raw({type:'application/json',limit:'1mb'}),async(req,res)=>{
 if(!verifyRazorpayWebhookSignature(req.body,req.get('x-razorpay-signature'),env.RAZORPAY_WEBHOOK_SECRET)) return res.sendStatus(401);
 let event;try{event=JSON.parse(req.body.toString('utf8'));}catch{return res.status(400).json({error:'Invalid JSON payload.'});}
 if(event.id){try{await WebhookEvent.create({provider:'razorpay',eventId:event.id});}catch(error){if(error.code===11000)return res.sendStatus(200);throw error;}}
 const entity=event.payload?.payment?.entity;
 if(event.event==='payment.captured'&&entity?.order_id&&entity?.id){
  await Payment.findOneAndUpdate({orderId:entity.order_id,amount:entity.amount,currency:entity.currency},{$set:{paymentId:entity.id,status:'paid',verifiedAt:new Date(),providerEventId:event.id||undefined}});
 }else if(event.event==='payment.failed'&&entity?.order_id){
  await Payment.updateOne({orderId:entity.order_id,status:{$ne:'paid'}},{$set:{status:'failed',providerEventId:event.id||undefined}});
 }
 res.sendStatus(200);
});
export default router;