// ==================== services/manifestService.js ====================
const Segment = require('../models/Segment');
const YatraBooking = require('../models/YatraBooking');
const YatraPackage = require('../models/YatraPackage');
const Bus = require('../models/Bus');

/**
 * Builds a unified passenger manifest combining intercity Bus Segments
 * and Yatra Pilgrimage bookings (with OTPs, boarding/exit status, and verifying crew info).
 */
exports.buildUnifiedManifest = async ({ busIds = [], ownerId = null, serviceDate = null } = {}) => {
  const validBusIds = (Array.isArray(busIds) ? busIds : [busIds]).filter(Boolean);

  // Resolve bus lookup map
  const busFilter = ownerId
    ? { ownerId }
    : validBusIds.length > 0
      ? { _id: { $in: validBusIds } }
      : {};
  const buses = Object.keys(busFilter).length > 0
    ? await Bus.find(busFilter).select('busName operatorName busNumber registrationNumber chassisNumber totalSeats ownerId').lean()
    : [];

  const effectiveBusIds = validBusIds.length > 0
    ? validBusIds
    : buses.map((b) => b._id);

  const busMap = new Map();
  buses.forEach((b) => busMap.set(String(b._id), b));

  // 1. Fetch Bus Segments
  const segQuery = {
    status: { $in: ['confirmed', 'boarded', 'in_transit', 'completed', 'requested'] }
  };
  if (effectiveBusIds.length > 0) {
    segQuery.busId = { $in: effectiveBusIds };
  }
  if (serviceDate) {
    const startOfDay = new Date(serviceDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(serviceDate);
    endOfDay.setHours(23, 59, 59, 999);
    segQuery.travelDate = { $gte: startOfDay, $lt: endOfDay };
  }

  const segments = effectiveBusIds.length > 0 || !ownerId
    ? await Segment.find(segQuery)
        .populate('routeId', 'routeName')
        .populate('busId', 'busName operatorName busNumber registrationNumber chassisNumber')
        .sort({ travelDate: -1, 'fromStop.name': 1 })
        .limit(150)
        .lean()
    : [];

  // 2. Fetch Yatra Bookings linked to these buses or owner
  const pkgQuery = {};
  if (ownerId && effectiveBusIds.length > 0) {
    pkgQuery.$or = [{ ownerId }, { busId: { $in: effectiveBusIds } }];
  } else if (ownerId) {
    pkgQuery.ownerId = ownerId;
  } else if (effectiveBusIds.length > 0) {
    pkgQuery.busId = { $in: effectiveBusIds };
  }

  const yatraPackages = Object.keys(pkgQuery).length > 0
    ? await YatraPackage.find(pkgQuery)
        .select('title busId ownerId departurePoint destinationCity startDate endDate status')
        .populate('busId', 'busName operatorName busNumber registrationNumber chassisNumber')
        .lean()
    : [];

  const pkgIds = yatraPackages.map((p) => p._id);
  const pkgMap = new Map();
  yatraPackages.forEach((p) => pkgMap.set(String(p._id), p));

  const yatraBookings = pkgIds.length > 0
    ? await YatraBooking.find({
        packageId: { $in: pkgIds },
        status: { $in: ['confirmed', 'pending_approval', 'completed'] }
      })
        .populate('customerId', 'name phone')
        .sort({ isBoarded: -1, boardedAt: -1, createdAt: -1 })
        .limit(150)
        .lean()
    : [];

  const normalizedSegments = segments.map((s) => {
    const busObj = s.busId && typeof s.busId === 'object' ? s.busId : busMap.get(String(s.busId));
    const isDropped = s.status === 'completed' || Boolean(s.exitOTP?.isUsed || s.completedAt);
    const isBoarded = s.status === 'boarded' || s.status === 'in_transit' || isDropped || Boolean(s.boardedAt);
    return {
      _id: s._id,
      id: String(s._id),
      entryType: 'bus',
      pnr: `BK${String(s.journeyId || s._id).slice(-6).toUpperCase()}`,
      busId: busObj?._id || s.busId,
      busName: busObj?.operatorName || busObj?.busName || 'Night Bus Coach',
      busNumber: busObj?.busNumber || busObj?.registrationNumber || busObj?.chassisNumber || 'BUS-FLEET',
      routeOrTourTitle: s.routeId?.routeName || `${s.fromStop?.name || 'Origin'} → ${s.toStop?.name || 'Dest'}`,
      fromStop: s.fromStop || { name: 'Origin' },
      toStop: s.toStop || { name: 'Destination' },
      seatNumber: s.seatNumber || 'Seat',
      passengerDetails: s.passengerDetails || { name: 'Passenger', phone: '' },
      status: isDropped ? 'completed' : isBoarded ? 'boarded' : s.status,
      isBoarded,
      isDropped,
      boardingOtp: s.boardingOTP?.code || null,
      exitOtp: s.exitOTP?.code || null,
      boardedAt: s.boardedAt || null,
      boardedBy: s.boardedBy || null,
      droppedAt: s.completedAt || s.exitOTP?.usedAt || null,
      droppedBy: s.exitVerifiedBy || null,
      travelDate: s.travelDate,
      createdAt: s.createdAt
    };
  });

  const normalizedYatras = yatraBookings.map((yb) => {
    const pkg = pkgMap.get(String(yb.packageId)) || {};
    const busObj = pkg.busId && typeof pkg.busId === 'object' ? pkg.busId : busMap.get(String(pkg.busId));
    const firstPax = yb.passengers?.[0] || {};
    const paxNames = Array.isArray(yb.passengers) && yb.passengers.length > 0
      ? yb.passengers.map((p) => p.name).filter(Boolean).join(', ')
      : yb.customerId?.name || 'Pilgrim Devotee';
    const isDropped = Boolean(yb.isDropped || yb.droppedAt);
    const isBoarded = Boolean(yb.isBoarded || isDropped);

    return {
      _id: yb._id,
      id: String(yb._id),
      entryType: 'yatra',
      packageId: pkg._id || yb.packageId,
      pnr: `YTR${String(yb._id).slice(-6).toUpperCase()}`,
      busId: busObj?._id || pkg.busId || null,
      busName: busObj?.operatorName || busObj?.busName || 'Yatra Special Coach',
      busNumber: busObj?.busNumber || busObj?.registrationNumber || busObj?.chassisNumber || 'YATRA-COACH',
      routeOrTourTitle: pkg.title || 'Pilgrimage Yatra Tour',
      fromStop: { name: pkg.departurePoint?.city || 'Origin' },
      toStop: { name: pkg.destinationCity || 'Holy Shrine' },
      seatNumber: Array.isArray(yb.selectedSeats) && yb.selectedSeats.length > 0
        ? yb.selectedSeats.join(', ')
        : `${yb.seatsBooked || 1} Berth`,
      seatsBooked: yb.seatsBooked || 1,
      mealPreference: yb.mealPreference || 'veg',
      passengerDetails: {
        name: paxNames,
        phone: yb.customerId?.phone || '',
        age: firstPax.age,
        gender: firstPax.gender
      },
      passengers: yb.passengers || [],
      status: isDropped ? 'completed' : isBoarded ? 'boarded' : (yb.status || 'confirmed'),
      isBoarded,
      isDropped,
      boardingOtp: yb.boardingOtp || null,
      exitOtp: yb.exitOtp || null,
      boardedAt: yb.boardedAt || null,
      boardedBy: yb.boardedBy || null,
      droppedAt: yb.droppedAt || null,
      droppedBy: yb.droppedBy || null,
      travelDate: pkg.startDate || yb.createdAt,
      createdAt: yb.createdAt
    };
  });

  const unifiedManifest = [...normalizedYatras, ...normalizedSegments].sort((a, b) => {
    const aBoarded = a.isBoarded ? 1 : 0;
    const bBoarded = b.isBoarded ? 1 : 0;
    if (aBoarded !== bBoarded) return bBoarded - aBoarded;
    return new Date(b.boardedAt || b.createdAt || 0) - new Date(a.boardedAt || a.createdAt || 0);
  });

  return {
    buses,
    segments: normalizedSegments,
    yatraManifest: normalizedYatras,
    unifiedManifest
  };
};
