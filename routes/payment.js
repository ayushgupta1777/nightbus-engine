// ==================== routes/payment.js ====================
const express = require('express');
const router = express.Router();
const paymentController = require('../controllers/paymentController');
const { protect } = require('../middleware/auth');

router.post('/create-order', protect, paymentController.createOrder);
router.post('/verify', protect, paymentController.verifyPayment);
router.post('/webhook', paymentController.handleWebhook);

// Refund status, bank RRN/ARN sync & gateway readiness
router.get('/capabilities', paymentController.getGatewayCapabilities);
router.get('/refunds/my', protect, paymentController.getMyRefunds);
router.get('/refund/:refundId/status', protect, paymentController.getRefundStatus);
router.post('/refund/sync/:bookingType/:bookingId', protect, paymentController.syncBookingRefund);

module.exports = router;
