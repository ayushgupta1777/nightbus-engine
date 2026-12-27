const crypto = require('crypto');
const PaymentOrder = require('../models/PaymentOrder');
const bookingService = require('../services/bookingService');
const Payment = require('../models/Payment');
const Refund = require('../models/Refund');
const YatraPackage = require('../models/YatraPackage');
const YatraBooking = require('../models/YatraBooking');
const User = require('../models/User');
const refundService = require('../services/refundService');
const Razorpay = require('razorpay');

// Initialize Razorpay
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * Create a new Razorpay Order and store intent
 */
exports.createOrder = async (req, res) => {
  try {
    const { amount, bookingData, receipt } = req.body;
    const userId = req.userId || req.user?._id || req.user?.id;

    if (!amount || !bookingData) {
      return res.status(400).json({ success: false, message: 'Amount and bookingData are required' });
    }

    const orderReceipt = receipt || `order_${Date.now()}_${Math.random().toString(36).substring(2,7)}`;

    // 1. Create order in Razorpay
    const options = {
      amount: Math.round(amount * 100),  // amount in the smallest currency unit
      currency: "INR",
      receipt: orderReceipt
    };

    const order = await razorpay.orders.create(options);

    // 2. Save intent to PaymentOrder for Webhook recovery
    await PaymentOrder.create({
      razorpayOrderId: order.id,
      userId,
      bookingData,
      status: 'pending'
    });

    res.json({
      success: true,
      order: order,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID
    });
  } catch (error) {
    console.error('[CREATE ORDER ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Razorpay Webhook Handler
 */
exports.handleWebhook = async (req, res) => {
  try {
    // Verify Razorpay webhook signature
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET; // Ensure you have this in .env if using webhooks
    const signature = req.headers['x-razorpay-signature'];
    
    // Validate signature using raw body buffer to guarantee byte-for-byte match with Razorpay
    const payloadBuffer = req.rawBody || JSON.stringify(req.body);
    const expectedSignature = crypto.createHmac('sha256', secret)
                                    .update(payloadBuffer)
                                    .digest('hex');

    if (expectedSignature !== signature) {
        return res.status(400).json({ status: 'error', message: 'Invalid signature' });
    }

    const event = req.body.event;
    console.log(`[WEBHOOK] Received Razorpay event: ${event}`);

    if (event === 'order.paid') {
      const paymentEntity = req.body.payload.payment.entity;
      const orderId = paymentEntity.order_id;
      const paymentId = paymentEntity.id;

      // Find the associated PaymentOrder
      const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: orderId });
      
      if (!paymentOrder) {
        console.warn(`[WEBHOOK] No PaymentOrder found for orderId: ${orderId}.`);
        return res.json({ status: 'ok', info: 'untracked_order' });
      }

      if (paymentOrder.status === 'completed') {
        return res.json({ status: 'ok', info: 'already_processed' });
      }

      // Yatra orders: idempotently create YatraBooking if client disconnected right after Razorpay checkout
      if (paymentOrder.bookingData?.packageId || !Array.isArray(paymentOrder.bookingData?.segments) || paymentOrder.bookingData.segments.length === 0) {
        const yData = paymentOrder.bookingData || {};
        if (yData.packageId) {
          const existingYatra = await YatraBooking.findOne({
            $or: [{ razorpayOrderId: orderId }, { razorpayPaymentId: paymentId.toString() }]
          });

          if (!existingYatra) {
            const pkg = await YatraPackage.findById(yData.packageId);
            if (pkg) {
              const customer = await User.findById(paymentOrder.userId).select('name').lean();
              const seatsRequested = Math.max(1, Number(yData.seatsBooked) || (Array.isArray(yData.selectedSeats) ? yData.selectedSeats.length : 1));
              const selectedSeats = Array.isArray(yData.selectedSeats) && yData.selectedSeats.length > 0
                ? yData.selectedSeats
                : Array.from({ length: seatsRequested }, (_, idx) => `L${(pkg.bookedSeats || 0) + idx + 1}`);
              const passengers = Array.isArray(yData.passengers) && yData.passengers.length > 0
                ? yData.passengers.map((p, idx) => ({
                    name: p.name || customer?.name || `Pilgrim ${idx + 1}`,
                    age: Number(p.age) || 28,
                    gender: ['male', 'female', 'other'].includes(p.gender) ? p.gender : 'male',
                    idProofType: p.idProofType || 'aadhar',
                    idProofNumber: p.idProofNumber || 'XXXX-XXXX-0000',
                    seatNumber: p.seatNumber || selectedSeats[idx] || `S${idx + 1}`
                  }))
                : selectedSeats.map((seat, idx) => ({
                    name: idx === 0 ? (customer?.name || 'Pilgrim') : `Pilgrim ${idx + 1}`,
                    age: 28,
                    gender: 'male',
                    idProofType: 'aadhar',
                    idProofNumber: 'XXXX-XXXX-0000',
                    seatNumber: seat
                  }));

              let payDoc = await Payment.findOne({ gatewayId: paymentId.toString() });
              if (!payDoc) {
                payDoc = await Payment.create({
                  userId: paymentOrder.userId,
                  amount: Number(paymentOrder.amount || pkg.pricePerPerson * seatsRequested),
                  method: 'upi',
                  gateway: 'razorpay',
                  status: 'captured',
                  gatewayId: paymentId.toString(),
                  orderId
                });
              }

              const confirmationMode = pkg.confirmationMode === 'manual' ? 'manual' : 'auto';
              const initialStatus = confirmationMode === 'manual' ? 'pending_approval' : 'confirmed';
              const boardingOtp = Math.floor(100000 + Math.random() * 900000).toString();

              await YatraBooking.create({
                packageId: pkg._id,
                customerId: paymentOrder.userId,
                passengers,
                selectedSeats,
                seatsBooked: seatsRequested,
                pricePerPerson: pkg.pricePerPerson,
                totalAmount: Number(paymentOrder.amount || pkg.pricePerPerson * seatsRequested),
                mealPreference: yData.mealPreference || 'veg',
                specialRequests: yData.specialRequests,
                boardingOtp,
                confirmationMode,
                cancellationPolicyId: pkg.cancellationPolicyId || 'pol_pilgrim_easy',
                status: initialStatus,
                paymentStatus: 'paid',
                paymentMethod: 'razorpay',
                razorpayOrderId: orderId,
                razorpayPaymentId: paymentId.toString(),
                paymentId: payDoc._id,
                transactionId: paymentId.toString()
              });

              await YatraPackage.findByIdAndUpdate(pkg._id, {
                $inc: {
                  bookedSeats: seatsRequested,
                  totalRevenue: Number(paymentOrder.amount || pkg.pricePerPerson * seatsRequested)
                }
              });
            }
          }
        }

        paymentOrder.status = 'completed';
        paymentOrder.paymentId = paymentId.toString();
        await paymentOrder.save();
        return res.json({ status: 'ok', info: 'yatra_or_non_segment_order_processed' });
      }

      // Finalize the booking idempotently
      await bookingService.finalizeBooking({
        userId: paymentOrder.userId,
        bookingData: paymentOrder.bookingData,
        paymentDetails: {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId.toString()
        },
        paymentOrder
      });

      console.log(`[WEBHOOK] Successfully processed order: ${orderId}`);
    } else if (['refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed'].includes(event)) {
      const refundEntity = req.body.payload?.refund?.entity;
      if (refundEntity) {
        const result = await refundService.handleRazorpayRefundWebhook(event, refundEntity);
        console.log(`[WEBHOOK] Refund event ${event} handled:`, result);
      }
    }

    res.json({ status: 'ok' });
  } catch (error) {
    console.error('[WEBHOOK ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * List current customer's refund records
 */
exports.getMyRefunds = async (req, res) => {
  try {
    const userId = req.userId || req.user?._id || req.user?.id;
    const refunds = await Refund.find({ customerId: userId })
      .sort({ createdAt: -1 })
      .limit(50);
    res.json({ success: true, data: refunds });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get and live-sync a specific refund status from Razorpay
 */
exports.getRefundStatus = async (req, res) => {
  try {
    const userId = req.userId || req.user?._id || req.user?.id;
    const { refundId } = req.params;
    const mongoose = require('mongoose');

    const query = mongoose.Types.ObjectId.isValid(refundId)
      ? { _id: refundId }
      : { gatewayRefId: refundId };

    let refundDoc = await Refund.findOne(query);
    if (!refundDoc) {
      return res.status(404).json({ success: false, message: 'Refund record not found' });
    }
    if (String(refundDoc.customerId) !== String(userId) && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    if (refundDoc.refundMethod === 'razorpay_original_source' && refundDoc.status !== 'completed') {
      try {
        refundDoc = await refundService.syncRazorpayRefundStatus(refundDoc);
      } catch (syncErr) {
        console.warn('[REFUND STATUS SYNC WARN]', syncErr.message);
      }
    }

    res.json({ success: true, data: refundDoc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Live-sync refund status for a specific booking (yatra or bus)
 */
exports.syncBookingRefund = async (req, res) => {
  try {
    const userId = req.userId || req.user?._id || req.user?.id;
    const { bookingType, bookingId } = req.params;
    const bookingModel = bookingType === 'yatra' ? 'YatraBooking' : 'Journey';

    let refundDoc = await Refund.findOne({ bookingModel, bookingId }).sort({ createdAt: -1 });
    if (!refundDoc) {
      return res.status(404).json({ success: false, message: 'No refund record found for this booking yet' });
    }
    if (String(refundDoc.customerId) !== String(userId) && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    if (refundDoc.refundMethod === 'razorpay_original_source') {
      try {
        refundDoc = await refundService.syncRazorpayRefundStatus(refundDoc);
      } catch (syncErr) {
        console.warn('[BOOKING REFUND SYNC WARN]', syncErr.message);
      }
    }

    res.json({ success: true, data: refundDoc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Report gateway configuration readiness (no secret values exposed)
 */
exports.getGatewayCapabilities = async (req, res) => {
  const keyId = process.env.RAZORPAY_KEY_ID || '';
  const mode = keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : 'unconfigured';
  res.json({
    success: true,
    data: {
      provider: 'razorpay',
      mode,
      hasKeySecret: Boolean(process.env.RAZORPAY_KEY_SECRET),
      hasWebhookSecret: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
      hasRazorpayXPayouts: Boolean(process.env.RAZORPAYX_KEY_ID && process.env.RAZORPAYX_ACCOUNT_NUMBER),
      refundsSupported: Boolean(keyId && process.env.RAZORPAY_KEY_SECRET),
      instantRefundAttemptEnabled: true
    }
  });
};

/**
 * Verify Razorpay Payment (Client-side confirmation)
 */
exports.verifyPayment = async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, bookingData } = req.body;
        const userId = req.userId || req.user?._id || req.user?.id;

        // Verify signature
        const body = razorpay_order_id + "|" + razorpay_payment_id;
        const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
                                        .update(body.toString())
                                        .digest('hex');

        if (expectedSignature !== razorpay_signature) {
             return res.status(400).json({ success: false, message: 'Invalid payment signature' });
        }

        // Retrieve trusted server-side bookingData from PaymentOrder to prevent client tampering
        const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: razorpay_order_id });
        const trustedBookingData = paymentOrder?.bookingData || bookingData;

        // Finalize the booking idempotently
        const result = await bookingService.finalizeBooking({
            userId,
            bookingData: trustedBookingData,
            paymentDetails: { 
                razorpay_order_id: razorpay_order_id, 
                razorpay_payment_id: razorpay_payment_id 
            },
            paymentOrder
        });

        res.json(result);
    } catch (error) {
        console.error('[VERIFY PAYMENT ERROR]', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = exports;
