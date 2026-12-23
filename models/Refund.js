// ==================== models/Refund.js ====================
const mongoose = require('mongoose');

const refundSchema = new mongoose.Schema({
  paymentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Payment',
    required: false
  },
  customerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  bookingModel: {
    type: String,
    enum: ['Journey', 'YatraBooking', 'FoodOrder', 'ServiceBooking'],
    default: 'Journey'
  },
  bookingId: {
    type: mongoose.Schema.Types.ObjectId,
    index: true
  },
  bookingRef: String,
  amount: {
    type: Number,
    required: true
  },
  reason: {
    type: String,
    enum: ['customer_request', 'bus_cancelled', 'seat_rejected', 'dispute', 'refund_policy', 'payment_failed', 'owner_rejected', 'owner_cancelled', 'auto_cancelled'],
    required: true
  },
  refundMethod: {
    type: String,
    enum: ['razorpay_original_source', 'wallet', 'razorpayx_payout', 'manual'],
    default: 'razorpay_original_source'
  },
  status: {
    type: String,
    enum: ['pending', 'initiated', 'processing', 'completed', 'failed', 'rejected'],
    default: 'pending'
  },
  razorpayPaymentId: {
    type: String,
    index: true
  },
  razorpayOrderId: String,
  gatewayRefId: {
    type: String, // Razorpay refund_id (rfnd_...) or wallet txn id
    index: true
  },
  gatewayStatus: String,
  speedRequested: {
    type: String,
    enum: ['optimum', 'normal'],
    default: 'optimum'
  },
  speedProcessed: String, // 'instant' | 'normal'
  acquirerData: {
    arn: String,
    rrn: String
  },
  processedAt: Date,
  estimatedSettlementText: String,
  failureReason: String,
  notes: String,
  refundedAmount: Number,
  bankTransactionId: String,
  timeline: {
    type: [{
      step: String,
      label: String,
      status: { type: String, enum: ['done', 'active', 'pending', 'failed'], default: 'done' },
      timestamp: { type: Date, default: Date.now },
      detail: String
    }],
    default: []
  }
}, { timestamps: true });

refundSchema.index({ customerId: 1, status: 1 });
refundSchema.index({ paymentId: 1 });
refundSchema.index({ bookingId: 1, bookingModel: 1 });
refundSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Refund', refundSchema);
