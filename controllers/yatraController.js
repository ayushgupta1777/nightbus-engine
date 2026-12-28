// ==================== controllers/yatraController.js ====================
const YatraPackage = require('../models/YatraPackage');
const YatraBooking = require('../models/YatraBooking');
const Payment = require('../models/Payment');
const PaymentOrder = require('../models/PaymentOrder');
const Bus = require('../models/Bus');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const walletController = require('./walletController');
const refundService = require('../services/refundService');
const { calculateRefundBreakdown } = require('../utils/cancellationPolicies');
const { sendNotification } = require('../utils/notifications');
const { sendYatraStatusEmail } = require('../utils/emailService');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

function normalizeIdProofType(rawType) {
  const val = String(rawType || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!val || val === 'aadhar' || val === 'aadhaar' || val === 'aadhaar_card' || val === 'aadhar_card') {
    return 'aadhar';
  }
  if (val === 'pan' || val === 'pan_card') return 'pan';
  if (val === 'passport') return 'passport';
  if (val === 'voter' || val === 'voter_id' || val === 'voterid') return 'voter_id';
  if (val === 'driving_license' || val === 'dl' || val === 'license') return 'driving_license';
  return 'aadhar';
}

// ============================================================
// OWNER APIS
// ============================================================

/**
 * POST /yatra/owner/packages/upload-images
 * Upload images for a yatra package
 */
exports.uploadYatraImages = async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: 'No files uploaded' });
    }

    const backupDir = path.join(__dirname, '../../../backups/yatra_images');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const filePaths = [];

    for (const file of req.files) {
      // file path in the local server uploads dir (Multer will save it there based on config in route)
      const localUrlPath = `/uploads/yatra/${file.filename}`;
      filePaths.push(localUrlPath);

      // Copy to backup dir
      const backupFilePath = path.join(backupDir, file.filename);
      fs.copyFileSync(file.path, backupFilePath);
    }

    res.status(200).json({ success: true, data: filePaths, message: 'Images uploaded and backed up successfully' });
  } catch (error) {
    console.error('Yatra image upload error:', error);
    res.status(500).json({ success: false, message: 'Server error during upload' });
  }
};

/**  
 * POST /yatra/owner/packages
 * Create a new Yatra package
 */
exports.createPackage = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const {
      busId, title, description, category, highlights,
      startDate, endDate, departurePoint, destinationCity, itinerary,
      inclusions, exclusions, pricePerPerson, upperPrice, deckFares,
      layoutPreset, coachType, seatConfiguration, totalSeats,
      contactPhone, images, pickupPoints, dropPoints,
      confirmationMode, cancellationPolicyId
    } = req.body;

    // Validate bus ownership
    const bus = await Bus.findOne({ _id: busId, ownerId });
    if (!bus) {
      return res.status(403).json({ success: false, message: 'Bus not found or not authorized' });
    }

    if (!title || !startDate || !endDate || !pricePerPerson || !totalSeats || !destinationCity) {
      return res.status(400).json({ success: false, message: 'Missing required fields' });
    }

    const parsedStart = new Date(startDate);
    const parsedEnd = new Date(endDate);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid start or end date format' });
    }
    if (parsedStart < startOfToday) {
      return res.status(400).json({ success: false, message: 'Start date cannot be in the past. Please choose today or an upcoming date.' });
    }
    if (parsedEnd <= parsedStart) {
      return res.status(400).json({ success: false, message: 'End date must be after start date' });
    }

    const pkg = new YatraPackage({
      ownerId,
      busId,
      title,
      description,
      category: category || 'religious',
      highlights: highlights || [],
      startDate,
      endDate,
      departurePoint,
      pickupPoints: pickupPoints || [],
      dropPoints: dropPoints || [],
      confirmationMode: confirmationMode === 'manual' ? 'manual' : 'auto',
      cancellationPolicyId: cancellationPolicyId || 'pol_pilgrim_easy',
      itinerary: itinerary || [],
      inclusions: inclusions || [],
      exclusions: exclusions || [],
      pricePerPerson,
      upperPrice: upperPrice !== undefined ? Number(upperPrice) : undefined,
      deckFares: deckFares || undefined,
      layoutPreset: layoutPreset || undefined,
      coachType: coachType || undefined,
      seatConfiguration: Array.isArray(seatConfiguration) ? seatConfiguration : [],
      totalSeats,
      destinationCity,
      contactPhone,
      images: images || [],
      status: req.body.status || 'draft'
    });

    await pkg.save();
    res.status(201).json({ success: true, data: pkg });
  } catch (error) {
    console.error('Create Yatra package error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/owner/packages
 * List all packages belonging to the owner
 */
exports.getOwnerPackages = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const packages = await YatraPackage.find({ ownerId })
      .populate('busId', 'busNumber busType')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: packages });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/packages/:id
 * Update a package (only if draft or active)
 */
exports.updatePackage = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const pkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    if (['completed', 'cancelled'].includes(pkg.status)) {
      return res.status(400).json({ success: false, message: 'Cannot edit a completed or cancelled package' });
    }

    const allowed = [
      'busId', 'title', 'description', 'highlights', 'startDate', 'endDate',
      'departurePoint', 'pickupPoints', 'dropPoints', 'destinationCity', 'itinerary', 'inclusions', 'exclusions',
      'pricePerPerson', 'totalSeats', 'contactPhone', 'images', 'status', 'category',
      'confirmationMode', 'cancellationPolicyId'
    ];

    allowed.forEach(field => {
      if (req.body[field] !== undefined) {
        pkg[field] = req.body[field];
      }
    });

    await pkg.save();
    res.json({ success: true, data: pkg });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/packages/:id/complete
 * Complete a Yatra and credit the owner's wallet
 */
