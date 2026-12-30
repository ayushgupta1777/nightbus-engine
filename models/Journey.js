// ==================== models/Journey.js ====================
const mongoose = require('mongoose');

const journeySchema = new mongoose.Schema({
  customerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  segments: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Segment'
  }],
  totalAmount: {
    type: Number,
    required: true
  },
  platformFee: {
    type: Number,
    default: 0
  },
  taxes: {
    type: Number,
    default: 0
  },
  discountAmount: {
    type: Number,
    default: 0
  },
  promoCode: String,
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'boarded', 'completed', 'cancelled', 'cancellation_requested'],
    default: 'pending'
  },
  bookingDate: {
    type: Date,
    default: Date.now
  },
  // Payment details
  paymentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Payment'
  },
  paymentMethod: {
    type: String,
    enum: ['wallet', 'card', 'upi', 'cashfree', 'cash', 'razorpay', 'online']
  },
  razorpayPaymentId: String,
  razorpayOrderId: String,
  paymentStatus: {
    type: String,
    enum: ['pending', 'completed', 'failed', 'refunded'],
    default: 'pending'
  },
  // Cancellation details
  cancellationDate: Date,
  cancellationReason: String,
  cancellationPolicyId: {
    type: String,
    default: 'pol_flex_standard'
  },
  cancelledPolicyName: String,
  cancellationFee: {
    type: Number,
    default: 0
  },
  refundAmount: Number,
  refundPercentage: Number,
  refundStatus: {
    type: String,
    enum: ['none', 'pending', 'initiated', 'processing', 'processed', 'completed', 'failed'],
    default: 'none'
  },
  refundMethod: {
    type: String,
    enum: ['razorpay_original_source', 'wallet', 'razorpayx_payout', 'manual']
  },
  razorpayRefundId: String,
  refundSpeed: String,
  bankReferenceNumber: String,
  refundProcessedAt: Date,
  refundRecordId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Refund'
  },
  // Metadata
  deviceInfo: {
    platform: String,
    version: String,
    deviceId: String
  },
  ipAddress: String,
  bookingSource: {
    type: String,
    enum: ['app', 'web', 'api'],
    default: 'app'
  },
  // Booking Type & Metadata
  bookingType: {
    type: String,
    enum: ['bus', 'yatra', 'rental', 'event'],
    default: 'bus'
  },
  isYatra: {
    type: Boolean,
    default: false,
    index: true
  }
}, { 
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Indexes
journeySchema.index({ customerId: 1, status: 1 });
journeySchema.index({ status: 1, createdAt: -1 });
journeySchema.index({ bookingDate: -1 });

// Virtual for booking reference
journeySchema.virtual('bookingRef').get(function() {
  return `BK${this._id.toString().slice(-6).toUpperCase()}`;
});

// Methods
journeySchema.methods.canBeCancelled = function() {
  if (['cancelled', 'completed'].includes(this.status)) {
    return { allowed: false, reason: 'Booking already ' + this.status };
  }
  
  if (this.status === 'boarded') {
    return { allowed: false, reason: 'Journey already started' };
  }
  
  return { allowed: true };
};

journeySchema.methods.calculateRefund = function() {
  if (!this.segments || this.segments.length === 0) {
    return { amount: 0, percentage: 0, fee: 0, policyName: 'Standard Policy' };
  }

  const { calculateRefundBreakdown } = require('../utils/cancellationPolicies');
  const firstSegment = this.segments[0];
  const breakdown = calculateRefundBreakdown({
    policyId: this.cancellationPolicyId || 'pol_flex_standard',
    totalAmount: this.totalAmount || 0,
    departureDate: firstSegment.travelDate || this.bookingDate || this.createdAt,
    departureTime: firstSegment.departureTime || '21:30',
    cancellationDate: new Date(),
    defaultPolicyId: 'pol_flex_standard'
  });

  return {
    amount: breakdown.refundAmount,
    percentage: breakdown.refundPercent,
    fee: breakdown.cancellationFee,
    policyName: breakdown.policy?.name || 'Flexi Saver Multi-Tier Policy',
    reason: breakdown.matchedSlab?.label || 'Policy slab calculation'
  };
};

module.exports = mongoose.model('Journey', journeySchema);