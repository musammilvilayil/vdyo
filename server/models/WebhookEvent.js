import mongoose from 'mongoose';
const schema=new mongoose.Schema({provider:{type:String,enum:['whatsapp','razorpay'],required:true},eventId:{type:String,required:true},receivedAt:{type:Date,default:Date.now}},{timestamps:true});
schema.index({provider:1,eventId:1},{unique:true});
export const WebhookEvent=mongoose.models.WebhookEvent||mongoose.model('WebhookEvent',schema);