exports.completeYatra = async (req, res) => {
  try {
    const ownerId = req.user.id;

    // 1. Atomic Status Update to prevent double-completion payouts
    const pkg = await YatraPackage.findOneAndUpdate(
      {
        _id: req.params.id,
        ownerId,
        status: { $in: ['active', 'full', 'in_progress'] }
      },
      { status: 'completed' },
      { new: true }
    );

    if (!pkg) {
      // Check why it failed
      const checkPkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
      if (!checkPkg) return res.status(404).json({ success: false, message: 'Package not found' });
      return res.status(400).json({ success: false, message: `Cannot complete a ${checkPkg.status} package (may already be completed).` });
    }

    // Find all valid bookings
    const bookings = await YatraBooking.find({
      packageId: pkg._id,
      status: 'confirmed',
      paymentStatus: 'paid'
    });

    let totalRevenue = 0;
    bookings.forEach(b => { totalRevenue += b.totalAmount; });

    if (bookings.length > 0) {
      await YatraBooking.updateMany(
        { _id: { $in: bookings.map((b) => b._id) } },
        { $set: { status: 'completed' } }
      );
    }

    // Platform Commission (10%)
    const commissionRate = 0.10;
    const platformFee = totalRevenue * commissionRate;
    const ownerPayout = totalRevenue - platformFee;

    // Credit Owner Wallet with dual schema support (yatra_payout with money_added fallback)
    if (ownerPayout > 0) {
      try {
        await Wallet.atomicCredit(ownerId, ownerPayout, {
          transactionId: `YTR_PAYOUT_${pkg._id.toString().slice(-8)}`,
          source: 'yatra_payout',
          description: `Payout for completed Yatra: ${pkg.title} (Revenue: ₹${totalRevenue}, Commission: ₹${platformFee})`
        });
      } catch (walletErr) {
        console.warn('Initial yatra_payout rejected by enum, falling back to money_added:', walletErr.message);
        try {
          await Wallet.atomicCredit(ownerId, ownerPayout, {
            transactionId: `YTR_PAYOUT_${pkg._id.toString().slice(-8)}`,
            source: 'money_added',
            description: `Yatra Tour Completed: ${pkg.title} (Gross: ₹${totalRevenue}, Commission: ₹${platformFee}, Net: ₹${ownerPayout})`
          });
        } catch (fbErr) {
          console.error(`CRITICAL: Wallet payout failed for completed Yatra ${pkg._id}:`, fbErr.message);
          return res.status(500).json({ success: false, message: 'Wallet payout failed: ' + fbErr.message });
        }
      }
    }

    res.json({
      success: true,
      message: 'Yatra completed successfully. Earnings credited to wallet.',
      data: {
        totalRevenue,
        platformFee,
        ownerPayout
      }
    });
  } catch (error) {
    console.error('Yatra complete error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/packages/:id/start
 * Bus Owner starts the Yatra tour journey
 */
exports.startTour = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const pkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    pkg.status = 'in_progress';
    if (!pkg.currentLocation) {
      pkg.currentLocation = {
        latitude: 22.7196,
        longitude: 75.8577,
        currentCity: pkg.departurePoint?.city || 'Indore',
        nextStop: pkg.destinationCity || 'Holy Shrines',
        eta: '45 mins',
        speed: 55,
        lastUpdated: new Date()
      };
    }
    await pkg.save();

    res.json({
      success: true,
      message: 'Yatra tour journey has commenced! Live tracking & pilgrim updates are active.',
      data: pkg
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /yatra/owner/packages/:id/board
 * Verify passenger boarding via OTP or QR code
 */
exports.verifyBoarding = async (req, res) => {
  try {
    const { id } = req.params;
    const { bookingId, otp, pnr } = req.body;
    const mongoose = require('mongoose');

    let query = {};
    if (id && id !== 'any' && mongoose.Types.ObjectId.isValid(id)) {
      query.packageId = id;
    }

    if (bookingId && mongoose.Types.ObjectId.isValid(bookingId)) {
      query._id = bookingId;
    } else if (otp) {
      query.boardingOtp = otp.toString().trim();
    } else if (pnr) {
      const cleanPnr = pnr.toString().replace(/^(YT|YTR)/i, '').trim();
      const orClauses = [
        { boardingOtp: pnr.toString().trim() },
        { transactionId: { $regex: cleanPnr, $options: 'i' } }
      ];
      if (mongoose.Types.ObjectId.isValid(cleanPnr)) {
        orClauses.push({ _id: cleanPnr });
      }
      query.$or = orClauses;
    }

    const booking = await YatraBooking.findOne(query)
      .populate('customerId', 'name phone')
      .populate('packageId', 'title departurePoint destinationCity busId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'No matching pilgrim booking found with provided OTP / PNR.' });
    }

    if (['cancelled', 'rejected'].includes(booking.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot board a ${booking.status} Yatra booking.`
      });
    }
    if (['pending', 'pending_approval'].includes(booking.status)) {
      return res.status(400).json({
        success: false,
        message: 'Booking is still awaiting Bus Owner approval and cannot board yet.'
      });
    }
    if (booking.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'This Yatra booking is already completed.'
      });
    }

    const verifierId = req.userId || req.user?._id || req.user?.id || null;
    const verifier = verifierId ? await User.findById(verifierId).select('name role staffRole').lean() : null;
    const verifierName = verifier?.name || req.user?.name || 'Crew Member';
    const verifierRole = verifier?.staffRole || verifier?.role || req.user?.role || 'staff';
    const verifyMethod = req.body.method || (otp ? 'otp' : 'qr_scan');

    if (!booking.exitOtp) {
      booking.exitOtp = Math.floor(100000 + Math.random() * 900000).toString();
    }

    booking.isBoarded = true;
    booking.boardedAt = new Date();
    booking.boardedBy = {
      staffId: verifier?._id || verifierId || undefined,
      staffName: verifierName,
      staffRole: verifierRole,
      method: ['qr_scan', 'otp', 'manual', 'manifest'].includes(verifyMethod) ? verifyMethod : 'otp'
    };
    await booking.save();

    res.json({
      success: true,
      message: `Pilgrim boarding verified by ${verifierName} (${verifierRole})!`,
      data: {
        bookingId: booking._id,
        pnr: `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
        packageTitle: booking.packageId?.title || 'Yatra Tour',
        pilgrims: booking.passengers,
        seatsBooked: booking.seatsBooked,
        customerName: booking.customerId?.name || booking.passengers?.[0]?.name,
        mealPreference: booking.mealPreference,
        boardedAt: booking.boardedAt,
        exitOtp: booking.exitOtp,
        boardedBy: booking.boardedBy
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /yatra/owner/packages/:id/drop
 * Verify Yatra pilgrim drop/exit via Exit OTP or PNR
 */
exports.verifyDrop = async (req, res) => {
  try {
    const { id } = req.params;
    const { bookingId, otp, pnr } = req.body;
    const mongoose = require('mongoose');

    const query = {};
    if (id && id !== 'any' && mongoose.Types.ObjectId.isValid(id)) {
      query.packageId = id;
    }

    if (bookingId && mongoose.Types.ObjectId.isValid(bookingId)) {
      query._id = bookingId;
    } else if (pnr) {
      const cleanPnr = pnr.toString().replace(/^(YT|YTR)/i, '').trim();
      const orClauses = [{ exitOtp: otp?.toString().trim() || cleanPnr }];
      if (mongoose.Types.ObjectId.isValid(cleanPnr)) {
        orClauses.push({ _id: cleanPnr });
      } else if (cleanPnr.length === 6) {
        orClauses.push({
          $expr: {
            $eq: [{ $toLower: { $substrCP: [{ $toString: '$_id' }, 18, 6] } }, cleanPnr.toLowerCase()]
          }
        });
      }
      query.$or = orClauses;
    } else if (otp) {
      query.exitOtp = otp.toString().trim();
    }

    const booking = await YatraBooking.findOne(query)
      .populate('customerId', 'name phone')
      .populate('packageId', 'title departurePoint destinationCity busId');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'No matching pilgrim booking found for drop verification.' });
    }
    if (!booking.isBoarded) {
      return res.status(400).json({ success: false, message: 'Pilgrim must be boarded before verifying exit/drop.' });
    }
    if (otp && booking.exitOtp && String(otp).trim() !== String(booking.exitOtp).trim() && req.body.method !== 'manifest') {
      return res.status(400).json({ success: false, message: 'Invalid Exit OTP for Yatra drop-off.' });
    }

    const verifierId = req.userId || req.user?._id || req.user?.id || null;
    const verifier = verifierId ? await User.findById(verifierId).select('name role staffRole').lean() : null;
    const verifierName = verifier?.name || req.user?.name || 'Crew Member';
    const verifierRole = verifier?.staffRole || verifier?.role || req.user?.role || 'staff';

    booking.isDropped = true;
    booking.droppedAt = new Date();
    booking.droppedBy = {
      staffId: verifier?._id || verifierId || undefined,
      staffName: verifierName,
      staffRole: verifierRole,
      method: req.body.method || 'otp'
    };
    await booking.save();

    res.json({
      success: true,
      message: `Pilgrim drop/exit verified by ${verifierName}!`,
      data: {
        bookingId: booking._id,
        pnr: `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
        packageTitle: booking.packageId?.title || 'Yatra Tour',
        customerName: booking.customerId?.name || booking.passengers?.[0]?.name,
        droppedAt: booking.droppedAt,
        droppedBy: booking.droppedBy
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/packages/:id/location
 * Update live location and GPS telemetry for Yatra bus
 */
exports.updateLocation = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const { id } = req.params;
    const { latitude, longitude, currentCity, nextStop, eta, speed, announcement } = req.body;

    const pkg = await YatraPackage.findOne({ _id: id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    if (!pkg.currentLocation) pkg.currentLocation = {};
    if (latitude !== undefined) pkg.currentLocation.latitude = latitude;
    if (longitude !== undefined) pkg.currentLocation.longitude = longitude;
    if (currentCity) pkg.currentLocation.currentCity = currentCity;
    if (nextStop) pkg.currentLocation.nextStop = nextStop;
    if (eta) pkg.currentLocation.eta = eta;
    if (speed !== undefined) pkg.currentLocation.speed = speed;
    pkg.currentLocation.lastUpdated = new Date();

    if (announcement && announcement.trim()) {
      pkg.announcements.push({
        message: announcement.trim(),
        senderName: req.user?.name || 'Tour Captain',
        createdAt: new Date()
      });
    }

    await pkg.save();
    res.json({ success: true, message: 'Live tour tracking updated', data: pkg.currentLocation });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /yatra/owner/packages/:id/announcement
 * Broadcast announcement to all pilgrims on tour
 */
exports.postAnnouncement = async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Message is required' });
    }

    const pkg = await YatraPackage.findById(id);
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    pkg.announcements.push({
      message: message.trim(),
      senderName: req.user?.name || (req.user?.role === 'owner' ? 'Tour Organizer' : 'Tour Captain'),
      createdAt: new Date()
    });

    await pkg.save();
    res.json({ success: true, message: 'Announcement posted to pilgrims', data: pkg.announcements });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/packages/:id/cancel
 * Owner cancels a Yatra, automatically refunding all customers
 */
exports.cancelYatraByOwner = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const pkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    if (pkg.status === 'completed' || pkg.status === 'cancelled') {
      return res.status(400).json({ success: false, message: `Package is already ${pkg.status}` });
    }

    // Find all paid bookings (both confirmed and pending_approval)
    const bookings = await YatraBooking.find({
      packageId: pkg._id,
      status: { $in: ['confirmed', 'pending_approval'] },
      paymentStatus: 'paid'
    });

    let refundedCount = 0;
    let totalRefunded = 0;

    // Mass Refund
    for (const booking of bookings) {
      try {
        const refundOutcome = await refundService.processBookingRefund({
          customerId: booking.customerId,
          bookingModel: 'YatraBooking',
          bookingId: booking._id,
          bookingRef: booking.bookingRef || `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
          title: pkg.title,
          amount: booking.totalAmount,
          reason: 'owner_cancelled',
          razorpayPaymentId: booking.razorpayPaymentId,
          razorpayOrderId: booking.razorpayOrderId,
          paymentId: booking.paymentId,
          notes: req.body.reason || 'Cancelled by organizer'
        });

        booking.status = 'cancelled';
        booking.paymentStatus = refundOutcome.success ? 'refunded' : booking.paymentStatus;
        booking.cancellationDate = new Date();
        booking.cancellationReason = req.body.reason || 'Cancelled by organizer';
        booking.refundAmount = booking.totalAmount;
        booking.refundPercent = 100;
        booking.cancellationFee = 0;
        booking.refundStatus = refundOutcome.status || 'initiated';
        booking.refundMethod = refundOutcome.refundMethod;
        booking.razorpayRefundId = refundOutcome.gatewayRefId;
        booking.bankReferenceNumber = refundOutcome.bankTransactionId;
        await booking.save();

        refundedCount++;
        totalRefunded += booking.totalAmount;
      } catch (err) {
        console.error(`Failed to refund booking ${booking._id}:`, err.message);
      }
    }

    pkg.status = 'cancelled';
    pkg.bookedSeats = 0; // release all seats
    await pkg.save();

    res.json({
      success: true,
      message: `Yatra cancelled successfully. Refunded ${refundedCount} bookings (Total: ₹${totalRefunded}).`,
      data: pkg
    });
  } catch (error) {
    console.error('Yatra cancel error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /yatra/owner/packages/:id
 * Delete only draft packages
 */
exports.deletePackage = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const pkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    if (pkg.status !== 'draft') {
      return res.status(400).json({ success: false, message: 'Only draft packages can be deleted. Cancel it first.' });
    }

    await YatraPackage.findByIdAndDelete(pkg._id);
    res.json({ success: true, message: 'Package deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/owner/packages/:id/bookings
 * See all bookings for a specific package
 */
exports.getPackageBookings = async (req, res) => {
  try {
    const ownerId = req.user.id;
    const pkg = await YatraPackage.findOne({ _id: req.params.id, ownerId });
    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    const bookings = await YatraBooking.find({ packageId: pkg._id })
      .populate('customerId', 'name phone email')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/owner/bookings
 * Fetch all Yatra bookings across all packages owned by this operator (for Approval Queue & management)
 */
exports.getOwnerAllBookings = async (req, res) => {
  try {
    const ownerId = req.user._id || req.user.id;
    const ownerPackages = await YatraPackage.find({ ownerId }).select('_id title confirmationMode cancellationPolicyId startDate departurePoint');
    const pkgIds = ownerPackages.map(p => p._id);

    if (pkgIds.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const filter = { packageId: { $in: pkgIds } };
    if (req.query.status) {
      filter.status = req.query.status;
    }

    const bookings = await YatraBooking.find(filter)
      .populate('packageId', 'title startDate endDate departurePoint destinationCity pricePerPerson confirmationMode cancellationPolicyId status')
      .populate('customerId', 'name phone email')
      .sort({ createdAt: -1 });

    res.json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/owner/bookings/:id/decision
 * Owner approves or rejects a pending_approval Yatra booking (with automatic 100% refund on rejection)
 */
exports.decideBookingApproval = async (req, res) => {
  try {
    const ownerId = (req.user._id || req.user.id).toString();
    const { decision, reason } = req.body;

    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'decision must be "approve" or "reject"' });
    }

    const booking = await YatraBooking.findById(req.params.id).populate('packageId');
    if (!booking || !booking.packageId) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    const pkg = booking.packageId;
    if (String(pkg.ownerId) !== ownerId) {
      return res.status(403).json({ success: false, message: 'Not authorized to decide this booking' });
    }

    if (booking.status !== 'pending_approval') {
      return res.status(400).json({
        success: false,
        message: `Booking is already ${booking.status}`
      });
    }

    if (decision === 'approve') {
      booking.status = 'confirmed';
      booking.approvedAt = new Date();
      await booking.save();

      try {
        await sendNotification(booking.customerId, {
          title: 'Yatra Booking Approved',
          body: `Your booking for ${pkg.title} has been approved! Boarding OTP: ${booking.boardingOtp}`,
          type: 'yatra_approval',
          referenceId: booking._id,
          referenceType: 'system',
          data: { bookingId: booking._id.toString(), packageId: pkg._id.toString(), status: 'confirmed' }
        });
        const customerUser = await User.findById(booking.customerId).select('name email').lean();
        if (customerUser?.email) {
          sendYatraStatusEmail({
            to: customerUser.email,
            customerName: customerUser.name || booking.passengers?.[0]?.name || 'Pilgrim',
            bookingRef: booking.bookingRef || `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
            title: pkg.title,
            status: 'approved',
            boardingOtp: booking.boardingOtp,
            amount: booking.totalAmount,
            seatsBooked: booking.seatsBooked,
            startDate: pkg.startDate
          }).catch(() => {});
        }
      } catch (notifErr) {
        console.warn('Approval notification warning:', notifErr.message);
      }

      return res.json({
        success: true,
        message: 'Booking approved and confirmed.',
        data: booking
      });
    }

    // Reject -> 100% Automatic Refund first
    let refundAmount = 0;
    let refundOutcome = null;
    if (booking.paymentStatus === 'paid' && booking.totalAmount > 0) {
      refundAmount = booking.totalAmount;
      refundOutcome = await refundService.processBookingRefund({
        customerId: booking.customerId,
        bookingModel: 'YatraBooking',
        bookingId: booking._id,
        bookingRef: booking.bookingRef || `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
        title: pkg.title,
        amount: refundAmount,
        reason: 'owner_rejected',
        razorpayPaymentId: booking.razorpayPaymentId,
        razorpayOrderId: booking.razorpayOrderId,
        paymentId: booking.paymentId,
        notes: reason || 'Rejected by Bus Owner'
      });
      if (refundOutcome.success) {
        booking.paymentStatus = 'refunded';
      }
      booking.refundStatus = refundOutcome.status;
      booking.refundMethod = refundOutcome.refundMethod;
      booking.razorpayRefundId = refundOutcome.gatewayRefId;
      booking.bankReferenceNumber = refundOutcome.bankTransactionId;
    }

    booking.status = 'rejected';
    booking.rejectedAt = new Date();
    booking.rejectionReason = reason || 'Rejected by Bus Owner';
    booking.refundAmount = refundAmount;
    booking.refundPercent = refundAmount > 0 ? 100 : 0;
    booking.cancellationFee = 0;
    await booking.save();

    // Release seats and deduct revenue from package
    const pkgDoc = await YatraPackage.findById(pkg._id);
    if (pkgDoc) {
      pkgDoc.bookedSeats = Math.max(0, (pkgDoc.bookedSeats || 0) - (booking.seatsBooked || 0));
      pkgDoc.totalRevenue = Math.max(0, (pkgDoc.totalRevenue || 0) - (booking.totalAmount || 0));
      if (pkgDoc.status === 'full' && pkgDoc.bookedSeats < pkgDoc.totalSeats) {
        pkgDoc.status = 'active';
      }
      await pkgDoc.save();
    }

    const isGatewayRefund = refundOutcome?.refundMethod === 'razorpay_original_source';
    try {
      await sendNotification(booking.customerId, {
        title: 'Yatra Booking Declined — Full Refund Issued',
        body: refundAmount > 0
          ? (isGatewayRefund
              ? `Your request for ${pkg.title} was declined. ₹${refundAmount} (100%) refund initiated to your original Bank/UPI (${refundOutcome?.estimatedSettlementText || '5-7 business days'}).`
              : `Your request for ${pkg.title} was declined. ₹${refundAmount} has been refunded 100% to your wallet.`)
          : `Your request for ${pkg.title} was declined by the operator.`,
        type: 'yatra_approval',
        referenceId: booking._id,
        referenceType: 'system',
        data: {
          bookingId: booking._id.toString(),
          packageId: pkg._id.toString(),
          status: 'rejected',
          refundAmount,
          refundStatus: refundOutcome?.status || 'none',
          razorpayRefundId: refundOutcome?.gatewayRefId || null
        }
      });
    } catch (notifErr) {
      console.warn('Rejection notification warning:', notifErr.message);
    }

    return res.json({
      success: true,
      refundAmount,
      refundStatus: refundOutcome?.status || 'none',
      refundMethod: refundOutcome?.refundMethod || null,
      razorpayRefundId: refundOutcome?.gatewayRefId || null,
      estimatedSettlementText: refundOutcome?.estimatedSettlementText || null,
      refund: refundOutcome?.refund || null,
      message: refundAmount > 0
        ? (isGatewayRefund
            ? `Booking rejected. ₹${refundAmount} refund initiated to customer Bank/UPI (${refundOutcome?.gatewayRefId}).`
            : `Booking rejected. 100% refund (₹${refundAmount}) credited to customer wallet.`)
        : 'Booking rejected and seats released.',
      data: booking
    });
  } catch (error) {
    console.error('Owner booking decision error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// CUSTOMER APIS
// ============================================================

/**
 * GET /yatra/packages
 * Browse all active Yatra packages
 */
exports.listPackages = async (req, res) => {
  try {
    const { category, city } = req.query;

    const query = {
      status: 'active',
      startDate: { $gte: new Date() }
    };

    if (category) {
      query.category = category;
    }

    if (city) {
      query['departurePoint.city'] = { $regex: city, $options: 'i' };
    }

    const packages = await YatraPackage.find(query)
      .populate('busId', 'busNumber busType amenities')
      .populate('ownerId', 'name phone')
      .sort({ startDate: 1 });

    res.json({ success: true, data: packages });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/packages/:id
 * Full details of a single Yatra package
 */
exports.getPackageDetails = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Package not found' });
    }
    const pkg = await YatraPackage.findById(req.params.id)
      .populate('busId', 'busNumber busType amenities totalSeats')
      .populate('ownerId', 'name phone');

    if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

    res.json({ success: true, data: pkg });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /yatra/book
 * Customer books seats in a Yatra (Hardened for Concurrency)
 */
exports.bookPackage = async (req, res) => {
  try {
    const customerId = req.user._id || req.user.id || req.userId;
    const {
      packageId, passengers, mealPreference, specialRequests,
      paymentMethod, idempotencyKey, selectedSeats: rawSelectedSeats
    } = req.body;

    if (!packageId || !passengers || passengers.length === 0) {
      return res.status(400).json({ success: false, message: 'packageId and passengers are required' });
    }

    // 1. Idempotency Check (Double-Tap & Razorpay Retry Prevention)
    if (idempotencyKey) {
      const existingBooking = await YatraBooking.findOne({ idempotencyKey, customerId });
      if (existingBooking) {
        return res.json({ success: true, message: 'Booking already processed', data: existingBooking });
      }
    }
    if (req.body.razorpay_payment_id) {
      const existingPaidBooking = await YatraBooking.findOne({ razorpayPaymentId: req.body.razorpay_payment_id });
      if (existingPaidBooking) {
        return res.json({ success: true, message: 'Booking already processed', data: existingPaidBooking });
      }
    }

    const seatsRequested = passengers.length;
    const selectedSeats = Array.isArray(rawSelectedSeats)
      ? rawSelectedSeats.map(s => String(s).trim()).filter(Boolean)
      : passengers.map(p => p?.seatNumber ? String(p.seatNumber).trim() : null).filter(Boolean);

    // Normalize passenger fields to guarantee Mongoose schema match (e.g. 'Aadhaar' -> 'aadhar')
    const normalizedPassengers = passengers.map((p, idx) => {
      const rawGender = String(p?.gender || 'male').trim().toLowerCase();
      return {
        name: String(p?.name || 'Pilgrim').trim(),
        age: Math.max(1, Number(p?.age) || 25),
        gender: ['male', 'female', 'other'].includes(rawGender) ? rawGender : 'male',
        idProofType: normalizeIdProofType(p?.idProofType),
        idProofNumber: p?.idProofNumber || p?.idNumber || undefined,
        seatNumber: p?.seatNumber || selectedSeats[idx] || undefined
      };
    });

    // 2. ATOMIC SEAT RESERVATION (Race Condition Fix)
    // Find active package with enough seats and atomically increment bookedSeats
    const pkg = await YatraPackage.findOneAndUpdate(
      {
        _id: packageId,
        status: 'active',
        startDate: { $gte: new Date() },
        $expr: { $gte: [{ $subtract: ["$totalSeats", "$bookedSeats"] }, seatsRequested] }
      },
      {
        $inc: { bookedSeats: seatsRequested }
      },
      { new: true } // Return updated doc
    );

    if (!pkg) {
      // Check WHY it failed
      const checkPkg = await YatraPackage.findById(packageId);
      if (!checkPkg) return res.status(404).json({ success: false, message: 'Package not found' });
      if (checkPkg.status !== 'active') return res.status(400).json({ success: false, message: `Package is ${checkPkg.status}` });
      if (checkPkg.startDate < new Date()) return res.status(400).json({ success: false, message: 'Yatra has already departed' });

      return res.status(400).json({
        success: false,
        message: 'Sorry, not enough seats available. Someone else just booked them!'
      });
    }

    // Check specific berth/seat collisions if selectedSeats were provided
    if (selectedSeats.length > 0) {
      const conflictingBooking = await YatraBooking.findOne({
        packageId: pkg._id,
        status: { $in: ['pending', 'pending_approval', 'confirmed'] },
        selectedSeats: { $in: selectedSeats }
      }).select('selectedSeats');

      if (conflictingBooking) {
        await YatraPackage.findByIdAndUpdate(pkg._id, {
          $inc: { bookedSeats: -seatsRequested }
        });
        const conflicts = selectedSeats.filter(s => (conflictingBooking.selectedSeats || []).includes(s));
        return res.status(400).json({
          success: false,
          message: `Seat(s) ${conflicts.join(', ')} already booked by another pilgrim. Please choose other berths.`
        });
      }
    }

    const customSeatMap = Array.isArray(pkg.seatConfiguration) && pkg.seatConfiguration.length > 0
      ? new Map(pkg.seatConfiguration.map((s) => [s.seatNumber || s.number, Number(s.price || pkg.pricePerPerson)]))
      : null;
    const totalAmount =
      customSeatMap && selectedSeats.length > 0
        ? selectedSeats.reduce((sum, code) => sum + (customSeatMap.get(code) ?? (String(code).startsWith('U') && pkg.upperPrice ? Number(pkg.upperPrice) : pkg.pricePerPerson)), 0)
        : pkg.pricePerPerson * seatsRequested;
    const boardingOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const confirmationMode = pkg.confirmationMode === 'manual' ? 'manual' : 'auto';
    const initialStatus = confirmationMode === 'manual' ? 'pending_approval' : 'confirmed';

    // 3. Create Booking Record
    const normalizedPaymentMethod = ['card', 'upi', 'razorpay', 'online'].includes(paymentMethod)
      ? 'razorpay'
      : (paymentMethod === 'cash' ? 'cash' : 'wallet');

    const booking = new YatraBooking({
      packageId,
      customerId,
      passengers: normalizedPassengers,
      selectedSeats,
      seatsBooked: seatsRequested,
      pricePerPerson: pkg.pricePerPerson,
      totalAmount,
      mealPreference: mealPreference || 'veg',
      specialRequests,
      boardingOtp,
      confirmationMode,
      cancellationPolicyId: pkg.cancellationPolicyId || 'pol_pilgrim_easy',
      status: initialStatus,
      paymentStatus: 'pending',
      paymentMethod: normalizedPaymentMethod,
      idempotencyKey
    });

    // 4. Validate schema BEFORE touching money, then process payment with full compensating refund safety
    let walletCredited = false;
    let walletDebited = false;
    let capturedRzpPaymentId = null;

    try {
      await booking.validate();

      if (['card', 'upi', 'razorpay', 'online'].includes(paymentMethod)) {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
          throw new Error('Missing Razorpay order or signature details');
        }

        const crypto = require('crypto');
        const body = razorpay_order_id + '|' + razorpay_payment_id;
        const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
          .update(body.toString())
          .digest('hex');

        if (expectedSignature !== razorpay_signature) {
          throw new Error('Invalid payment signature from Razorpay');
        }

        capturedRzpPaymentId = razorpay_payment_id;
        booking.razorpayOrderId = razorpay_order_id;
        booking.razorpayPaymentId = razorpay_payment_id;

        const paymentDoc = await Payment.create({
          userId: customerId,
          amount: totalAmount,
          method: paymentMethod === 'upi' ? 'upi' : 'card',
          gateway: 'razorpay',
          status: 'captured',
          gatewayId: razorpay_payment_id,
          orderId: razorpay_order_id
        });
        booking.paymentId = paymentDoc._id;

        await Wallet.atomicCredit(customerId, totalAmount, {
          transactionId: `YTR_DEP_${booking._id.toString()}`,
          source: 'money_added',
          description: `Online Payment Deposit (via Razorpay ${razorpay_payment_id})`
        });
        walletCredited = true;

        await PaymentOrder.findOneAndUpdate(
          { razorpayOrderId: razorpay_order_id },
          { status: 'completed', paymentId: razorpay_payment_id }
        ).catch(() => {});
      }

      // Deduct from wallet
      await walletController.deductMoney(customerId, totalAmount, {
        purpose: 'yatra_booking',
        bookingId: booking._id.toString(),
        description: `Yatra booking: ${pkg.title} (${seatsRequested} seat${seatsRequested > 1 ? 's' : ''})`
      });
      walletDebited = true;

      booking.paymentStatus = 'paid';
      booking.transactionId = booking.razorpayPaymentId || `YTR_${booking._id.toString().slice(-8).toUpperCase()}`;
      await booking.save();

      // Update package revenue (seat is already incremented)
      await YatraPackage.findByIdAndUpdate(pkg._id, {
        $inc: { totalRevenue: totalAmount }
      });

      // Notify customer + owner non-blockingly
      try {
        await sendNotification(customerId, {
          title: initialStatus === 'pending_approval' ? 'Yatra Request Sent' : 'Yatra Booking Confirmed',
          body: initialStatus === 'pending_approval'
            ? `Your booking for ${pkg.title} (${seatsRequested} seat(s)) is awaiting owner approval.`
            : `Confirmed ${seatsRequested} seat(s) for ${pkg.title}. Boarding OTP: ${boardingOtp}`,
          type: 'yatra_booking',
          referenceId: booking._id,
          referenceType: 'system',
          data: { bookingId: booking._id.toString(), packageId: pkg._id.toString(), status: initialStatus }
        });
        const customerUser = await User.findById(customerId).select('name email').lean();
        if (customerUser?.email) {
          sendYatraStatusEmail({
            to: customerUser.email,
            customerName: customerUser.name || normalizedPassengers?.[0]?.name || 'Pilgrim',
            bookingRef: booking.bookingRef || `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
            title: pkg.title,
            status: initialStatus,
            boardingOtp,
            amount: totalAmount,
            seatsBooked: seatsRequested,
            startDate: pkg.startDate
          }).catch(() => {});
        }
        if (pkg.ownerId) {
          await sendNotification(pkg.ownerId, {
            title: initialStatus === 'pending_approval' ? 'New Yatra Approval Request' : 'New Yatra Booking',
            body: `${seatsRequested} seat(s) booked for ${pkg.title} (₹${totalAmount}).`,
            type: 'yatra_booking',
            referenceId: booking._id,
            referenceType: 'system',
            data: { bookingId: booking._id.toString(), packageId: pkg._id.toString(), status: initialStatus }
          });
        }
      } catch (notifErr) {
        console.warn('Yatra booking notification warning:', notifErr.message);
      }

      res.status(201).json({ success: true, data: booking });

    } catch (payErr) {
      // 5. ROLLBACK seats AND reverse any money debited before failure
      console.warn(`Payment/save failed for booking ${booking._id}, rolling back seats & money:`, payErr.message);
      await YatraPackage.findByIdAndUpdate(pkg._id, {
        $inc: { bookedSeats: -seatsRequested }
      }).catch(() => {});

      let compensatingRefundNote = '';
      try {
        if (walletDebited && !walletCredited) {
          await Wallet.atomicRefund(customerId, totalAmount, {
            transactionId: `YTR_REV_${booking._id.toString().slice(-8)}_${Date.now().toString().slice(-4)}`,
            reason: `Rollback for failed booking save: ${payErr.message}`,
            description: `Auto-refund to wallet after booking error (${pkg.title})`
          });
          compensatingRefundNote = ' Amount automatically returned to your wallet.';
        } else if (capturedRzpPaymentId) {
          const rzpRes = await refundService.processBookingRefund({
            customerId,
            bookingModel: 'YatraBooking',
            bookingId: booking._id,
            bookingRef: `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
            title: pkg.title,
            amount: totalAmount,
            reason: 'payment_failed',
            razorpayPaymentId: capturedRzpPaymentId,
            razorpayOrderId: booking.razorpayOrderId,
            paymentId: booking.paymentId,
            notes: `Automatic refund: Yatra booking save failed (${payErr.message})`
          });
          if (rzpRes?.success) {
            compensatingRefundNote = ` Automatic refund (${rzpRes.gatewayRefId}) initiated to your Bank/UPI.`;
          }
        }
      } catch (compErr) {
        console.error('❌ [COMPENSATING REFUND ERROR]:', compErr.message);
      }

      return res.status(400).json({
        success: false,
        message: `Booking failed: ${payErr.message}${compensatingRefundNote}`
      });
    }

  } catch (error) {
    console.error('Yatra booking error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/my-bookings
 * Customer's own Yatra bookings & tickets
 */
exports.getMyBookings = async (req, res) => {
  try {
    const Journey = require('../models/Journey');
    const mongoose = require('mongoose');

    // Robustly extract userId — always cast to ObjectId to avoid string vs ObjectId mismatch
    const rawId = req.user?._id || req.user?.id || req.userId;
    if (!rawId) {
      return res.json({ success: true, data: [] });
    }

    let userObjectId;
    try {
      userObjectId = new mongoose.Types.ObjectId(rawId.toString());
    } catch (e) {
      console.error('❌ Invalid userId format:', rawId);
      return res.json({ success: true, data: [] });
    }

    console.log(`📋 getMyBookings called for user: ${userObjectId}`);

    // 1. Fetch YatraPackage bookings — search by both ObjectId forms to be safe
    const yatraBookings = await YatraBooking.find({
      customerId: userObjectId
    })
      .populate('packageId', 'title startDate endDate departurePoint destinationCity category pricePerPerson status images pickupPoints currentLocation announcements busId confirmationMode cancellationPolicyId')
      .sort({ createdAt: -1 });

    console.log(`✅ Found ${yatraBookings.length} yatra bookings for ${userObjectId}`);



    // 2. Fetch Journey Yatra tickets (where isYatra === true or bookingType === 'yatra')
    let journeyYatras = [];
    try {
      journeyYatras = await Journey.find({
        $and: [
          { customerId: userObjectId },
          {
            $or: [
              { isYatra: true },
              { bookingType: 'yatra' },
              { bookingType: 'package' }
            ]
          }
        ]
      })
        .populate({
          path: 'segments',
          populate: [{ path: 'busId' }, { path: 'routeId' }]
        })
        .sort({ createdAt: -1 });
    } catch (jErr) {
      console.warn('⚠️ Could not query Journey Yatra tickets:', jErr.message);
    }


    // Format Journey Yatra tickets to align with YatraBooking interface
    const formattedJourneyYatras = (journeyYatras || []).map(j => {
      const seg = j.segments?.[0] || {};
      return {
        _id: j._id,
        isJourneyTicket: true,
        customerId: j.customerId,
        status: j.status,
        totalAmount: j.totalAmount,
        seatsBooked: seg.seatNumber ? 1 : 1,
        boardingOtp: seg.boardingOTP?.code,
        packageId: {
          title: seg.routeId?.routeName || 'Yatra Ticket Journey',
          startDate: seg.travelDate || j.createdAt,
          endDate: seg.travelDate || j.createdAt,
          departurePoint: { city: seg.fromStop?.name || 'Origin' },
          category: 'Yatra Ticket',
          status: j.status
        },
        createdAt: j.createdAt,
        updatedAt: j.updatedAt
      };
    });

    // Merge both arrays (prevent duplicates by _id)
    const combinedMap = new Map();
    yatraBookings.forEach(b => combinedMap.set(b._id.toString(), b));
    formattedJourneyYatras.forEach(b => {
      if (!combinedMap.has(b._id.toString())) {
        combinedMap.set(b._id.toString(), b);
      }
    });

    const combinedList = Array.from(combinedMap.values()).sort(
      (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
    );

    res.json({ success: true, data: combinedList });
  } catch (error) {
    console.error('❌ getMyBookings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /yatra/bookings/:id
 * Get single booking details
 */
exports.getBookingDetails = async (req, res) => {
  try {
    const booking = await YatraBooking.findOne({
      _id: req.params.id,
      customerId: req.user.id
    }).populate('packageId');

    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    res.json({ success: true, data: booking });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /yatra/bookings/:id/cancel
 * Customer cancels their Yatra booking
 */
exports.cancelBooking = async (req, res) => {
  try {
    const booking = await YatraBooking.findOne({
      _id: req.params.id,
      customerId: req.user._id || req.user.id
    }).populate('packageId');

    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
      if (booking.status === 'cancelled' || booking.status === 'rejected') {
        return res.status(400).json({ success: false, message: `Booking is already ${booking.status}` });
      }
      if (booking.status === 'completed' || booking.isBoarded) {
        return res.status(400).json({ success: false, message: 'Cannot cancel a boarded or completed booking' });
      }
      if (['completed', 'in_progress'].includes(booking.packageId?.status)) {
        return res.status(400).json({ success: false, message: `Cannot cancel because tour is already ${booking.packageId.status.replace('_', ' ')}` });
      }

      const pkg = booking.packageId;
      const now = new Date();
      const { reason, cancelledMemberIndices } = req.body || {};

        const existingPassengers = Array.isArray(booking.passengers) ? booking.passengers : [];
        const totalMembers = Math.max(1, existingPassengers.length || booking.seatsBooked || 1);

        const requestedIndices = Array.isArray(cancelledMemberIndices)
          ? Array.from(new Set(cancelledMemberIndices.map(Number).filter(idx => Number.isInteger(idx) && idx >= 0 && idx < totalMembers)))
          : [];

        const isPartialCancel = requestedIndices.length > 0 && requestedIndices.length < totalMembers;
        const seatsToCancel = isPartialCancel ? requestedIndices.length : booking.seatsBooked;
        const baseCancelAmount = isPartialCancel
          ? Math.round((booking.totalAmount / totalMembers) * seatsToCancel)
          : booking.totalAmount;

        // For pending_approval bookings cancelled prior to approval, grant 100% refund
        const isPendingApproval = booking.status === 'pending_approval';
        const breakdown = isPendingApproval
          ? {
            policy: { name: 'Pre-Approval 100% Free Cancellation' },
            refundPercent: 100,
            refundAmount: baseCancelAmount,
            cancellationFee: 0,
          }
          : calculateRefundBreakdown({
            policyId: booking.cancellationPolicyId || pkg?.cancellationPolicyId || 'pol_pilgrim_easy',
            totalAmount: baseCancelAmount,
            departureDate: pkg?.startDate || booking.createdAt,
            departureTime: pkg?.departurePoint?.time || '06:00 AM',
            cancellationDate: now
          });

        const refundAmount = breakdown.refundAmount;
        const cancellationFee = breakdown.cancellationFee;
        const refundPercent = breakdown.refundPercent;
        const cancelledPolicyName = breakdown.policy?.name || 'Standard Policy';

        // Process refund to Original Bank/UPI via Razorpay (if online paid) or Wallet BEFORE mutating seats
        let refundOutcome = null;
        if (refundAmount > 0 && booking.paymentStatus === 'paid') {
          refundOutcome = await refundService.processBookingRefund({
            customerId: booking.customerId,
            bookingModel: 'YatraBooking',
            bookingId: booking._id,
            bookingRef: booking.bookingRef || `YTR${booking._id.toString().slice(-6).toUpperCase()}`,
            title: pkg?.title || 'Yatra Package',
            amount: refundAmount,
            reason: 'customer_request',
            razorpayPaymentId: booking.razorpayPaymentId,
            razorpayOrderId: booking.razorpayOrderId,
            paymentId: booking.paymentId,
            notes: reason || (isPartialCancel ? `Partial cancellation (${seatsToCancel} member(s))` : 'Customer cancelled Yatra')
          });

          if (!refundOutcome.success) {
            return res.status(502).json({
              success: false,
              message: `Cancellation refund failed at payment gateway: ${refundOutcome.error || 'Please try again'}`,
              refund: refundOutcome.refund || null
            });
          }

          booking.refundStatus = refundOutcome.status;
          booking.refundMethod = refundOutcome.refundMethod;
          booking.razorpayRefundId = refundOutcome.gatewayRefId;
          booking.refundSpeed = refundOutcome.speedProcessed;
          booking.bankReferenceNumber = refundOutcome.bankTransactionId;
          booking.refundRecordId = refundOutcome.refund?._id;
          if (refundOutcome.status === 'completed') {
            booking.refundProcessedAt = new Date();
          }
        }

    if(isPartialCancel) {
                const cancelSet = new Set(requestedIndices);
                const removedPassengers = [];
                const keptPassengers = [];

                if (existingPassengers.length > 0) {
                  existingPassengers.forEach((p, idx) => {
                    if (cancelSet.has(idx)) removedPassengers.push(p);
                    else keptPassengers.push(p);
                  });
                }

                const existingSeats = Array.isArray(booking.selectedSeats) ? booking.selectedSeats : [];
                const removedSeats = removedPassengers.map(p => p?.seatNumber).filter(Boolean);
                const keptSeats = existingSeats.filter((s, idx) => {
                  if (removedSeats.length > 0) return !removedSeats.includes(s);
                  return !cancelSet.has(idx);
                });

                booking.passengers = keptPassengers;
                booking.selectedSeats = keptSeats;
                booking.seatsBooked = Math.max(1, keptPassengers.length || (booking.seatsBooked - seatsToCancel));
                booking.totalAmount = Math.max(0, booking.totalAmount - baseCancelAmount);
                booking.partialRefundAmount = (booking.partialRefundAmount || 0) + refundAmount;
                booking.partialCancellations = booking.partialCancellations || [];
                booking.partialCancellations.push({
                  cancelledAt: now,
                  seatsCancelled: seatsToCancel,
                  passengerNames: removedPassengers.map(p => p?.name).filter(Boolean),
                  refundAmount,
                  cancellationFee,
                  refundPercent,
                  reason: reason || 'Partial member cancellation'
                });
              } else {
                if(refundAmount > 0 && booking.paymentStatus === 'paid') {
              booking.paymentStatus = 'refunded';
            }
            booking.status = 'cancelled';
            booking.cancellationDate = now;
            booking.cancellationReason = reason || 'Customer cancelled';
            booking.refundAmount = refundAmount;
            booking.cancellationFee = cancellationFee;
            booking.refundPercent = refundPercent;
            booking.cancelledPolicyName = cancelledPolicyName;
          }

          await booking.save();

          // Free up seats in package
          const yatraPkg = await YatraPackage.findById(booking.packageId?._id || booking.packageId);
          if (yatraPkg) {
            yatraPkg.bookedSeats = Math.max(0, (yatraPkg.bookedSeats || 0) - seatsToCancel);
            if (yatraPkg.status === 'full' && yatraPkg.bookedSeats < yatraPkg.totalSeats) {
              yatraPkg.status = 'active';
            }
            await yatraPkg.save();
          }

          const isGatewayRefund = refundOutcome?.refundMethod === 'razorpay_original_source';
          try {
            await sendNotification(booking.customerId, {
              title: isPartialCancel ? 'Yatra Partial Cancellation Processed' : 'Yatra Booking Cancelled',
              body: refundAmount > 0
                ? (isGatewayRefund
                    ? `₹${refundAmount} (${refundPercent}%) refund ${refundOutcome.status === 'completed' ? 'credited' : 'initiated'} to your original Bank/UPI for ${pkg?.title || 'Yatra'}.`
                    : `₹${refundAmount} (${refundPercent}%) refunded to your wallet for ${pkg?.title || 'Yatra'}.`)
                : `Cancellation completed for ${pkg?.title || 'Yatra'} (${cancelledPolicyName}).`,
              type: 'yatra_cancelled',
              referenceId: booking._id,
              referenceType: 'system',
              data: {
                bookingId: booking._id.toString(),
                refundAmount,
                isPartialCancel,
                refundStatus: refundOutcome?.status || 'none',
                razorpayRefundId: refundOutcome?.gatewayRefId || null
              }
            });
          } catch (notifErr) {
            console.warn('Yatra cancel notification warning:', notifErr.message);
          }

          res.json({
            success: true,
            data: booking,
            isPartialCancel,
            seatsCancelled: seatsToCancel,
            refundAmount,
            cancellationFee,
            refundPercent,
            policyName: cancelledPolicyName,
            refund: refundOutcome?.refund || null,
            refundStatus: refundOutcome?.status || 'none',
            refundMethod: refundOutcome?.refundMethod || null,
            razorpayRefundId: refundOutcome?.gatewayRefId || null,
            bankTransactionId: refundOutcome?.bankTransactionId || null,
            estimatedSettlementText: refundOutcome?.estimatedSettlementText || null,
            message: refundAmount > 0
                ? (isGatewayRefund
                    ? `${isPartialCancel ? `${seatsToCancel} member(s) removed` : 'Booking cancelled'}. ₹${refundAmount} (${refundPercent}%) refund ${refundOutcome.status === 'completed' ? 'credited' : 'initiated'} to your original Bank/UPI (${refundOutcome.estimatedSettlementText || '5-7 business days'}).`
                    : `${isPartialCancel ? `${seatsToCancel} member(s) removed` : 'Booking cancelled'}. ₹${refundAmount} (${refundPercent}%) refunded to your wallet.`)
                : `${isPartialCancel ? `${seatsToCancel} member(s) removed` : 'Booking cancelled'}. No refund applicable under ${cancelledPolicyName}.`
          });
        } catch (error) {
          res.status(500).json({ success: false, message: error.message });
        }
      };
