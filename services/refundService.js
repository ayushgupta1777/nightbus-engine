// ==================== services/refundService.js ====================
const Razorpay = require('razorpay');
const Refund = require('../models/Refund');
const Payment = require('../models/Payment');
const Wallet = require('../models/Wallet');
const User = require('../models/User');
const { sendNotification } = require('../utils/notifications');
const { sendRefundStatusEmail } = require('../utils/emailService');

function getRazorpayClient() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    return null;
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
  });
}

function getModelByType(bookingModel) {
  if (bookingModel === 'YatraBooking') return require('../models/YatraBooking');
  if (bookingModel === 'Journey') return require('../models/Journey');
  if (bookingModel === 'FoodOrder') return require('../models/FoodOrder');
  if (bookingModel === 'ServiceBooking') return require('../models/ServiceBooking');
  return null;
}

function extractBankReference(rzpRefund) {
  if (!rzpRefund) return null;
  const acq = rzpRefund.acquirer_data || {};
  return acq.rrn || acq.arn || acq.utr || null;
}

function buildEtaText(speedProcessed, status) {
  if (status === 'processed' || status === 'completed') {
    return 'Credited to original bank / UPI / card';
  }
  if (speedProcessed === 'instant' || speedProcessed === 'optimum') {
    return 'Instant refund (usually within minutes to UPI / IMPS)';
  }
  return '5-7 business days to bank / card (1-3 days for most UPI apps)';
}

function emitSocketRefundUpdate(customerId, payload) {
  try {
    if (global.io && customerId) {
      global.io.to(`user_${customerId}`).emit('refund_status_updated', payload);
    }
  } catch (err) {
    console.warn('[REFUND SOCKET WARN]', err.message);
  }
}

async function syncBookingRefundSnapshot(refundDoc) {
  if (!refundDoc || !refundDoc.bookingId || !refundDoc.bookingModel) return;
  const Model = getModelByType(refundDoc.bookingModel);
  if (!Model) return;

  const update = {
    refundStatus: refundDoc.status,
    refundMethod: refundDoc.refundMethod,
    razorpayRefundId: refundDoc.gatewayRefId,
    refundSpeed: refundDoc.speedProcessed || refundDoc.speedRequested,
    bankReferenceNumber: refundDoc.bankTransactionId || undefined,
    refundRecordId: refundDoc._id
  };

  if (refundDoc.status === 'completed') {
    update.refundProcessedAt = refundDoc.processedAt || new Date();
  }

  await Model.findByIdAndUpdate(refundDoc.bookingId, { $set: update }).catch((err) => {
    console.warn(`[REFUND SNAPSHOT SYNC WARN] ${refundDoc.bookingModel}:${refundDoc.bookingId}:`, err.message);
  });
}

/**
 * Initiates a real Razorpay refund to original Bank/UPI/Card when razorpayPaymentId is present,
 * or credits NightBus Wallet cleanly when booking was paid via wallet/cash/no gateway paymentId.
 */
