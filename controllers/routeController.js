// ==================== controllers/routeController.js ====================
const Route = require('../models/Route');

// Get all routes
exports.getAllRoutes = async (req, res) => {
  try {
    const routes = await Route.find().populate('ownerId');
    res.status(200).json({ success: true, routes });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get route by ID
exports.getRouteById = async (req, res) => {
  try {
    const route = await Route.findById(req.params.id).populate('ownerId');
    if (!route) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }
    res.status(200).json({ success: true, route });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get schedule
exports.getSchedule = async (req, res) => {
  try {
    const route = await Route.findById(req.params.routeId);
    if (!route) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }
    res.status(200).json({ success: true, schedule: route.schedule });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Normalize incoming stops so coordinates and sequences always satisfy Route schema
function normalizeRouteStops(stops, fromLocation, toLocation, departureTime = '21:30') {
  const list = Array.isArray(stops) ? stops : [];
  const normalized = list
    .filter((s) => s && (s.name || s.stopName))
    .map((s, idx) => ({
      ...s,
      name: s.name || s.stopName,
      sequence: s.sequence || idx + 1,
      arrivalTime: s.arrivalTime || departureTime,
      departureTime: s.departureTime || departureTime,
      coordinates:
        s.coordinates && typeof s.coordinates.latitude === 'number' && typeof s.coordinates.longitude === 'number'
          ? s.coordinates
          : { latitude: 23.2599 + idx * 0.1, longitude: 77.4126 + idx * 0.1 },
    }));

  if (normalized.length === 0 && (fromLocation?.name || toLocation?.name)) {
    return [
      {
        name: fromLocation?.name || 'Origin',
        district: fromLocation?.district,
        sequence: 1,
        arrivalTime: departureTime,
        departureTime,
        stopType: 'major',
        isPrimaryStop: true,
        coordinates: { latitude: 23.2599, longitude: 77.4126 },
      },
      {
        name: toLocation?.name || 'Destination',
        district: toLocation?.district,
        sequence: 2,
        arrivalTime: '06:00',
        departureTime: '06:00',
        stopType: 'major',
        isPrimaryStop: true,
        coordinates: { latitude: 22.7196, longitude: 75.8577 },
      },
    ];
  }

  return normalized;
}

// Create route
exports.createRoute = async (req, res) => {
  try {
    const {
      routeName,
      busId,
      fromLocation,
      toLocation,
      fromStop,
      toStop,
      distance,
      totalDistance,
      estimatedDuration,
      basePrice,
      pricePerKm,
      customPricing,
      days,
      scheduleType,
      departureTime,
      rounds,
      requiresManualApproval,
      stops,
      ownerId,
    } = req.body;

    const resolvedFrom = fromLocation || (typeof fromStop === 'object' ? fromStop : { name: fromStop || 'Origin' });
    const resolvedTo = toLocation || (typeof toStop === 'object' ? toStop : { name: toStop || 'Destination' });
    const normalizedStops = normalizeRouteStops(stops, resolvedFrom, resolvedTo, departureTime || '21:30');

    const route = new Route({
      routeName: routeName || `${resolvedFrom.name || 'Origin'} - ${resolvedTo.name || 'Destination'}`,
      busId,
      fromLocation: resolvedFrom,
      toLocation: resolvedTo,
      totalDistance: Number(totalDistance ?? distance) || 100,
      estimatedDuration: Number(estimatedDuration) || 240,
      basePrice: Number(basePrice) >= 0 ? Number(basePrice) : 500,
      pricePerKm: Number(pricePerKm) >= 0 ? Number(pricePerKm) : 2,
      customPricing: Array.isArray(customPricing) ? customPricing : [],
      days: Array.isArray(days) ? days : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      scheduleType: scheduleType || 'daily',
      departureTime: departureTime || '21:30',
      rounds: Array.isArray(rounds) ? rounds : undefined,
      requiresManualApproval: Boolean(requiresManualApproval),
      stops: normalizedStops,
      ownerId: ownerId || req.userId,
    });

    await route.save();
    res.status(201).json({ success: true, message: 'Route created', route, data: { route } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Update route
exports.updateRoute = async (req, res) => {
  try {
    const targetId = req.params.id || req.params.routeId;
    const updates = { ...req.body };

    if (typeof updates.isActive === 'boolean') {
      updates.status = updates.isActive ? 'active' : 'inactive';
    }

    const existingRoute = await Route.findById(targetId);
    if (!existingRoute) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }

    if (Array.isArray(updates.stops)) {
      updates.stops = normalizeRouteStops(
        updates.stops,
        updates.fromLocation || existingRoute.fromLocation,
        updates.toLocation || existingRoute.toLocation,
        updates.departureTime || existingRoute.departureTime || '21:30'
      );
    }

    if (updates.departureTime && (updates.stops || existingRoute.stops)?.length > 0) {
      const baseStops = updates.stops || existingRoute.stops;
      const updatedStops = baseStops.map((s, idx) => {
        const stopObj = s.toObject ? s.toObject() : { ...s };
        if (idx === 0) {
          stopObj.departureTime = updates.departureTime;
        }
        return stopObj;
      });
      updates.stops = updatedStops;
    }

    const route = await Route.findByIdAndUpdate(targetId, updates, { new: true, runValidators: true });

    res.status(200).json({
      success: true,
      message: 'Route updated successfully',
      data: { route },
      route
    });
  } catch (error) {
    console.error('Update route error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Update route status
exports.updateRouteStatus = async (req, res) => {
  try {
    const targetId = req.params.id || req.params.routeId;
    const { isActive, status } = req.body;

    const newIsActive = typeof isActive === 'boolean' ? isActive : (status === 'active');
    const newStatus = status || (newIsActive ? 'active' : 'inactive');

    const route = await Route.findByIdAndUpdate(
      targetId,
      { isActive: newIsActive, status: newStatus },
      { new: true }
    );

    if (!route) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }

    res.status(200).json({
      success: true,
      message: `Route status updated to ${newStatus}`,
      data: { route },
      route
    });
  } catch (error) {
    console.error('Update route status error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Delete route
exports.deleteRoute = async (req, res) => {
  try {
    const route = await Route.findByIdAndDelete(req.params.id);
    if (!route) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }
    res.status(200).json({ success: true, message: 'Route deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Add stop to route
exports.addStop = async (req, res) => {
  try {
    const { stopName, stopLocation, arrivalTime, departureTime } = req.body;
    
    const route = await Route.findByIdAndUpdate(
      req.params.id,
      {
        $push: {
          stops: { stopName, stopLocation, arrivalTime, departureTime }
        }
      },
      { new: true }
    );
    
    if (!route) {
      return res.status(404).json({ success: false, message: 'Route not found' });
    }
    
    res.status(200).json({ success: true, message: 'Stop added', route });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
