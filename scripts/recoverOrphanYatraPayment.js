// ==================== scripts/recoverOrphanYatraPayment.js ====================
// Recovers an already-captured Razorpay Yatra payment (where YatraBooking failed to save
// prior to the idProofType/compensating-refund fix) into a valid YatraBooking document
// so the customer sees the booking in My Bookings and can cancel & get the live Bank/UPI refund.
//
// Usage: node scripts/recoverOrphanYatraPayment.js <razorpay_payment_id> [packageId]

require('dotenv').config();
const mongoose = require('mongoose');
const Payment = require('../models/Payment');
const PaymentOrder = require('../models/PaymentOrder');
const YatraPackage = require('../models/YatraPackage');
const YatraBooking = require('../models/YatraBooking');
const User = require('../models/User');

async function run() {
  const paymentGatewayId = process.argv[2];
  const argPackageId = process.argv[3];

  if (!paymentGatewayId) {
    console.error('Usage: node scripts/recoverOrphanYatraPayment.js <razorpay_payment_id> [packageId]');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI);
  console.log('✅ Connected to MongoDB');

  const existing = await YatraBooking.findOne({ razorpayPaymentId: paymentGatewayId });
  if (existing) {
    console.log(`ℹ️ YatraBooking already exists for ${paymentGatewayId}:`, existing._id.toString(), `(${existing.bookingRef})`);
    await mongoose.disconnect();
    return;
  }

  const paymentDoc = await Payment.findOne({ gatewayId: paymentGatewayId });
  if (!paymentDoc) {
    console.error(`❌ Payment document not found for gatewayId: ${paymentGatewayId}`);
    process.exit(1);
  }

  const orderDoc = paymentDoc.orderId
    ? await PaymentOrder.findOne({ razorpayOrderId: paymentDoc.orderId })
    : null;

  const packageId = argPackageId || orderDoc?.bookingData?.packageId;
  let pkg = packageId ? await YatraPackage.findById(packageId) : null;
  if (!pkg) {
    pkg = await YatraPackage.findOne({ pricePerPerson: paymentDoc.amount, status: 'active' }).sort({ createdAt: -1 });
  }
  if (!pkg) {
    console.error('❌ Matching YatraPackage not found. Pass packageId explicitly as 2nd argument.');
    process.exit(1);
  }

  const customer = await User.findById(paymentDoc.userId).select('name phone email');
  const seatsRequested = Math.max(1, Math.round(paymentDoc.amount / Math.max(1, pkg.pricePerPerson)));
  const selectedSeats = Array.from({ length: seatsRequested }, (_, i) => `L${i + 1}`);
  const boardingOtp = Math.floor(100000 + Math.random() * 900000).toString();
  const confirmationMode = pkg.confirmationMode === 'manual' ? 'manual' : 'auto';
  const initialStatus = confirmationMode === 'manual' ? 'pending_approval' : 'confirmed';

  const booking = await YatraBooking.create({
    packageId: pkg._id,
    customerId: paymentDoc.userId,
    passengers: selectedSeats.map((seat, idx) => ({
      name: idx === 0 ? (customer?.name || 'Pilgrim') : `Pilgrim ${idx + 1}`,
      age: 28,
      gender: 'male',
      idProofType: 'aadhar',
      idProofNumber: 'XXXX-XXXX-9012',
      seatNumber: seat
    })),
    selectedSeats,
    seatsBooked: seatsRequested,
    pricePerPerson: pkg.pricePerPerson,
    totalAmount: paymentDoc.amount,
    mealPreference: 'veg',
    boardingOtp,
    confirmationMode,
    cancellationPolicyId: pkg.cancellationPolicyId || 'pol_pilgrim_easy',
    status: initialStatus,
    paymentStatus: 'paid',
    paymentMethod: 'razorpay',
    razorpayOrderId: paymentDoc.orderId,
    razorpayPaymentId: paymentDoc.gatewayId,
    paymentId: paymentDoc._id,
    transactionId: paymentDoc.gatewayId
  });

  await YatraPackage.findByIdAndUpdate(pkg._id, {
    $inc: { bookedSeats: seatsRequested, totalRevenue: paymentDoc.amount }
  });

  if (orderDoc && orderDoc.status !== 'completed') {
    orderDoc.status = 'completed';
    orderDoc.paymentId = paymentDoc.gatewayId;
    await orderDoc.save();
  }

  console.log('✅ RECOVERED YatraBooking successfully!');
  console.log({
    bookingId: booking._id.toString(),
    bookingRef: booking.bookingRef,
    packageTitle: pkg.title,
    customerId: paymentDoc.userId.toString(),
    customerName: customer?.name,
    status: booking.status,
    paymentMethod: booking.paymentMethod,
    razorpayPaymentId: booking.razorpayPaymentId,
    amount: booking.totalAmount
  });

  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('❌ Recovery failed:', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
