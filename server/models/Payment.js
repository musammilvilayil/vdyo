import mongoose from 'mongoose';
const schema = new mongoose.Schema({
 project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
 userId: { type: String, required: true, index: true },
 provider: { type: String, enum: ['razorpay'], default: 'razorpay' },
 orderId: { type: String, required: true, unique: true, index: true },
 paymentId: { type: String, unique: true, sparse: true, index: true },
 amount: { type: Number, required: true, min: 1 }, currency: { type: String, default: 'INR' },
 status: { type: String, enum: ['created','authorized','paid','failed','refunded'], default: 'created', index: true },
 verifiedAt: Date, providerEventId: String
}, { timestamps: true });
export const Payment = mongoose.models.Payment || mongoose.model('Payment', schema);