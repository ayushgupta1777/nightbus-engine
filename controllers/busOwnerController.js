// ==================== controllers/busOwnerController.js (COMPLETE & PRODUCTION-READY) ====================
const Bus = require('../models/Bus');
const mongoose = require('mongoose');
const Route = require('../models/Route');
const Segment = require('../models/Segment');
const User = require('../models/User');
const StaffAssignment = require('../models/StaffAssignment');
const Notification = require('../models/Notification');
const Settlement = require('../models/Settlement');
const Payment = require('../models/Payment');
const bcrypt = require('bcryptjs');
const walletController = require('./walletController');
const { sendNotification } = require('../utils/notifications');

// ==================== SETTINGS ====================
exports.getOwnerSettings = async (req, res) => {
  try {
    const ownerId = req.userId;
    const user = await User.findById(ownerId).select('ownerSettings');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.json({
      success: true,
      data: {
        settings: user.ownerSettings || { autoConfirmBookings: false }
      }
    });
  } catch (error) {
    console.error('❌ Get settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateOwnerSettings = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { autoConfirmBookings } = req.body;

    const user = await User.findById(ownerId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (!user.ownerSettings) {
      user.ownerSettings = {};
    }

    user.set('ownerSettings.autoConfirmBookings', Boolean(autoConfirmBookings));
    user.markModified('ownerSettings');
    await user.save();

    res.json({
      success: true,
      message: 'Settings updated successfully',
      data: { settings: user.ownerSettings }
    });
  } catch (error) {
    console.error('❌ Update settings error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== BUS MANAGEMENT ====================
exports.createBus = async (req, res) => {
  try {
    const ownerId = req.userId;
    const {
      registrationNumber,
      permitNumber,
      permitIssueDate,
      permitExpiryDate,
      insurancePolicyNumber,
      insuranceNumber,
      insuranceIssueDate,
      insuranceExpiryDate,
      fitnessNumber,
      crewRoster,
      rcPhoto,
      insurancePhoto,
      fitnessPhoto,
      permitPhoto,
    } = req.body;

    const finalInsurance = (insurancePolicyNumber || insuranceNumber || '').trim();
    if (!registrationNumber || !registrationNumber.trim()) {
      return res.status(400).json({ success: false, message: 'Registration Number (RC No.) is mandatory' });
    }
    if (!finalInsurance) {
      return res.status(400).json({ success: false, message: 'Insurance policy number is mandatory' });
    }

    // Crew assignment (Captain, Conductor, Cleaner) is optional at bus registration and can be added later
    const sanitizedCrewRoster = {
      captainName: (crewRoster?.captainName || '').trim(),
      captainPhone: (crewRoster?.captainPhone || '').trim(),
      conductorName: (crewRoster?.conductorName || '').trim(),
      conductorPhone: (crewRoster?.conductorPhone || '').trim(),
      cleanerName: (crewRoster?.cleanerName || '').trim(),
      cleanerPhone: (crewRoster?.cleanerPhone || '').trim(),
      authorityHolder: crewRoster?.authorityHolder === 'driver_emergency' ? 'driver_emergency' : 'conductor',
      authorityReason: crewRoster?.authorityReason || 'Primary Conductor Authority',
    };

    const now = new Date();
    const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const docs = Array.isArray(req.body.documents) ? [...req.body.documents] : [];
    if (rcPhoto) docs.push({ type: 'rc_book', number: registrationNumber, documentUrl: rcPhoto, issueDate: now, expiryDate: nextYear });
    if (insurancePhoto) docs.push({ type: 'insurance', number: finalInsurance, documentUrl: insurancePhoto, issueDate: now, expiryDate: nextYear });
    if (fitnessPhoto && fitnessNumber) docs.push({ type: 'fitness_certificate', number: fitnessNumber, documentUrl: fitnessPhoto, issueDate: now, expiryDate: nextYear });
    if (permitPhoto && permitNumber) docs.push({ type: 'permit', number: permitNumber, documentUrl: permitPhoto, issueDate: now, expiryDate: nextYear });

    const busData = {
      ...req.body,
      ownerId,
      insurancePolicyNumber: finalInsurance,
      insuranceIssueDate: insuranceIssueDate || now,
      insuranceExpiryDate: insuranceExpiryDate || nextYear,
      permitNumber: (permitNumber || 'PENDING-PERMIT').trim(),
      permitIssueDate: permitIssueDate || now,
      permitExpiryDate: permitExpiryDate || nextYear,
      fitnessNumber: (fitnessNumber || 'PENDING-FITNESS').trim(),
      documents: docs,
      crewRoster: sanitizedCrewRoster,
      verificationStatus: 'pending_approval',
      verificationSlaHours: 48,
      verificationSubmittedAt: now,
      isActive: false
    };

    const bus = new Bus(busData);

    // Generate default seat configuration if not provided by frontend
    if (!bus.seatConfiguration || bus.seatConfiguration.length === 0) {
      bus.seatConfiguration = bus.generateSeatConfiguration();
    }

    await bus.save();

    res.status(201).json({
      success: true,
      message: 'Bus submitted for Admin document verification (24-72 hrs SLA).',
      data: { bus }
    });
  } catch (error) {
    console.error('❌ Create bus error:', error);
    
    // Handle duplicate key error (MongoDB 11000)
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0];
      const message = field === 'chassisNumber' 
        ? 'A bus with this Chassis Number already exists.' 
        : field === 'registrationNumber' 
          ? 'A bus with this Registration Number already exists.'
          : 'This bus is already registered.';
      return res.status(400).json({ success: false, message });
    }

    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getOwnerBuses = async (req, res) => {
  try {
    const ownerId = req.userId;
    const buses = await Bus.find({ ownerId });

    // Calculate routeCount and totalSegments (trips) dynamically for each bus
    const busesWithStats = await Promise.all(buses.map(async (bus) => {
      const routeCount = await Route.countDocuments({ busId: bus._id, isActive: true });
      const totalSegments = await Segment.countDocuments({ busId: bus._id });
      return {
        ...bus.toObject(),
        routeCount,
        totalSegments
      };
    }));

    res.json({
      success: true,
      data: { buses: busesWithStats }
    });
  } catch (error) {
    console.error('❌ Get owner buses error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getBusDetails = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;

    const bus = await Bus.findOne({ _id: busId, ownerId });
    if (!bus) {
      return res.status(404).json({
        success: false,
        message: 'Bus not found'
      });
    }

    // Get active routes for this bus
    const routes = await Route.find({ ownerId, busId, isActive: true });

    // Today's Bookings & Stats
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(startOfToday);
    endOfToday.setDate(endOfToday.getDate() + 1);

    const todayBookings = await Segment.find({
      busId,
      travelDate: {
        $gte: startOfToday,
        $lt: endOfToday
      }
    })
      .populate('customerId', 'name phone')
      .sort('seatNumber');

    // Calculate Today's Performance Stats
    const confirmedStatuses = ['confirmed', 'boarded', 'in_transit', 'completed'];
    const confirmedBookings = todayBookings.filter(b => confirmedStatuses.includes(b.status));

    // 1. Revenue (Sum of ownerEarnings for confirmed/boarded etc)
    const revenue = confirmedBookings.reduce((sum, b) => sum + (b.ownerEarnings || 0), 0);

    // 2. Trip Count (Unique journeys today)
    const uniqueJourneys = [...new Set(todayBookings.map(b => b.journeyId.toString()))];
    const tripsCount = uniqueJourneys.length;

    // 3. Occupancy (Total Confirmed Seats / (Total Seats * Trips))
    let occupancy = 0;
    if (tripsCount > 0 && bus.totalSeats > 0) {
      const totalPossibleSeats = bus.totalSeats * tripsCount;
      occupancy = Math.round((confirmedBookings.length / totalPossibleSeats) * 100);
    }

    res.json({
      success: true,
      data: {
        bus,
        routes,
        todayBookings,
        stats: {
          revenue,
          occupancy,
          trips: tripsCount
        }
      }
    });

  } catch (error) {
    console.error('❌ Get bus details error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Update bus
 */
exports.updateBus = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;
    const updates = req.body;

    const bus = await Bus.findOne({ _id: busId, ownerId });

    if (!bus) {
      return res.status(404).json({
        success: false,
        message: 'Bus not found'
      });
    }

    // Update allowed fields
    const allowedUpdates = [
      'busName',
      'busType',
      'layoutPreset',
      'totalSeats',
      'seatConfiguration',
      'fare',
      'lowerFare',
      'upperFare',
      'amenities',
      'externalPlatforms',
      'bookingSettings',
      'isActive',
      'status',
      'homeDepot',
      'crewRoster',
      'insurancePolicyNumber',
      'permitNumber',
      'fitnessNumber',
      'fuelType',
      'condition',
      'gpsDeviceId',
      'gpsProvider'
    ];

    allowedUpdates.forEach(field => {
      if (updates[field] !== undefined) {
        bus[field] = updates[field];
      }
    });

    await bus.save();

    res.json({
      success: true,
      message: 'Bus updated successfully',
      data: { bus }
    });

  } catch (error) {
    console.error('❌ Update bus error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Configure seat platforms (mark seats as registered on external platforms)
 */
exports.configureSeatPlatforms = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;
    const { seatNumber, platforms } = req.body;

    const bus = await Bus.findOne({ _id: busId, ownerId });

    if (!bus) {
      return res.status(404).json({
        success: false,
        message: 'Bus not found'
      });
    }

    // Find seat
    const seat = bus.seatConfiguration.find(s => s.seatNumber === seatNumber);

    if (!seat) {
      return res.status(404).json({
        success: false,
        message: 'Seat not found'
      });
    }

    // Update platforms
    seat.registeredOn = platforms.map(p => ({
      platform: p.platform,
      platformSeatId: p.platformSeatId,
      registeredDate: new Date(),
      isActive: true
    }));

    await bus.save();

    res.json({
      success: true,
      message: 'Seat platforms updated',
      data: { seat }
    });

  } catch (error) {
    console.error('❌ Configure seat platforms error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Get live trip for a bus
 */
exports.getLiveTrip = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;

    // Verify bus ownership
    const bus = await Bus.findOne({ _id: busId, ownerId });
    if (!bus) {
      return res.status(404).json({ success: false, message: 'Bus not found' });
    }

    // Today's range
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Find active trip today
    const liveTrip = await Segment.findOne({
      busId,
      travelDate: { $gte: today, $lt: tomorrow },
      status: { $in: ['confirmed', 'boarded', 'in_transit'] }
    }).populate('routeId');

    res.json({ success: true, data: { liveTrip } });
  } catch (error) {
    console.error('❌ Get live trip error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get trip history for a bus
 */
exports.getBusTripHistory = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;

    // Verify bus ownership
    const bus = await Bus.findOne({ _id: busId, ownerId });
    if (!bus) {
      return res.status(404).json({ success: false, message: 'Bus not found' });
    }

    const history = await Segment.find({ busId })
      .populate('routeId')
      .sort({ travelDate: -1 })
      .limit(50);

    res.json({ success: true, data: { history } });
  } catch (error) {
    console.error('❌ Get bus history error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete bus
 */
exports.deleteBus = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;

    const bus = await Bus.findOneAndDelete({ _id: busId, ownerId });

    if (!bus) {
      return res.status(404).json({
        success: false,
        message: 'Bus not found'
      });
    }

    res.json({
      success: true,
      message: 'Bus deleted successfully'
    });

  } catch (error) {
    console.error('❌ Delete bus error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ==================== ROUTE MANAGEMENT ====================
exports.createRoute = async (req, res) => {
  try {
    const ownerId = req.userId;
    const routeData = { ...req.body, ownerId };

    const route = new Route(routeData);
    await route.save();

    res.status(201).json({
      success: true,
      message: 'Route created successfully',
      data: { route }
    });
  } catch (error) {
    console.error('❌ Create route error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getOwnerRoutes = async (req, res) => {
  try {
    const ownerId = req.userId;
    const routes = await Route.find({ ownerId });

    res.json({
      success: true,
      data: { routes }
    });
  } catch (error) {
    console.error('❌ Get owner routes error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateRoute = async (req, res) => {
  try {
    const { routeId, id } = req.params;
    const targetId = routeId || id;
    const ownerId = req.userId;
    const updates = { ...req.body };

    if (typeof updates.isActive === 'boolean') {
      updates.status = updates.isActive ? 'active' : 'inactive';
    }

    const existingRoute = await Route.findOne({ _id: targetId, ownerId });
    if (!existingRoute) {
      return res.status(404).json({
        success: false,
        message: 'Route not found'
      });
    }

    let stopsToUpdate = updates.stops || existingRoute.stops;
    if (updates.departureTime && stopsToUpdate && stopsToUpdate.length > 0) {
      const updatedStops = stopsToUpdate.map((s, idx) => {
        const stopObj = s.toObject ? s.toObject() : { ...s };
        if (idx === 0) {
          stopObj.departureTime = updates.departureTime;
        }
        return stopObj;
      });
      updates.stops = updatedStops;
    }

    if (updates.stops && updates.stops.length >= 2) {
      const firstStop = updates.stops[0];
      const lastStop = updates.stops[updates.stops.length - 1];

      updates.fromLocation = {
        name: firstStop.name,
        village: firstStop.village,
        district: firstStop.district
      };

      updates.toLocation = {
        name: lastStop.name,
        village: lastStop.village,
        district: lastStop.district
      };
    }

    const route = await Route.findOneAndUpdate(
      { _id: targetId, ownerId },
      updates,
      { new: true, runValidators: true }
    );

    res.json({
      success: true,
      message: 'Route updated successfully',
      data: { route },
      route
    });
  } catch (error) {
    console.error('❌ Update route error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateRouteStatus = async (req, res) => {
  try {
    const { routeId, id } = req.params;
    const targetId = routeId || id;
    const ownerId = req.userId;
    const { isActive, status } = req.body;

    const newIsActive = typeof isActive === 'boolean' ? isActive : (status === 'active');
    const newStatus = status || (newIsActive ? 'active' : 'inactive');

    const route = await Route.findOneAndUpdate(
      { _id: targetId, ownerId },
      { isActive: newIsActive, status: newStatus },
      { new: true }
    );

    if (!route) {
      return res.status(404).json({
        success: false,
        message: 'Route not found'
      });
    }

    res.json({
      success: true,
      message: `Route status updated to ${newStatus}`,
      data: { route },
      route
    });
  } catch (error) {
    console.error('❌ Update route status error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteRoute = async (req, res) => {
  try {
    const { routeId } = req.params;
    const ownerId = req.userId;

    const route = await Route.findOneAndDelete({ _id: routeId, ownerId });

    if (!route) {
      return res.status(404).json({
        success: false,
        message: 'Route not found'
      });
    }

    res.json({
      success: true,
      message: 'Route deleted successfully'
    });
  } catch (error) {
    console.error('❌ Delete route error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getRouteDetails = async (req, res) => {
  try {
    const { routeId } = req.params;
    const ownerId = req.userId;

    const route = await Route.findOne({ _id: routeId, ownerId })
      .populate('busId');
    
    if (!route) {
      return res.status(404).json({
        success: false,
        message: 'Route not found'
      });
    }

    // Get today's segments for this route
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const activeSegments = await Segment.find({
      routeId,
      travelDate: { $gte: today, $lt: tomorrow }
    }).populate('customerId', 'name phone');

    res.json({
      success: true,
      data: { 
        route,
        activeSegments
      }
    });
  } catch (error) {
    console.error('❌ Get route details error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getBusRoutes = async (req, res) => {
  try {
    const { busId } = req.params;
    const ownerId = req.userId;
    if (!busId || busId === 'undefined' || !mongoose.Types.ObjectId.isValid(busId)) {
      return res.json({ success: true, data: { routes: [] } });
    }

    const routes = await Route.find({ busId, ownerId });
    res.json({ success: true, data: { routes } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateRouteStops = async (req, res) => {
  try {
    const { routeId } = req.params;
    const { stops, pathCoordinates, rounds, totalDistance, estimatedDuration } = req.body;
    const ownerId = req.userId;

    const route = await Route.findOne({ _id: routeId, ownerId });
    if (!route) return res.status(404).json({ success: false, message: 'Route not found' });

    route.stops = stops;
    if (pathCoordinates) route.pathCoordinates = pathCoordinates;
    if (rounds) route.rounds = rounds;
    if (totalDistance !== undefined) route.totalDistance = totalDistance;
    if (estimatedDuration !== undefined) route.estimatedDuration = estimatedDuration;

    await route.save();

    res.json({ success: true, message: 'Stops updated successfully', data: { route } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== BOOKING APPROVAL ====================

/**
 * Get pending approvals
 */
exports.getPendingApprovals = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { status = 'pending' } = req.query;

    const Bus = require('../models/Bus');
    const Segment = require('../models/Segment');

    const buses = await Bus.find({ ownerId }, '_id');
    const busIds = buses.map(b => b._id);
    
    console.log(`[DEBUG getPendingApprovals] ownerId: ${ownerId}, found buses: ${busIds.length}`);

    let query = {
      busId: { $in: busIds }
    };

    if (status === 'pending') {
      query.status = { $in: ['requested', 'pending_approval'] };
    } else if (status === 'confirmed') {
      query.status = { $in: ['confirmed', 'boarded', 'in_transit', 'completed'] };
    } else if (status === 'rejected') {
      query.status = 'rejected';
    } else if (status === 'cancellations') {
      query.status = 'cancellation_requested';
    }
    
    console.log(`[DEBUG getPendingApprovals] query: ${JSON.stringify(query)}`);

    const allOwnerSegments = await Segment.find({ busId: { $in: busIds } }).select('_id status');
    console.log(`[DEBUG getPendingApprovals] allOwnerSegments (any status): ${JSON.stringify(allOwnerSegments)}`);

    const segments = await Segment.find(query)
      .populate('customerId', 'name phone')
      .populate('busId', 'chassisNumber busType busNumber')
      .populate('routeId', 'routeName')
      .sort('-createdAt');

    console.log(`[DEBUG getPendingApprovals] Returning ${segments.length} segments`);

    res.json({
      success: true,
      count: segments.length,
      data: { segments }
    });

  } catch (error) {
    console.error('❌ Get pending approvals error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Approve booking
 */
exports.approveBooking = async (req, res) => {
  try {
    const { segmentId } = req.params;
    const ownerId = req.userId;

    const segment = await Segment.findById(segmentId)
      .populate('busId')
      .populate('customerId', 'name phone');

    if (!segment) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Verify ownership
    if (segment.busId.ownerId.toString() !== ownerId) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    // Check if already processed
    if (segment.status !== 'requested' && segment.status !== 'pending_approval') {
      return res.status(400).json({
        success: false,
        message: `Booking is already ${segment.status}`
      });
    }

    // Approve
    await segment.approve(ownerId);

    res.json({
      success: true,
      message: 'Booking approved successfully',
      data: { segment }
    });

  } catch (error) {
    console.error('❌ Approve booking error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Reject booking
 */
exports.rejectBooking = async (req, res) => {
  try {
    const { segmentId } = req.params;
    const ownerId = req.userId;
    const { reason } = req.body;

    if (!reason || !reason.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Rejection reason is required'
      });
    }

    const segment = await Segment.findById(segmentId)
      .populate('busId')
      .populate('customerId', 'name phone');

    if (!segment) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Verify ownership
    if (segment.busId.ownerId.toString() !== ownerId) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    // Check if already processed
    if (segment.status !== 'requested' && segment.status !== 'pending_approval') {
      return res.status(400).json({
        success: false,
        message: `Booking is already ${segment.status}`
      });
    }

    // Reject
    await segment.reject(ownerId, reason);

    res.json({
      success: true,
      message: 'Booking rejected successfully',
      data: { segment }
    });

  } catch (error) {
    console.error('❌ Reject booking error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ==================== STAFF MANAGEMENT ====================

exports.getOwnerStaff = async (req, res) => {
  try {
    const ownerId = req.userId;
    const staff = await User.find({ ownerId, role: 'staff' });
    
    // Get assignments for each staff
    const staffWithAssignments = await Promise.all(staff.map(async (s) => {
      const assignment = await StaffAssignment.findOne({ staffId: s._id, status: { $in: ['assigned', 'started'] } })
        .populate('busId', 'chassisNumber busName busNumber registrationNumber');
      
      let currentAssignment = null;
      if (assignment) {
        currentAssignment = {
          ...assignment.toObject(),
          busNumber: assignment.busId?.busNumber || assignment.busId?.registrationNumber || 'Assigned Bus'
        };
      }

      return {
        ...s.toObject(),
        assignment,
        currentAssignment
      };
    }));

    res.json({ success: true, data: { staff: staffWithAssignments } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Create new staff member
 */
exports.createStaff = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { name, phone, email, password, staffRole, assignedBus, permissions, salary, licenseNumber } = req.body;

    if (!password || !password.trim()) {
      return res.status(400).json({ success: false, message: 'Password is required' });
    }

    // 1. Check if user already exists
    const existingUser = await User.findOne({ phone });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'User with this phone already exists' });
    }

    if (email && email.trim() !== '') {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email.trim())) {
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      const existingEmailUser = await User.findOne({ email: email.trim() });
      if (existingEmailUser) {
        return res.status(400).json({ success: false, message: 'User with this email already exists' });
      }
    }

    // 2. Create staff user
    // Do NOT pre-hash password here as the User model has a pre-save hook that hashes it.
    const staffData = {
      name,
      phone,
      password: password.trim(),
      plainPassword: password.trim(),
      role: 'staff',
      ownerId,
      staffRole,
      assignedBus,
      permissions,
      salary: salary || 0,
      licenseNumber: licenseNumber || undefined,
      isActive: true
    };
    
    if (email && email.trim() !== '') {
      staffData.email = email.trim();
    }

    const staff = new User(staffData);

    await staff.save();

    res.status(201).json({
      success: true,
      message: 'Staff member created successfully',
      data: { staff: { _id: staff._id, name, phone, staffRole, plainPassword: staff.plainPassword } }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update staff member
 */
exports.updateStaff = async (req, res) => {
  try {
    const { staffId } = req.params;
    const ownerId = req.userId;
    const updates = req.body;

    const staff = await User.findOne({ _id: staffId, ownerId, role: 'staff' });
    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found' });

    // Handle password update if provided
    if (updates.password !== undefined) {
      if (!updates.password || !updates.password.trim()) {
        return res.status(400).json({ success: false, message: 'Password is required' });
      }
      if (updates.password.trim() !== staff.plainPassword) {
        staff.password = updates.password.trim();
        staff.plainPassword = updates.password.trim();
      }
    }

    // Update other fields
    if (updates.name) staff.name = updates.name;
    if (updates.phone) staff.phone = updates.phone;
    
    if (updates.email !== undefined) {
      if (updates.email.trim() === '') {
        staff.email = undefined; // Allow clearing email
      } else {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(updates.email.trim())) {
          return res.status(400).json({ success: false, message: 'Invalid email format' });
        }
        
        if (updates.email.trim() !== staff.email) {
          const existingEmailUser = await User.findOne({ email: updates.email.trim() });
          if (existingEmailUser && existingEmailUser._id.toString() !== staff._id.toString()) {
            return res.status(400).json({ success: false, message: 'User with this email already exists' });
          }
        }
        staff.email = updates.email.trim();
      }
    }
    
    if (updates.salary !== undefined) staff.salary = updates.salary;
    if (updates.licenseNumber !== undefined) staff.licenseNumber = updates.licenseNumber || undefined;
    if (updates.isActive !== undefined) staff.isActive = updates.isActive;
    if (updates.staffRole !== undefined) staff.staffRole = updates.staffRole;
    if (updates.permissions) {
      staff.set('permissions', updates.permissions);
      staff.markModified('permissions');
    }

    await staff.save();

    // Remove password from response
    const staffObj = staff.toObject();
    delete staffObj.password;

    res.json({ success: true, message: 'Staff member updated', data: { staff: staffObj } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteStaff = async (req, res) => {
  try {
    const { staffId } = req.params;
    const ownerId = req.userId;

    const staff = await User.findOneAndDelete({ _id: staffId, ownerId, role: 'staff' });
    if (!staff) return res.status(404).json({ success: false, message: 'Staff member not found' });

    // Remove their assignments
    await StaffAssignment.deleteMany({ staffId, ownerId });

    res.json({ success: true, message: 'Staff member removed successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.assignStaff = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { staffId, busId, role, shiftDate, shiftStartTime, shiftEndTime, permissions } = req.body;

    // 1. Verify staff and bus belong to owner
    const [staff, bus] = await Promise.all([
      User.findOne({ _id: staffId, ownerId, role: 'staff' }),
      Bus.findOne({ _id: busId, ownerId })
    ]);

    if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });
    if (!bus) return res.status(404).json({ success: false, message: 'Bus not found' });

    // 2. Deactivate any existing active assignments for this staff
    await StaffAssignment.updateMany(
      { staffId, status: { $in: ['assigned', 'started'] } },
      { status: 'cancelled', completedAt: new Date() }
    );

    // 3. Create new assignment
    const assignment = new StaffAssignment({
      staffId,
      busId,
      ownerId,
      role,
      shiftDate: shiftDate ? new Date(shiftDate) : new Date(),
      shiftStartTime: shiftStartTime || '06:00',
      shiftEndTime: shiftEndTime || '18:00',
      status: 'assigned'
    });

    await assignment.save();

    // 4. Update User model shortcuts and permissions
    staff.assignedBus = busId;
    staff.staffRole = role;
    staff.currentAssignment = {
      busId,
      role,
      shiftDate: shiftDate ? new Date(shiftDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
      shiftStartTime: shiftStartTime || '06:00',
      shiftEndTime: shiftEndTime || '18:00',
      assignedAt: new Date()
    };
    if (permissions) {
      staff.set('permissions', permissions);
      staff.markModified('permissions');
    }
    await staff.save();

    res.json({ success: true, message: 'Staff assigned successfully', data: { assignment, staff } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getStaffAssignments = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { staffId } = req.params;
    const query = { ownerId };
    
    // If staffId is provided and it's not 'all' (in case the frontend uses a generic endpoint), filter by it.
    if (staffId && staffId !== 'all') {
      query.staffId = staffId;
    }
    
    const assignments = await StaffAssignment.find(query)
      .populate('staffId', 'name phone staffRole')
      .populate('busId', 'chassisNumber busName busNumber registrationNumber')
      .sort('-createdAt');

    res.json({ success: true, data: { assignments } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/bus-owner/staff-operations
 * Returns Owner's Fleet Crew (Captain/Driver/Conductor), Complete Crew Session Stats,
 * and Unified Bus + Yatra Manifest with OTPs, Boarding, Exit/Drop & Verifying Crew Member.
 */
exports.getStaffOperations = async (req, res) => {
  try {
    const ownerId = req.userId;
    const manifestService = require('../services/manifestService');

    const [buses, staffList, assignments] = await Promise.all([
      Bus.find({ ownerId }).select('busName operatorName busNumber registrationNumber chassisNumber busType totalSeats').lean(),
      User.find({ ownerId, role: 'staff' }).select('-password').sort({ createdAt: -1 }).lean(),
      StaffAssignment.find({ ownerId })
        .populate('staffId', 'name phone staffRole')
        .populate('busId', 'busName busNumber registrationNumber chassisNumber')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean()
    ]);

    const busIds = buses.map((b) => b._id);
    const manifestData = await manifestService.buildUnifiedManifest({ busIds, ownerId });
    const manifest = manifestData.unifiedManifest || [];

    const busMap = new Map();
    buses.forEach((b) => busMap.set(String(b._id), b));

    const crew = staffList.map((member) => {
      const mId = String(member._id);
      const memberAssignments = assignments.filter((a) => String(a.staffId?._id || a.staffId) === mId);
      const activeAssignment = memberAssignments.find((a) => ['assigned', 'started'].includes(a.status)) || memberAssignments[0] || null;
      const assignedBusObj =
        (activeAssignment?.busId && typeof activeAssignment.busId === 'object' ? activeAssignment.busId : null) ||
        busMap.get(String(member.assignedBus || activeAssignment?.busId || '')) ||
        null;

      const verifiedBoardings = manifest.filter(
        (m) => m.boardedBy && String(m.boardedBy.staffId || '') === mId
      );
      const verifiedDrops = manifest.filter(
        (m) => m.droppedBy && String(m.droppedBy.staffId || '') === mId
      );

      const perms = member.permissions instanceof Map
        ? Object.fromEntries(member.permissions)
        : (member.permissions || {});

      return {
        _id: member._id,
        name: member.name,
        phone: member.phone,
        email: member.email,
        staffRole: member.staffRole || activeAssignment?.role || 'conductor',
        isActive: member.isActive !== false,
        assignedBus: assignedBusObj
          ? {
              _id: assignedBusObj._id,
              busName: assignedBusObj.operatorName || assignedBusObj.busName,
              busNumber: assignedBusObj.busNumber || assignedBusObj.registrationNumber || assignedBusObj.chassisNumber
            }
          : null,
        session: {
          status: activeAssignment?.status || (assignedBusObj ? 'assigned' : 'standby'),
          shiftDate: activeAssignment?.shiftDate || member.currentAssignment?.shiftDate || new Date().toISOString().split('T')[0],
          shiftStartTime: activeAssignment?.shiftStartTime || member.currentAssignment?.shiftStartTime || '06:00',
          shiftEndTime: activeAssignment?.shiftEndTime || member.currentAssignment?.shiftEndTime || '22:00',
          startedAt: activeAssignment?.startedAt || activeAssignment?.createdAt || member.createdAt,
          completedAt: activeAssignment?.completedAt || null,
          boardingsVerifiedCount: verifiedBoardings.length,
          dropsVerifiedCount: verifiedDrops.length,
          totalManifestHandled: new Set([...verifiedBoardings, ...verifiedDrops].map((x) => x.id)).size
        },
        permissions: perms
      };
    });

    const summary = {
      totalCrew: crew.length,
      activeCrew: crew.filter((c) => c.isActive && c.assignedBus).length,
      totalPassengers: manifest.length,
      boardedCount: manifest.filter((m) => m.isBoarded).length,
      pendingBoardingCount: manifest.filter((m) => !m.isBoarded).length,
      droppedCount: manifest.filter((m) => m.isDropped).length,
      yatraCount: manifest.filter((m) => m.entryType === 'yatra').length,
      busCount: manifest.filter((m) => m.entryType === 'bus').length
    };

    res.json({
      success: true,
      data: {
        crew,
        buses,
        assignments,
        manifest,
        summary
      }
    });
  } catch (error) {
    console.error('❌ [GET STAFF OPERATIONS ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateStaffStatus = async (req, res) => {
  try {
    const { staffId } = req.params;
    const { isActive } = req.body;
    const ownerId = req.userId;

    const staff = await User.findOneAndUpdate(
      { _id: staffId, ownerId, role: 'staff' },
      { isActive },
      { new: true }
    );

    if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

    res.json({ success: true, message: 'Staff status updated', data: { staff } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== DASHBOARD & ANALYTICS ====================

/**
 * Get dashboard stats
 */
exports.getDashboardStats = async (req, res) => {
  try {
    const ownerId = req.userId;

    // Get owner's buses
    const buses = await Bus.find({ ownerId });
    const busIds = buses.map(b => b._id);

    // Today's date range
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Get all stats in parallel
    const [
      todaySegments,
      pendingCount,
      activeTrips,
      monthlyRevenue,
      totalRoutes
    ] = await Promise.all([
      Segment.find({
        busId: { $in: busIds },
        travelDate: { $gte: today, $lt: tomorrow },
        status: { $in: ['confirmed', 'boarded', 'completed'] }
      }),
      Segment.countDocuments({
        busId: { $in: busIds },
        status: { $in: ['requested', 'pending_approval'] }
      }),
      Segment.countDocuments({
        busId: { $in: busIds },
        travelDate: { $gte: today, $lt: tomorrow },
        status: 'boarded'
      }),
      Segment.aggregate([
        {
          $match: {
            busId: { $in: busIds },
            status: { $in: ['completed', 'boarded'] },
            createdAt: {
              $gte: new Date(today.getFullYear(), today.getMonth(), 1)
            }
          }
        },
        {
          $group: {
            _id: null,
            total: { $sum: '$totalAmount' },
            earnings: { $sum: '$ownerEarnings' }
          }
        }
      ]),
      Route.countDocuments({
        busId: { $in: busIds },
        isActive: true
      })
    ]);

    const revenueToday = todaySegments.reduce((sum, s) => sum + (s.ownerEarnings || 0), 0);

    res.json({
      success: true,
      data: {
        stats: {
          revenueToday,
          revenueMonthly: monthlyRevenue[0]?.earnings || 0,
          pendingApprovals: pendingCount,
          activeTrips,
          busesCount: buses.length,
          routesCount: totalRoutes
        },
        recentActivity: todaySegments.slice(0, 5)
      }
    });

  } catch (error) {
    console.error('❌ Get dashboard stats error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get revenue analytics
 */
exports.getRevenueAnalytics = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { period = '7days' } = req.query;

    const buses = await Bus.find({ ownerId }, '_id');
    const busIds = buses.map(b => b._id);

    let startDate = new Date();
    if (period === '7days') startDate.setDate(startDate.getDate() - 7);
    else if (period === '30days') startDate.setDate(startDate.getDate() - 30);
    else if (period === 'today') startDate.setHours(0, 0, 0, 0);

    const revenueData = await Segment.aggregate([
      {
        $match: {
          busId: { $in: busIds },
          status: { $in: ['completed', 'boarded', 'in_transit', 'confirmed'] },
          travelDate: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$travelDate" } },
          revenue: { $sum: "$ownerEarnings" },
          count: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    res.json({
      success: true,
      data: { revenueData }
    });

  } catch (error) {
    console.error('❌ Get revenue dashboard error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get upcoming journeys
 */
exports.getUpcomingJourneys = async (req, res) => {
  try {
    const ownerId = req.userId;
    const buses = await Bus.find({ ownerId }, '_id');
    const busIds = buses.map(b => b._id);

    const journeys = await Segment.find({
      busId: { $in: busIds },
      travelDate: { $gte: new Date() },
      status: 'confirmed'
    })
      .populate('routeId')
      .populate('busId')
      .sort('travelDate')
      .limit(10);

    res.json({
      success: true,
      data: { journeys }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== FINANCE & SETTLEMENTS ====================

/**
 * Get owner settlements
 */
exports.getSettlements = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { status, limit = 20, page = 1 } = req.query;

    const query = { ownerId };
    if (status) query.status = status;

    const settlements = await Settlement.find(query)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit));

    const total = await Settlement.countDocuments(query);

    res.json({
      success: true,
      data: {
        settlements,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / parseInt(limit))
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get revenue transactions
 */
exports.getRevenueTransactions = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { busId, startDate, endDate } = req.query;

    const buses = await Bus.find({ ownerId }, '_id');
    const busIds = buses.map(b => b._id);

    const query = { 
      busId: { $in: busIds },
      status: { $in: ['confirmed', 'boarded', 'completed'] }
    };

    if (busId) query.busId = busId;
    if (startDate || endDate) {
      query.travelDate = {};
      if (startDate) query.travelDate.$gte = new Date(startDate);
      if (endDate) query.travelDate.$lte = new Date(endDate);
    }

    const transactions = await Segment.find(query)
      .populate('busId', 'busName chassisNumber')
      .populate('routeId', 'routeName')
      .sort({ travelDate: -1 });

    res.json({
      success: true,
      data: { transactions }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Request a wallet withdrawal
 */
exports.requestWithdrawal = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { amount, bankDetails } = req.body;

    if (!amount || amount < 500) {
      return res.status(400).json({ success: false, message: 'Minimum withdrawal amount is ₹500' });
    }

    const Wallet = require('../models/Wallet');
    const Settlement = require('../models/Settlement');

    // Debit the wallet
    const debitResult = await Wallet.atomicDebit(ownerId, amount, {
      purpose: 'withdrawal',
      description: `Withdrawal request for ₹${amount}`
    });

    if (!debitResult.success) {
      return res.status(400).json({ success: false, message: 'Failed to process withdrawal' });
    }

    // Create a Settlement record for admins to process
    const settlement = await Settlement.create({
      ownerId,
      amount,
      status: 'pending',
      metadata: { bankDetails }
    });

    res.json({
      success: true,
      message: 'Withdrawal requested successfully',
      data: { settlement, newBalance: debitResult.wallet.balance }
    });
  } catch (error) {
    console.error('Withdrawal request error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to request withdrawal' });
  }
};

/**
 * Approve a customer cancellation request
 */
exports.approveCancellation = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { id: bookingId } = req.params;

    const Journey = require('../models/Journey');
    const Segment = require('../models/Segment');
    const refundService = require('../services/refundService');
    const { sendNotification } = require('../utils/notifications');

    const booking = await Journey.findById(bookingId).populate('segments');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    if (booking.status !== 'cancellation_requested') {
      return res.status(400).json({ success: false, message: 'Booking is not pending cancellation' });
    }

    // Process the refund (real Razorpay refund to bank/UPI when online paid, else Wallet)
    const refundAmount = booking.refundAmount || 0;
    
    booking.status = 'cancelled';
    booking.cancellationDate = new Date();
    await booking.save();

    await Segment.updateMany(
      { journeyId: bookingId },
      { status: 'cancelled' }
    );

    let refundOutcome = null;
    if (refundAmount > 0) {
      refundOutcome = await refundService.processBookingRefund({
        customerId: booking.customerId,
        bookingModel: 'Journey',
        bookingId: booking._id,
        bookingRef: booking.bookingRef || `BK${booking._id.toString().slice(-6).toUpperCase()}`,
        title: 'Bus Ticket Booking',
        amount: refundAmount,
        reason: 'customer_request',
        razorpayPaymentId: booking.razorpayPaymentId,
        razorpayOrderId: booking.razorpayOrderId,
        paymentId: booking.paymentId,
        notes: 'Owner approved cancellation'
      });
    }

    const isGatewayRefund = refundOutcome?.refundMethod === 'razorpay_original_source';
    await sendNotification(booking.customerId, {
      title: 'Cancellation Approved',
      body: isGatewayRefund
        ? `Your cancellation was approved. ₹${refundAmount} refund initiated to your original Bank/UPI (${refundOutcome?.estimatedSettlementText || '5-7 business days'}).`
        : `Your cancellation request was approved. ₹${refundAmount} has been refunded to your wallet.`,
      type: 'booking_cancelled',
      data: {
        bookingId,
        refundAmount,
        refundStatus: refundOutcome?.status || 'none',
        razorpayRefundId: refundOutcome?.gatewayRefId || null
      }
    }).catch(err => console.log('Notification error:', err));

    res.json({
      success: true,
      message: 'Cancellation approved successfully',
      refund: refundOutcome?.refund || null,
      refundStatus: refundOutcome?.status || 'none',
      refundMethod: refundOutcome?.refundMethod || null,
      estimatedSettlementText: refundOutcome?.estimatedSettlementText || null
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Reject a customer cancellation request
 */
exports.rejectCancellation = async (req, res) => {
  try {
    const ownerId = req.userId;
    const { id: bookingId } = req.params;
    const { reason } = req.body;

    const Journey = require('../models/Journey');
    const Segment = require('../models/Segment');
    const { sendNotification } = require('../utils/notifications');

    const booking = await Journey.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    if (booking.status !== 'cancellation_requested') {
      return res.status(400).json({ success: false, message: 'Booking is not pending cancellation' });
    }

    booking.status = 'confirmed'; // Revert back to confirmed
    await booking.save();

    await Segment.updateMany(
      { journeyId: bookingId },
      { status: 'confirmed' }
    );

    await sendNotification(booking.customerId, {
      title: 'Cancellation Rejected',
      body: `Your cancellation request was rejected by the bus owner: ${reason || 'No reason provided'}`,
      type: 'booking_update',
      data: { bookingId }
    }).catch(err => console.log('Notification error:', err));

    res.json({ success: true, message: 'Cancellation rejected successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * ==================== BROADCAST / ANNOUNCEMENTS ====================
 */

/**
 * Send announcement for a specific trip
 * Targets passengers of a specific bus with active bookings
 */
exports.sendTripAnnouncement = async (req, res) => {
  try {
    const { busId, title, body, statusFilter } = req.body;
    const ownerId = req.userId;

    let buses = [];
    if (busId) {
      // 1. Verify specific bus belongs to owner
      const bus = await Bus.findOne({ _id: busId, ownerId });
      if (!bus) {
        return res.status(404).json({ success: false, message: 'Bus not found or unauthorized' });
      }
      buses.push(bus);
    } else {
      // 1. Get all buses for this owner
      buses = await Bus.find({ ownerId });
      if (buses.length === 0) {
        return res.status(404).json({ success: false, message: 'No buses found for this owner' });
      }
    }

    const busIds = buses.map(b => b._id);

    // 2. Find relevant passengers
    // We target passengers who are confirmed, boarded, or in_transit for trips today or in the future
    const targetStatuses = statusFilter || ['confirmed', 'boarded', 'in_transit', 'requested', 'pending_approval'];

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const activeSegments = await Segment.find({
      busId: { $in: busIds },
      status: { $in: targetStatuses },
      travelDate: { $gte: startOfToday }
    }).select('customerId busId');

    const customerIds = [...new Set(activeSegments
      .filter(s => s && s.customerId) // safe check
      .map(s => s.customerId.toString())
    )];
    
    // Send a copy to the bus owner as well so they know it worked
    if (!customerIds.includes(ownerId.toString())) {
      customerIds.push(ownerId.toString());
    }
    
    if (customerIds.length === 1 && customerIds[0] === ownerId.toString()) {
      // We can still send it to the owner even if there are no passengers, for testing
      console.log(`📢 Sending announcement to bus owner (no active passengers)`);
    }

    console.log(`📢 Sending announcement to ${customerIds.length} passengers across ${buses.length} buses`);

    // 3. Send notifications in parallel
    const notificationPromises = customerIds.map(customerId => 
      sendNotification(customerId, {
        title: title || 'Announcement from Bus Owner',
        body: body || req.body.message || 'New update regarding your trip',
        type: req.body.type || 'bus_announcement',
        data: {
          category: 'trip_update',
          ownerId: ownerId.toString()
        }
      })
    );

    await Promise.all(notificationPromises);

    res.status(200).json({
      success: true,
      message: 'Announcement sent successfully',
      recipientCount: customerIds.length
    });

  } catch (error) {
    console.error('❌ Trip announcement error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get bus bookings by specific date
 */
exports.getBusBookingsByDate = async (req, res) => {
  try {
    const { busId, date } = req.params;
    const ownerId = req.userId;

    // 1. Verify bus belongs to owner
    const bus = await Bus.findOne({ _id: busId, ownerId });
    if (!bus) {
      return res.status(404).json({ success: false, message: 'Bus not found or unauthorized' });
    }

    // Parse date range (start of day to end of day)
    const startDate = new Date(date);
    startDate.setHours(0, 0, 0, 0);
    const endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + 1);

    // Query segments for this bus on this date
    const segments = await Segment.find({
      busId,
      travelDate: { $gte: startDate, $lt: endDate }
    })
      .populate('customerId', 'name phone')
      .populate('routeId', 'routeName stops')
      .sort('departureTime');

    // Also get the routes running on this day to show all scheduled runs
    const routes = await Route.find({ busId, isActive: true })
      .populate('busId', 'busNumber busType');

    res.json({
      success: true,
      data: {
        date,
        bus: {
          _id: bus._id,
          busName: bus.busName,
          busNumber: bus.busNumber,
          totalSeats: bus.totalSeats
        },
        segments,
        routes
      }
    });

  } catch (error) {
    console.error('❌ Get bus bookings by date error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.requestEmergencyDriverAuthority = async (req, res) => {
  try {
    const { busId } = req.params;
    const { issueType, notes, requestedByName, requestedByRole } = req.body;
    const bus = await Bus.findById(busId);
    if (!bus) return res.status(404).json({ success: false, message: 'Bus not found' });

    if (!bus.crewRoster) bus.crewRoster = {};
    if (!Array.isArray(bus.crewRoster.emergencyRequests)) bus.crewRoster.emergencyRequests = [];

    const entry = {
      requestedByName: requestedByName || bus.crewRoster.captainName || 'Bus Driver',
      requestedByRole: requestedByRole || 'driver',
      issueType: issueType || 'Conductor Mobile Issue',
      notes: notes || 'Conductor phone damaged / battery dead — requesting temporary driver boarding OTP permission.',
      status: 'pending',
      requestedAt: new Date()
    };
    bus.crewRoster.emergencyRequests.unshift(entry);
    bus.markModified('crewRoster');
    await bus.save();

    res.status(201).json({
      success: true,
      message: 'Emergency Driver Boarding Authority request sent to Bus Owner.',
      data: { bus, request: bus.crewRoster.emergencyRequests[0] }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.decideEmergencyDriverAuthority = async (req, res) => {
  try {
    const { busId, requestId } = req.params;
    const { decision } = req.body; // 'approve' | 'reject' | 'revoke'
    const bus = await Bus.findOne({ _id: busId, ownerId: req.userId });
    if (!bus) return res.status(404).json({ success: false, message: 'Bus not found for this owner' });

    if (!bus.crewRoster) bus.crewRoster = {};
    const target = bus.crewRoster.emergencyRequests?.id(requestId);

    if (decision === 'revoke') {
      bus.crewRoster.authorityHolder = 'conductor';
      bus.crewRoster.authorityReason = 'Restored to Primary Conductor';
      if (target) {
        target.status = 'revoked';
        target.decidedAt = new Date();
      }
    } else if (decision === 'approve') {
      bus.crewRoster.authorityHolder = 'driver_emergency';
      bus.crewRoster.authorityReason = target
        ? `Emergency granted (${target.issueType})`
        : 'Owner granted Driver emergency OTP authority';
      if (target) {
        target.status = 'approved';
        target.decidedAt = new Date();
      }
    } else {
      if (target) {
        target.status = 'rejected';
        target.decidedAt = new Date();
      }
    }

    bus.markModified('crewRoster');
    await bus.save();
    res.json({ success: true, message: `Authority status updated (${decision})`, data: { bus } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};



