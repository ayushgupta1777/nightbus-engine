// ==================== controllers/staffController.js ====================
const mongoose = require('mongoose');
const User = require('../models/User');
const TripTimeline = require('../models/TripTimeline');
const Segment = require('../models/Segment');
const YatraBooking = require('../models/YatraBooking');
const Bus = require('../models/Bus');
const manifestService = require('../services/manifestService');


const resolveSegment = async (segmentIdInput) => {
  if (!segmentIdInput) return null;
  
  let targetId = segmentIdInput;

  // 1. Parse JSON string if scanned from QR Code
  if (typeof segmentIdInput === 'string' && segmentIdInput.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(segmentIdInput);
      targetId = parsed.segmentId || parsed.journeyId || parsed.bookingId || segmentIdInput;
    } catch (e) {}
  } else if (typeof segmentIdInput === 'object' && segmentIdInput !== null) {
    targetId = segmentIdInput.segmentId || segmentIdInput.journeyId || segmentIdInput.bookingId;
  }

  if (!targetId) return null;
  targetId = String(targetId).trim();

  // 2. Direct ObjectId lookup for Segment _id
  if (mongoose.Types.ObjectId.isValid(targetId)) {
    const seg = await Segment.findById(targetId);
    if (seg) return seg;
  }

  // 3. Short ID / PNR 6-character substring matching
  const cleanId = targetId.replace(/^(BK|YTR|#)/i, '').trim().toLowerCase();
  if (cleanId.length === 6) {
    const seg = await Segment.findOne({
      $expr: {
        $or: [
          {
            $eq: [
              { $toLower: { $substrCP: [ { $toString: "$_id" }, 18, 6 ] } },
              cleanId
            ]
          },
          {
            $and: [
              { $ne: ["$journeyId", null] },
              { $ne: ["$journeyId", undefined] },
              {
                $eq: [
                  { $toLower: { $substrCP: [ { $toString: "$journeyId" }, 18, 6 ] } },
                  cleanId
                ]
              }
            ]
          }
        ]
      }
    });
    if (seg) return seg;
  }

  // 4. Fallback lookup by journeyId if targetId is an ObjectId
  if (mongoose.Types.ObjectId.isValid(targetId)) {
    const segByJourney = await Segment.findOne({ journeyId: targetId });
    if (segByJourney) return segByJourney;
  }

  return null;
};

/**
 * Get active trip for the staff member
 */
exports.getActiveTrip = async (req, res) => {
  try {
    const staffId = req.userId;
    const user = await User.findById(staffId);

    if (!user || user.role !== 'staff') {
      return res.status(403).json({ success: false, message: 'Unauthorized staff access' });
    }

    const busId = user.assignedBus;
    if (!busId) {
      return res.status(404).json({ success: false, message: 'No bus assigned to this staff member' });
    }

    // Find the current active trip for this bus
    const trip = await TripTimeline.findOne({
      busId,
      status: { $in: ['boarding', 'running', 'paused'] }
    }).populate('routeId', 'routeName stops');

    if (!trip) {
      return res.status(404).json({ success: false, message: 'No active trip found for your bus' });
    }

    res.json({
      success: true,
      data: { trip }
    });

  } catch (error) {
    console.error('❌ Get active trip error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Verify Ticket / Boarding (QR Scan or OTP)
 */
exports.verifyBoarding = async (req, res) => {
  try {
    const staffId = req.userId;
    const { segmentId, otp, method = 'qr_scan', location } = req.body;

    const user = await User.findById(staffId);
    if (!user.permissions.get('verify_ticket') && !user.permissions.get('manage_boarding')) {
      return res.status(403).json({ success: false, message: 'Insufficient permission to verify tickets' });
    }

    const segment = await resolveSegment(segmentId);
    if (!segment) {
      // Fallback: check if this ID / PNR refers to a YatraBooking
      const cleanStr = String(segmentId || '').trim();
      const yQuery = mongoose.Types.ObjectId.isValid(cleanStr)
        ? { _id: cleanStr }
        : /^YTR?/i.test(cleanStr)
          ? {
              $expr: {
                $eq: [{ $toLower: { $substrCP: [{ $toString: '$_id' }, 18, 6] } }, cleanStr.replace(/^(YT|YTR)/i, '').toLowerCase()]
              }
            }
          : null;
      const yBooking = yQuery ? await YatraBooking.findOne(yQuery).populate('packageId', 'title') : null;
      if (!yBooking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }
      if (method === 'otp' && yBooking.boardingOtp && String(otp).trim() !== String(yBooking.boardingOtp).trim()) {
        return res.status(400).json({ success: false, message: 'Invalid Boarding OTP for Yatra booking' });
      }
      if (!yBooking.exitOtp) {
        yBooking.exitOtp = Math.floor(100000 + Math.random() * 900000).toString();
      }
      yBooking.isBoarded = true;
      yBooking.boardedAt = new Date();
      yBooking.boardedBy = {
        staffId,
        staffName: user.name,
        staffRole: user.staffRole || user.role || 'staff',
        method: ['qr_scan', 'otp', 'manual', 'manifest'].includes(method) ? method : 'otp'
      };
      await yBooking.save();
      return res.json({
        success: true,
        message: `Yatra pilgrim boarded by ${user.name}`,
        data: { yatraBooking: yBooking, entryType: 'yatra' }
      });
    }

    const canBoard = segment.canBeBoarded();
    if (!canBoard.allowed) {
      return res.status(400).json({ success: false, message: canBoard.reason });
    }

    // Verify OTP if method is otp
    if (method === 'otp') {
      const verify = segment.verifyBoardingOTP(otp);
      if (!verify.success) {
        return res.status(400).json({ success: false, message: verify.message });
      }
    }

    // Mark as boarded
    await segment.markBoarded({
      staffId,
      staffName: user.name,
      staffRole: user.staffRole,
      method,
      location
    });

    // Automatically generate Exit OTP for destination drop-off
    await segment.generateExitOTP();

    res.json({
      success: true,
      message: 'Passenger boarded successfully',
      data: { segment }
    });

  } catch (error) {
    console.error('❌ Verify boarding error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Verify Drop / Exit (OTP)
 */
exports.verifyDrop = async (req, res) => {
  try {
    const staffId = req.userId;
    const { segmentId, otp, location } = req.body;

    const user = await User.findById(staffId);
    if (!user.permissions.get('verify_drop') && !user.permissions.get('manage_boarding')) {
      return res.status(403).json({ success: false, message: 'Insufficient permission to verify drop-off' });
    }

    const segment = await resolveSegment(segmentId);
    if (!segment) {
      const cleanStr = String(segmentId || '').trim();
      const yQuery = mongoose.Types.ObjectId.isValid(cleanStr)
        ? { _id: cleanStr }
        : /^YTR?/i.test(cleanStr)
          ? {
              $expr: {
                $eq: [{ $toLower: { $substrCP: [{ $toString: '$_id' }, 18, 6] } }, cleanStr.replace(/^(YT|YTR)/i, '').toLowerCase()]
              }
            }
          : null;
      const yBooking = yQuery ? await YatraBooking.findOne(yQuery) : null;
      if (!yBooking) {
        return res.status(404).json({ success: false, message: 'Booking not found' });
      }
      if (!yBooking.isBoarded) {
        return res.status(400).json({ success: false, message: 'Pilgrim is not marked as boarded' });
      }
      if (otp && yBooking.exitOtp && String(otp).trim() !== String(yBooking.exitOtp).trim() && req.body.method !== 'manifest') {
        return res.status(400).json({ success: false, message: 'Invalid Exit OTP' });
      }
      yBooking.isDropped = true;
      yBooking.droppedAt = new Date();
      yBooking.droppedBy = {
        staffId,
        staffName: user.name,
        staffRole: user.staffRole || user.role || 'staff',
        method: req.body.method || 'otp'
      };
      await yBooking.save();
      return res.json({
        success: true,
        message: `Yatra pilgrim drop-off verified by ${user.name}`,
        data: { yatraBooking: yBooking, entryType: 'yatra' }
      });
    }

    if (segment.status !== 'boarded') {
      return res.status(400).json({ success: false, message: 'Passenger is not marked as boarded' });
    }

    const verify = await segment.verifyExitOTP(otp, {
      staffId,
      staffName: user.name,
      location
    });

    if (!verify.success) {
      return res.status(400).json({ success: false, message: verify.message });
    }

    res.json({
      success: true,
      message: 'Passenger drop-off verified',
      data: { segment }
    });

  } catch (error) {
    console.error('❌ Verify drop error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Manual Location Update (Stop arrival/departure)
 */
exports.updatePosition = async (req, res) => {
  try {
    const staffId = req.userId;
    const { tripId, stopIndex, location, isArrival = true } = req.body;

    const user = await User.findById(staffId);
    if (!user.permissions.get('update_location')) {
      return res.status(403).json({ success: false, message: 'Insufficient permission to update location' });
    }

    const trip = await TripTimeline.findById(tripId);
    if (!trip) {
      return res.status(404).json({ success: false, message: 'Active trip not found' });
    }

    if (isArrival) {
      await trip.recordArrival(stopIndex, true, staffId, location);
    } else {
        // Record departure logic
        if (stopIndex < 0 || stopIndex >= trip.stops.length) {
            return res.status(400).json({ success: false, message: 'Invalid stop index' });
        }
        
        trip.stops[stopIndex].status = 'departed';
        await trip.logEvent('departed_from_stop', `Manually departed from ${trip.stops[stopIndex].name}`, staffId, location);
        await trip.save();
    }

    // Update the live bus location so Food Vendors and Customers can track it
    if (location && location.latitude && location.longitude) {
      const Bus = require('../models/Bus');
      await Bus.findByIdAndUpdate(trip.busId, {
        currentLocation: {
          type: 'Point',
          coordinates: [location.longitude, location.latitude]
        },
        lastKnownLocation: {
          coordinates: [location.longitude, location.latitude],
          speed: 0,
          timestamp: new Date(),
          heading: 0
        }
      });
    }

    res.json({
      success: true,
      message: `Position updated: ${isArrival ? 'Arrived at' : 'Departed from'} stop`,
      data: { trip }
    });

    // 📣 Notify passengers (Top-Class Feature)
    const { sendTopicNotification } = require('../utils/notifications');
    const stopName = trip.stops[stopIndex]?.name || 'a station';
    const topic = `trip_${trip._id}`;
    
    sendTopicNotification(topic, {
      title: isArrival ? 'Bus Arrived' : 'Bus Departed',
      body: isArrival 
        ? `The bus has reached ${stopName}. Prepare if this is your stop!`
        : `The bus has left ${stopName} and is en-route to the next stop.`,
      type: 'trip_status_update',
      data: { tripId: trip._id, stopIndex }
    });
  } catch (error) {
    console.error('❌ Update position error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update Trip Running Status
 */
exports.updateTripStatus = async (req, res) => {
    try {
        const staffId = req.userId;
        const { tripId, status, details } = req.body;

        const user = await User.findById(staffId);
        if (!user.permissions.get('op_controls')) {
            return res.status(403).json({ success: false, message: 'Insufficient permission for operational controls' });
        }

        const trip = await TripTimeline.findById(tripId);
        if (!trip) {
            return res.status(404).json({ success: false, message: 'Trip not found' });
        }

        const validStatuses = ['boarding', 'running', 'paused', 'completed', 'cancelled'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid status' });
        }

        trip.status = status;
        await trip.logEvent(`trip_${status}`, details || `Trip status updated to ${status} by staff`, staffId);
        await trip.save();

        res.json({
            success: true,
            message: `Trip status updated to ${status}`,
            data: { trip }
        });

        // 📣 Broadcast Trip Lifecycle Update
        const { sendTopicNotification } = require('../utils/notifications');
        const topic = `trip_${trip._id}`;
        
        let notificationBody = `Trip status updated to ${status}`;
        if (status === 'boarding') notificationBody = "Boarding has started! Please be at the stop with your QR code.";
        if (status === 'running') notificationBody = "The bus has started its journey.";
        if (status === 'completed') notificationBody = "Journey completed. Thank you for traveling with Night Bus!";

        sendTopicNotification(topic, {
            title: status.toUpperCase() + ' Status',
            body: notificationBody,
            type: 'trip_lifecycle_update',
            data: { tripId: trip._id, status }
        });

    } catch (error) {
        console.error('❌ Update trip status error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get unified Bus + Yatra manifest for the staff member's assigned bus/fleet (no tripId required)
 */
exports.getMyManifest = async (req, res) => {
  try {
    const staffId = req.userId;
    const user = await User.findById(staffId).select('name role staffRole assignedBus ownerId').lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'Staff user not found' });
    }

    const manifestData = await manifestService.buildUnifiedManifest({
      busIds: user.assignedBus ? [user.assignedBus] : [],
      ownerId: user.ownerId || null
    });

    res.json({
      success: true,
      count: manifestData.unifiedManifest.length,
      data: {
        segments: manifestData.unifiedManifest,
        busSegments: manifestData.segments,
        yatraManifest: manifestData.yatraManifest,
        unifiedManifest: manifestData.unifiedManifest,
        buses: manifestData.buses
      }
    });
  } catch (error) {
    console.error('❌ Get my unified manifest error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get Passenger Manifest for active trip (combines Bus Segments + Yatra Bookings)
 */
exports.getPassengerManifest = async (req, res) => {
    try {
        const staffId = req.userId;
        const { tripId } = req.params;

        const user = await User.findById(staffId).select('ownerId assignedBus').lean();
        const trip = await TripTimeline.findById(tripId);
        if (!trip) {
            return res.status(404).json({ success: false, message: 'Trip not found' });
        }

        const manifestData = await manifestService.buildUnifiedManifest({
            busIds: [trip.busId],
            ownerId: user?.ownerId || null,
            serviceDate: trip.serviceDate
        });

        res.json({
            success: true,
            count: manifestData.unifiedManifest.length,
            data: {
                segments: manifestData.unifiedManifest,
                busSegments: manifestData.segments,
                yatraManifest: manifestData.yatraManifest,
                unifiedManifest: manifestData.unifiedManifest
            }
        });

    } catch (error) {
        console.error('❌ Get manifest error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get active incidents for the staff's assigned bus
 */
exports.getActiveIncidents = async (req, res) => {
  try {
    const staffId = req.userId;
    const user = await User.findById(staffId);
    if (!user || user.role !== 'staff') {
      return res.status(403).json({ success: false, message: 'Unauthorized staff access' });
    }

    const busId = user.assignedBus;
    if (!busId) {
      return res.json({ success: true, incidents: [] });
    }

    const Incident = require('../models/Incident');
    const incidents = await Incident.find({
      busId,
      status: { $in: ['reported', 'investigating'] }
    }).sort('-createdAt').limit(5);

    res.json({ success: true, incidents });
  } catch (error) {
    console.error('❌ Get active incidents error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};