exports.processBookingRefund = async ({
  customerId,
  bookingModel,
  bookingId,
  bookingRef,
  title = 'Booking',
  amount,
  reason = 'customer_request',
  razorpayPaymentId = null,
  razorpayOrderId = null,
  paymentId = null,
  notes = '',
  preferInstant = true
}) => {
  const numericAmount = Math.round(Number(amount || 0) * 100) / 100;
  if (!numericAmount || numericAmount <= 0) {
    return {
      success: true,
      skipped: true,
      amount: 0,
      status: 'none',
      message: 'Zero refund applicable under policy'
    };
  }

  // Look up associated Payment doc if not directly passed
  let paymentDoc = null;
  if (paymentId) {
    paymentDoc = await Payment.findById(paymentId);
  }
  if (!paymentDoc && bookingModel === 'Journey' && bookingId) {
    paymentDoc = await Payment.findOne({ bookingId });
  }
  if (!paymentDoc && razorpayPaymentId) {
    paymentDoc = await Payment.findOne({ gatewayId: razorpayPaymentId });
  }

  const effectivePaymentId =
    razorpayPaymentId ||
    (paymentDoc?.gateway === 'razorpay' && /^pay_/i.test(String(paymentDoc?.gatewayId || '')) ? paymentDoc.gatewayId : null);
  const effectiveOrderId = razorpayOrderId || paymentDoc?.orderId || null;

  const isRealRazorpayPayment =
    Boolean(effectivePaymentId) &&
    /^pay_/i.test(String(effectivePaymentId)) &&
    !String(effectivePaymentId).startsWith('pay_yatra_') &&
    !String(effectivePaymentId).startsWith('pay_live_test_');

  const baseTimeline = [
    {
      step: 'cancelled',
      label: 'Cancellation Confirmed',
      status: 'done',
      timestamp: new Date(),
      detail: notes || 'Cancellation approved under policy'
    }
  ];

  // PATH A: Real Razorpay Gateway Refund -> Customer's Bank / UPI / Card
  const rzp = getRazorpayClient();
  if (isRealRazorpayPayment && rzp) {
    const requestedSpeed = preferInstant ? 'optimum' : 'normal';
    const refundDoc = new Refund({
      paymentId: paymentDoc?._id,
      customerId,
      bookingModel,
      bookingId,
      bookingRef,
      amount: numericAmount,
      reason,
      refundMethod: 'razorpay_original_source',
      status: 'pending',
      razorpayPaymentId: effectivePaymentId,
      razorpayOrderId: effectiveOrderId,
      speedRequested: requestedSpeed,
      notes: notes || `Refund for ${bookingModel} ${bookingRef || bookingId}`,
      timeline: [...baseTimeline]
    });

    try {
      const refundPayload = {
        amount: Math.round(numericAmount * 100), // paise
        speed: requestedSpeed,
        receipt: `nb_${String(bookingRef || bookingId).slice(-14)}_${Date.now().toString().slice(-6)}`,
        notes: {
          bookingModel,
          bookingId: String(bookingId),
          bookingRef: String(bookingRef || ''),
          reason: String(reason)
        }
      };

      let rzpRefund;
      try {
        rzpRefund = await rzp.payments.refund(effectivePaymentId, refundPayload);
      } catch (optimumErr) {
        const errMsg = optimumErr?.error?.description || optimumErr?.message || '';
        // Fallback to normal speed if Instant Refunds (optimum) isn't activated on merchant dashboard
        if (requestedSpeed === 'optimum' && /optimum|instant|speed|not enabled|unsupported/i.test(errMsg)) {
          console.warn('[REFUND] Optimum speed unavailable on account, retrying with normal speed:', errMsg);
          refundPayload.speed = 'normal';
          refundDoc.speedRequested = 'normal';
          rzpRefund = await rzp.payments.refund(effectivePaymentId, refundPayload);
        } else {
          throw optimumErr;
        }
      }

      const rzpStatus = rzpRefund.status; // 'pending' | 'processed' | 'failed'
      const bankRef = extractBankReference(rzpRefund);
      const speedProcessed = rzpRefund.speed_processed || rzpRefund.speed_requested || refundDoc.speedRequested;
      const isProcessed = rzpStatus === 'processed';
      const isFailed = rzpStatus === 'failed';

      refundDoc.gatewayRefId = rzpRefund.id;
      refundDoc.gatewayStatus = rzpStatus;
      refundDoc.speedProcessed = speedProcessed;
      refundDoc.acquirerData = rzpRefund.acquirer_data || {};
      refundDoc.bankTransactionId = bankRef;
      refundDoc.refundedAmount = rzpRefund.amount ? rzpRefund.amount / 100 : numericAmount;
      refundDoc.estimatedSettlementText = buildEtaText(speedProcessed, rzpStatus);

      if (isProcessed) {
        refundDoc.status = 'completed';
        refundDoc.processedAt = new Date();
        refundDoc.timeline.push(
          {
            step: 'initiated',
            label: 'Refund Initiated on Razorpay',
            status: 'done',
            timestamp: new Date(),
            detail: `Refund ID: ${rzpRefund.id}`
          },
          {
            step: 'completed',
            label: 'Credited to Original Bank / UPI',
            status: 'done',
            timestamp: new Date(),
            detail: bankRef ? `Bank/UPI Ref: ${bankRef}` : 'Settled via Razorpay'
          }
        );
      } else if (isFailed) {
        refundDoc.status = 'failed';
        refundDoc.failureReason = 'Razorpay marked refund failed immediately';
        refundDoc.timeline.push({
          step: 'failed',
          label: 'Bank / UPI Refund Failed',
          status: 'failed',
          timestamp: new Date(),
          detail: refundDoc.failureReason
        });
      } else {
        refundDoc.status = 'initiated';
        refundDoc.timeline.push(
          {
            step: 'initiated',
            label: 'Refund Initiated on Razorpay',
            status: 'done',
            timestamp: new Date(),
            detail: `Refund ID: ${rzpRefund.id} (${speedProcessed})`
          },
          {
            step: 'processing',
            label: 'Bank / UPI Settlement In Progress',
            status: 'active',
            timestamp: new Date(),
            detail: refundDoc.estimatedSettlementText
          }
        );
      }

      await refundDoc.save();
      await syncBookingRefundSnapshot(refundDoc);

      if (paymentDoc) {
        paymentDoc.refundId = rzpRefund.id;
        paymentDoc.refundAmount = (paymentDoc.refundAmount || 0) + numericAmount;
        paymentDoc.refundReason = notes || reason;
        if (paymentDoc.refundAmount >= paymentDoc.amount) {
          paymentDoc.status = 'refunded';
        }
        await paymentDoc.save();
      }

      // Notify & email customer non-blockingly
      User.findById(customerId).select('name email').then((user) => {
        if (user?.email) {
          sendRefundStatusEmail({
            to: user.email,
            customerName: user.name,
            bookingRef,
            title,
            amount: numericAmount,
            refundMethod: 'razorpay_original_source',
            status: refundDoc.status,
            refundId: rzpRefund.id,
            bankRef,
            speed: speedProcessed,
            etaText: refundDoc.estimatedSettlementText
          }).catch((e) => console.warn('[REFUND EMAIL WARN]', e.message));
        }
      }).catch(() => {});

      emitSocketRefundUpdate(customerId, {
        bookingModel,
        bookingId,
        refund: refundDoc
      });

      return {
        success: true,
        refund: refundDoc,
        refundMethod: 'razorpay_original_source',
        status: refundDoc.status,
        gatewayRefId: rzpRefund.id,
        bankTransactionId: bankRef,
        speedProcessed,
        estimatedSettlementText: refundDoc.estimatedSettlementText
      };
    } catch (rzpErr) {
      const errDesc = rzpErr?.error?.description || rzpErr?.message || 'Razorpay refund API error';
      console.error('❌ [RAZORPAY REFUND FAILED]:', errDesc);
      refundDoc.status = 'failed';
      refundDoc.gatewayStatus = 'failed';
      refundDoc.failureReason = errDesc;
      refundDoc.timeline.push({
        step: 'failed',
        label: 'Gateway Refund Failed',
        status: 'failed',
        timestamp: new Date(),
        detail: errDesc
      });
      await refundDoc.save();
      await syncBookingRefundSnapshot(refundDoc);

      return {
        success: false,
        refund: refundDoc,
        refundMethod: 'razorpay_original_source',
        status: 'failed',
        error: errDesc
      };
    }
  }

  // PATH B: Wallet / Demo / Non-Gateway Payments -> NightBus Wallet Atomic Refund
  const txnId = `RFD_${String(bookingRef || bookingId).slice(-8)}_${Date.now().toString().slice(-6)}`;
  await Wallet.atomicRefund(customerId, numericAmount, {
    transactionId: txnId,
    reason: notes || reason,
    bookingId: bookingModel === 'Journey' ? bookingId : undefined,
    description: `${title} refund credited to NightBus Wallet`
  });

  const walletRefund = await Refund.create({
    paymentId: paymentDoc?._id,
    customerId,
    bookingModel,
    bookingId,
    bookingRef,
    amount: numericAmount,
    reason,
    refundMethod: 'wallet',
    status: 'completed',
    razorpayPaymentId: effectivePaymentId || undefined,
    razorpayOrderId: effectiveOrderId || undefined,
    gatewayRefId: txnId,
    gatewayStatus: 'processed',
    speedProcessed: 'instant',
    processedAt: new Date(),
    refundedAmount: numericAmount,
    bankTransactionId: txnId,
    estimatedSettlementText: 'Credited instantly to NightBus Wallet',
    notes: notes || 'Refund credited to NightBus Wallet',
    timeline: [
      ...baseTimeline,
      {
        step: 'completed',
        label: 'Credited to NightBus Wallet',
        status: 'done',
        timestamp: new Date(),
        detail: `Wallet Txn: ${txnId}`
      }
    ]
  });

  await syncBookingRefundSnapshot(walletRefund);

  User.findById(customerId).select('name email').then((user) => {
    if (user?.email) {
      sendRefundStatusEmail({
        to: user.email,
        customerName: user.name,
        bookingRef,
        title,
        amount: numericAmount,
        refundMethod: 'wallet',
        status: 'completed',
        refundId: txnId,
        bankRef: txnId,
        speed: 'instant',
        etaText: 'Credited instantly to NightBus Wallet'
      }).catch((e) => console.warn('[REFUND EMAIL WARN]', e.message));
    }
  }).catch(() => {});

  return {
    success: true,
    refund: walletRefund,
    refundMethod: 'wallet',
    status: 'completed',
    gatewayRefId: txnId,
    bankTransactionId: txnId,
    speedProcessed: 'instant',
    estimatedSettlementText: 'Credited instantly to NightBus Wallet'
  };
};

