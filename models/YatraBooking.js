// ==================== models/YatraBooking.js ====================
const mongoose = require('mongoose');

const passengerSchema = new mongoose.Schema({
  name: { type: String, required: true },
  age: { type: Number, required: true },
  gender: {
    type: String,
    enum: ['male', 'female', 'other'],
    required: true
  },
  idProofType: {
    type: String,
    enum: ['aadhar', 'pan', 'passport', 'voter_id', 'driving_license'],
    default: 'aadhar'
  },
  idProofNumber: String,
  seatNumber: String
}, { _id: false });

const yatraBookingSchema = new mongoose.Schema({
  packageId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'YatraPackage',
    required: true,
    index: true
  },
  customerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  // Passengers on this booking
  passengers: {
    type: [passengerSchema],
    validate: {
      validator: function (v) { return v.length >= 1; },
      message: 'At least 1 passenger required'
    }
  },

  seatsBooked: {
    type: Number,
    required: true,
    min: 1
  },
  selectedSeats: {
    type: [String],
    default: []
  },

  // Pricing snapshot (at time of booking)
  pricePerPerson: {
    type: Number,
    required: true
  },
  totalAmount: {
    type: Number,
    required: true
  },

  // Preferences
  mealPreference: {
    type: String,
    enum: ['veg', 'non-veg', 'jain'],
    default: 'veg'
  },
  specialRequests: String,

  // Status
  status: {
    type: String,
    enum: ['pending', 'pending_approval', 'confirmed', 'rejected', 'cancelled', 'completed'],
    default: 'confirmed', // Auto-confirmed unless tour uses confirmationMode: 'manual'
    index: true
  },
  confirmationMode: {
    type: String,
    enum: ['auto', 'manual'],
    default: 'auto'
  },
  cancellationPolicyId: {
    type: String,
    default: 'pol_pilgrim_easy'
  },

  // Payment
  paymentStatus: {
    type: String,
    enum: ['pending', 'paid', 'refunded'],
    default: 'pending'
  },
  paymentMethod: {
    type: String,
    enum: ['wallet', 'razorpay', 'card', 'upi', 'online', 'cash'],
    default: 'wallet'
  },
  razorpayOrderId: String,
  razorpayPaymentId: {
    type: String,
    index: true
  },
  paymentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Payment'
  },
  transactionId: String,

  // Cancellation & Auto-Refund Tracking
  cancellationDate: Date,
  cancellationReason: String,
  refundAmount: {
    type: Number,
    default: 0
  },
  cancellationFee: {
    type: Number,
    default: 0
  },
  refundPercent: {
    type: Number,
    default: 0
  },
  cancelledPolicyName: String,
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
  partialRefundAmount: {
    type: Number,
    default: 0
  },
  partialCancellations: {
    type: [{
      count: Number,
      cancelledMembers: [String],
      cancelledSeats: [String],
      refundAmount: Number,
      cancellationFee: Number,
      refundPercent: Number,
      reason: String,
      cancelledAt: Date
    }],
    default: []
  },
  approvedAt: Date,
  rejectedAt: Date,
  rejectionReason: String,

  // Boarding & Exit OTPs for Yatra departure / arrival
  boardingOtp: {
    type: String,
    length: 6
  },
  exitOtp: {
    type: String,
    length: 6
  },

  // Boarding Check-in Verification (recorded with verifying crew member details)
  isBoarded: {
    type: Boolean,
    default: false
  },
  boardedAt: Date,
  boardedBy: {
    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    staffName: String,
    staffRole: String,
    method: {
      type: String,
      enum: ['qr_scan', 'otp', 'manual', 'manifest'],
      default: 'otp'
    }
  },

  // Exit / Drop Verification
  isDropped: {
    type: Boolean,
    default: false
  },
  droppedAt: Date,
  droppedBy: {
    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    staffName: String,
    staffRole: String,
    method: {
      type: String,
      enum: ['qr_scan', 'otp', 'manual', 'manifest'],
      default: 'otp'
    }
  },
  
  // Idempotency Key to prevent double charges
  idempotencyKey: {
    type: String,
    sparse: true,
    index: true
  }
}, { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } });

// Virtual: booking reference
yatraBookingSchema.virtual('bookingRef').get(function () {
  return `YTR${this._id.toString().slice(-6).toUpperCase()}`;
});

yatraBookingSchema.index({ customerId: 1, status: 1 });
yatraBookingSchema.index({ packageId: 1, status: 1 });

module.exports = mongoose.model('YatraBooking', yatraBookingSchema);
