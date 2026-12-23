// ==================== server/services/autoCancelService.js ====================
const Segment = require('../models/Segment');
const Journey = require('../models/Journey');
const refundService = require('./refundService');
const { sendNotification } = require('../utils/notifications');

/**
 * AUTO-CANCEL SERVICE
 * Scans for 'requested' or 'pending_approval' segments older than 1 hour
 * and automatically cancels them, triggering a wallet refund.
 */
const autoCancelStaleBookings = async () => {
  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // 1. Find stale segments
    const staleSegments = await Segment.find({
      status: { $in: ['requested', 'pending_approval'] },
      createdAt: { $lt: oneHourAgo }
    }).populate('journeyId');

    if (staleSegments.length === 0) return;

    console.log(`[AUTO-CANCEL] Found ${staleSegments.length} stale segments to cancel`);

    for (const segment of staleSegments) {
      // 2. Mark segment as cancelled
      segment.status = 'cancelled';
      segment.rejectionReason = 'Auto-cancelled: Bus owner did not take action within 1 hour';
      segment.approvalStatus = 'rejected';
      await segment.save();

      // 3. Check if all segments in the journey are cancelled
      if (segment.journeyId) {
        const journey = await Journey.findById(segment.journeyId._id || segment.journeyId).populate('segments');
        if (journey) {
          const allCancelled = journey.segments.every(s => s.status === 'cancelled');

          if (allCancelled) {
            journey.status = 'cancelled';
            journey.cancellationReason = 'Owner did not take action';
            journey.cancellationDate = new Date();
            await journey.save();
          }

          // 4. Refund to original Bank/UPI (Razorpay) or Wallet
          const refundAmount = segment.totalAmount;
          let refundOutcome = null;
          if (refundAmount > 0) {
            try {
              refundOutcome = await refundService.processBookingRefund({
                customerId: segment.customerId,
                bookingModel: 'Journey',
                bookingId: journey._id,
                bookingRef: journey.bookingRef,
                title: `Bus ${segment.fromStop?.name || ''} Trip`,
                amount: refundAmount,
                reason: 'auto_cancelled',
                razorpayPaymentId: journey.razorpayPaymentId,
                razorpayOrderId: journey.razorpayOrderId,
                paymentId: journey.paymentId,
                notes: `Auto-refund for booking #${journey.bookingRef}: Owner did not respond`
              });
            } catch (refundErr) {
              console.error(`[AUTO-CANCEL] Refund failed for User ${segment.customerId}:`, refundErr.message);
            }
          }

          // 5. Notify customer
          const isGateway = refundOutcome?.refundMethod === 'razorpay_original_source';
          await sendNotification(segment.customerId, {
            title: 'Booking Auto-Cancelled ⚠️',
            body: `Your booking for ${segment.fromStop.name} was auto-cancelled as the owner didn't respond. ${
              refundAmount > 0
                ? (isGateway ? `Full ₹${refundAmount} refund initiated to your original Bank/UPI.` : `Full ₹${refundAmount} refund processed to your wallet.`)
                : ''
            }`,
            type: 'system_alert',
            data: {
              journeyId: journey._id,
              screen: 'BookingDetails',
              refundStatus: refundOutcome?.status || 'none'
            }
          }).catch(err => console.warn('⚠️ Notification failed:', err.message));
        }
      }
    }

    console.log('[AUTO-CANCEL] Process completed');
  } catch (error) {
    console.error('[AUTO-CANCEL ERROR]', error);
  }
};

exports.autoCancelStaleBookings = autoCancelStaleBookings;

/**
 * START THE AUTO-CANCEL JOB
 * Runs every 5 minutes
 */
exports.initAutoCancelJob = () => {
  console.log('[JOBS] Initializing Auto-Cancel background job (Every 5 mins)');

  // Run immediately on start
  autoCancelStaleBookings();

  // Schedule intervals
  setInterval(autoCancelStaleBookings, 5 * 60 * 1000);
};