/**
 * Queries Razorpay live for a refund's latest status & Bank ARN/RRN, updates DB and notifies user.
 */
exports.syncRazorpayRefundStatus = async (refundDocOrId) => {
  const refundDoc = typeof refundDocOrId === 'string'
    ? await Refund.findById(refundDocOrId)
    : refundDocOrId;

  if (!refundDoc) throw new Error('Refund record not found');
  if (refundDoc.refundMethod !== 'razorpay_original_source' || !refundDoc.gatewayRefId) {
    return refundDoc;
  }

  const rzp = getRazorpayClient();
  if (!rzp) throw new Error('Razorpay API keys not configured on server');

  const rzpRefund = refundDoc.razorpayPaymentId
    ? await rzp.payments.fetchRefund(refundDoc.razorpayPaymentId, refundDoc.gatewayRefId)
    : await rzp.refunds.fetch(refundDoc.gatewayRefId);

  return await exports.applyGatewayRefundUpdate(refundDoc, rzpRefund);
};

exports.applyGatewayRefundUpdate = async (refundDoc, rzpRefund) => {
  if (!refundDoc || !rzpRefund) return refundDoc;

  const prevStatus = refundDoc.status;
  const rzpStatus = rzpRefund.status;
  const bankRef = extractBankReference(rzpRefund);
  const speedProcessed = rzpRefund.speed_processed || rzpRefund.speed_requested || refundDoc.speedProcessed;

  refundDoc.gatewayStatus = rzpStatus;
  refundDoc.speedProcessed = speedProcessed;
  refundDoc.acquirerData = rzpRefund.acquirer_data || refundDoc.acquirerData || {};
  if (bankRef) refundDoc.bankTransactionId = bankRef;
  refundDoc.estimatedSettlementText = buildEtaText(speedProcessed, rzpStatus);

  if (rzpStatus === 'processed' && prevStatus !== 'completed') {
    refundDoc.status = 'completed';
    refundDoc.processedAt = new Date();
    refundDoc.timeline = (refundDoc.timeline || []).map((t) =>
      t.step === 'processing'
        ? { ...t.toObject?.() || t, status: 'done', timestamp: new Date() }
        : t
    );
    refundDoc.timeline.push({
      step: 'completed',
      label: 'Credited to Original Bank / UPI',
      status: 'done',
      timestamp: new Date(),
      detail: bankRef ? `Bank/UPI Ref (RRN/ARN): ${bankRef}` : 'Settled by customer bank'
    });
  } else if (rzpStatus === 'failed' && prevStatus !== 'failed') {
    refundDoc.status = 'failed';
    refundDoc.failureReason = rzpRefund.error_description || 'Refund failed at bank/NPCI';
    refundDoc.timeline.push({
      step: 'failed',
      label: 'Bank / UPI Refund Failed',
      status: 'failed',
      timestamp: new Date(),
      detail: refundDoc.failureReason
    });
  } else if (rzpStatus === 'pending' && refundDoc.status === 'initiated') {
    refundDoc.status = 'processing';
  }

  await refundDoc.save();
  await syncBookingRefundSnapshot(refundDoc);

  if (prevStatus !== refundDoc.status && ['completed', 'failed'].includes(refundDoc.status)) {
    const isCompleted = refundDoc.status === 'completed';
    await sendNotification(refundDoc.customerId, {
      title: isCompleted ? 'Refund Credited to Bank / UPI ✅' : 'Refund Failed ⚠️',
      body: isCompleted
        ? `₹${refundDoc.amount} for ${refundDoc.bookingRef || 'your booking'} has been credited${bankRef ? ` (Ref: ${bankRef})` : ''}.`
        : `Your ₹${refundDoc.amount} refund failed: ${refundDoc.failureReason}. Our team is assisting.`,
      type: isCompleted ? 'refund_completed' : 'system_alert',
      data: { refundId: refundDoc._id, gatewayRefId: refundDoc.gatewayRefId, bankRef }
    }).catch(() => {});

    User.findById(refundDoc.customerId).select('name email').then((user) => {
      if (user?.email) {
        sendRefundStatusEmail({
          to: user.email,
          customerName: user.name,
          bookingRef: refundDoc.bookingRef,
          title: `${refundDoc.bookingModel} Booking`,
          amount: refundDoc.amount,
          refundMethod: refundDoc.refundMethod,
          status: refundDoc.status,
          refundId: refundDoc.gatewayRefId,
          bankRef,
          speed: speedProcessed,
          etaText: refundDoc.estimatedSettlementText
        }).catch(() => {});
      }
    }).catch(() => {});

    emitSocketRefundUpdate(refundDoc.customerId, {
      bookingModel: refundDoc.bookingModel,
      bookingId: refundDoc.bookingId,
      refund: refundDoc
    });
  }

  return refundDoc;
};

exports.handleRazorpayRefundWebhook = async (event, rzpRefundEntity) => {
  if (!rzpRefundEntity?.id) return { handled: false, reason: 'missing_refund_id' };

  const refundDoc = await Refund.findOne({ gatewayRefId: rzpRefundEntity.id });
  if (!refundDoc) {
    console.warn(`[WEBHOOK] Refund webhook ${event} for untracked rfnd_id: ${rzpRefundEntity.id}`);
    return { handled: false, reason: 'untracked_refund' };
  }

  await exports.applyGatewayRefundUpdate(refundDoc, rzpRefundEntity);
  return { handled: true, refundId: refundDoc._id, status: refundDoc.status };
};
