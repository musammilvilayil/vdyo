import { Router } from 'express';
import { z } from 'zod';
import { Project } from '../models/Project.js';
import { Payment } from '../models/Payment.js';
import { projectFilter } from '../security/projectAccess.js';
import { env } from '../config/env.js';
import { verifyRazorpayCheckoutSignature } from '../security/webhookSignatures.js';
const router = Router();
function configured() {
 if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw Object.assign(new Error('Razorpay is not configured.'),{status:503,code:'PAYMENTS_NOT_CONFIGURED'});
}
function authorization() { return 'Basic ' + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64'); }
router.post('/orders', async (req,res) => {
 configured();
 const {projectId}=z.object({projectId:z.string().min(1)}).parse(req.body);
 const project=await Project.findOne(projectFilter(projectId,req.userId));
 if(!project) return res.status(404).json({error:{code:'PROJECT_NOT_FOUND',message:'Project not found.'}});
 if(project.status!=='ready') return res.status(409).json({error:{code:'PROJECT_NOT_READY',message:'Only completed projects can be paid for.'}});
 const amount=Math.round(env.VDYO_PRICE_INR*100);
 const response=await fetch('https://api.razorpay.com/v1/orders',{method:'POST',headers:{Authorization:authorization(),'Content-Type':'application/json'},body:JSON.stringify({amount,currency:'INR',receipt:`vdyo_${project.id}_${Date.now()}`,notes:{projectId:project.id,userId:req.userId}})});
 const order=await response.json();
 if(!response.ok||!order.id) throw Object.assign(new Error('Payment provider could not create an order.'),{status:502,code:'PAYMENT_ORDER_FAILED'});
 await Payment.create({project:project._id,userId:req.userId,orderId:order.id,amount,currency:'INR'});
 res.status(201).json({orderId:order.id,amount,currency:'INR',keyId:env.RAZORPAY_KEY_ID,projectId:project.id});
});
router.post('/verify',async(req,res)=>{
 configured();
 const input=z.object({projectId:z.string().min(1),orderId:z.string().min(1),paymentId:z.string().min(1),signature:z.string().min(1)}).parse(req.body);
 const project=await Project.findOne(projectFilter(input.projectId,req.userId));
 if(!project) return res.status(404).json({error:{code:'PROJECT_NOT_FOUND',message:'Project not found.'}});
 const record=await Payment.findOne({project:project._id,userId:req.userId,orderId:input.orderId});
 if(!record) return res.status(404).json({error:{code:'PAYMENT_ORDER_NOT_FOUND',message:'Payment order not found.'}});
 if(!verifyRazorpayCheckoutSignature(input.orderId,input.paymentId,input.signature,env.RAZORPAY_KEY_SECRET)) return res.status(400).json({error:{code:'INVALID_PAYMENT_SIGNATURE',message:'Payment signature verification failed.'}});
 const response=await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(input.paymentId)}`,{headers:{Authorization:authorization()}});
 const payment=await response.json();
 if(!response.ok||payment.order_id!==input.orderId||payment.amount!==record.amount||payment.currency!==record.currency||payment.status!=='captured') return res.status(409).json({error:{code:'PAYMENT_NOT_CAPTURED',message:'The provider has not confirmed a captured payment for this order.'}});
 record.paymentId=input.paymentId; record.status='paid'; record.verifiedAt=new Date(); await record.save();
 res.json({ok:true,status:record.status,paymentId:record.paymentId});
});
export default router;