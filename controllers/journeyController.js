// ==================== controllers/journeyController.js (ENHANCED) ====================
const Route = require('../models/Route');
const Bus = require('../models/Bus');
const User = require('../models/User');
const Segment = require('../models/Segment');
const Journey = require('../models/Journey');

/**
 * Smart Location Token Extraction
 * Extracts main city/town names from long addresses or Google Places descriptions
 */
function extractLocationTokens(locationStr) {
  if (!locationStr) return [];
  const ignoredWords = new Set([
    'bus', 'stand', 'isbt', 'junction', 'jn', 'road', 'chowk', 'mission',
    'india', 'madhya', 'pradesh', 'mp', 'up', 'state', 'district', 'dist', 'city'
  ]);
  const parts = locationStr
    .split(/[,/\-\s]+/)
    .map(w => w.trim())
    .filter(w => w.length >= 3 && !ignoredWords.has(w.toLowerCase()));
  
  if (parts.length === 0) {
    return [locationStr.trim()];
  }
  return parts;
}

/**
 * Smart Stop Matching
 * Matches a route stop against a customer's searched location string or tokens
 */
function findStopIndex(route, locationStr) {
  if (!route || !route.stops || !locationStr) return -1;
  const rawLower = locationStr.toLowerCase().trim();
  const tokens = extractLocationTokens(locationStr);

  return route.stops.findIndex(stop => {
    const stopName = (stop.name || '').toLowerCase();
    const stopVillage = (stop.village || '').toLowerCase();
    const stopDistrict = (stop.district || '').toLowerCase();

    // 1. Direct substring match
    if (stopName.includes(rawLower) || rawLower.includes(stopName)) return true;
    if (stopVillage && (stopVillage.includes(rawLower) || rawLower.includes(stopVillage))) return true;

    // 2. Significant Token Match (e.g. "Katni", "Jabalpur", "Bhopal", "Indore")
    return tokens.some(token => {
      const tok = token.toLowerCase();
      if (stopName.includes(tok) || tok.includes(stopName)) return true;
      if (stopVillage && (stopVillage.includes(tok) || tok.includes(stopVillage))) return true;
      if (stopDistrict && (stopDistrict.includes(tok) || tok.includes(stopDistrict))) return true;
      if (Array.isArray(stop.aliases) && stop.aliases.some(a => a.toLowerCase().includes(tok))) return true;
      return false;
    });
  });
}

/**
 * Flexible Day Matching Query
 * Matches routes operating on the specific day, daily, or everyday
 */
function getDayMatchQuery(dayName) {
  return {
    isActive: true,
    $or: [
      { days: dayName },
      { days: { $size: 0 } },
      { scheduleType: 'daily' },
      { days: { $in: ['Daily', 'all', 'All', 'Everyday'] } },
      { days: { $exists: false } }
    ]
  };
}

/**
 * SMART JOURNEY SEARCH
 * - Finds direct routes
 * - Automatically generates 2-3 segment connecting routes
 * - Validates buffer times (30-60 minutes minimum)
 * - Presents connecting journey as single card to customer
 * - Creates internal segments for each bus leg
 */
exports.searchJourneys = async (req, res) => {
  try {
    const { from, to, date, passengers } = req.body;

    if (!from || !to || !date || !passengers) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: from, to, date, passengers'
      });
    }

    const travelDate = new Date(date);
    const dayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][
      travelDate.getDay()
    ];

    const journeys = [];

    // 1. SEARCH DIRECT ROUTES
    console.log(`[JOURNEY SEARCH] Searching direct routes: ${from} -> ${to}`);
    const directJourneys = await findDirectJourneys(from, to, dayName, passengers);
    journeys.push(...directJourneys);

    // 2. SEARCH 2-SEGMENT CONNECTING ROUTES
    console.log(`[JOURNEY SEARCH] Searching 2-segment routes...`);
    const twoSegmentJourneys = await findConnectingJourneys(
      from,
      to,
      dayName,
      passengers,
      2
    );
    journeys.push(...twoSegmentJourneys);

    // 3. SEARCH 3-SEGMENT CONNECTING ROUTES
    console.log(`[JOURNEY SEARCH] Searching 3-segment routes...`);
    const threeSegmentJourneys = await findConnectingJourneys(
      from,
      to,
      dayName,
      passengers,
      3
    );
    journeys.push(...threeSegmentJourneys);

    // 4. SORT BY PRICE, THEN BY SEGMENTS, THEN BY DURATION
    journeys.sort((a, b) => {
      if (a.totalPrice !== b.totalPrice) {
        return a.totalPrice - b.totalPrice;
      }
      if (a.segments !== b.segments) {
        return a.segments - b.segments;
      }
      return a.totalDurationMinutes - b.totalDurationMinutes;
    });

    // 5. IF NO JOURNEYS FOUND, SUGGEST NEXT AVAILABLE
    let suggestedDate = null;
    if (journeys.length === 0) {
      suggestedDate = await findNextAvailableDate(from, to, travelDate);
    }

    res.json({
      success: true,
      count: journeys.length,
      journeys: journeys.slice(0, 10), // Top 10 results
      suggestion:
        suggestedDate && journeys.length === 0
          ? {
            message: `No buses available on ${date}`,
            nextAvailableDate: suggestedDate,
            hint: 'Earliest available bus on this route'
          }
          : null
    });
  } catch (error) {
    console.error('[JOURNEY SEARCH ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Find direct journeys (single bus, no transfers)
 */
async function findDirectJourneys(from, to, dayName, passengers) {
  const journeys = [];

  try {
    // Find routes that have both from and to
    const directRoutes = await Route.find(getDayMatchQuery(dayName)).populate({
      path: 'busId',
      populate: { path: 'ownerId', select: 'ownerSettings' }
    });

    for (const route of directRoutes) {
      if (!route || !route.busId) continue;
      const fromIndex = findStopIndex(route, from);
      const toIndex = findStopIndex(route, to);

      if (fromIndex !== -1 && toIndex !== -1 && fromIndex < toIndex) {
        // Loop through each active round (with fallback to default round if rounds array is empty)
        let roundsToUse = route.rounds;
        if (!roundsToUse || roundsToUse.length === 0) {
          roundsToUse = [{
            startTime: route.departureTime || route.stops[0]?.departureTime || '07:00',
            roundLabel: 'Standard Round',
            isActive: true
          }];
        }
        for (const round of roundsToUse) {
          if (!round.isActive) continue;

          // Calculate the time offset between the master stop time and this round's start time
          const firstStopDep = route.stops[0].departureTime;
          const roundStart = round.startTime;
          const offsetMinutes = getTimeDifferenceMinutes(firstStopDep, roundStart);

          // Adjust times for this specific round
          const departureTime = adjustTimeByMinutes(route.stops[fromIndex].departureTime, offsetMinutes);
          const arrivalTime = adjustTimeByMinutes(route.stops[toIndex].arrivalTime, offsetMinutes);

          // Check seat availability specifically for THIS round
          const bookedSeats = await Segment.countDocuments({
            routeId: route._id,
            roundStartTime: round.startTime, // Round-specific check
            status: { $in: ['confirmed', 'boarded', 'completed'] }
          });

          const availableSeats = route.busId.totalSeats - bookedSeats;

          if (availableSeats >= passengers) {
            const basePrice = calculateSegmentPrice(route, fromIndex, toIndex);
            
            // Get auto-confirm from owner settings
            const autoConfirm = route.busId.ownerId?.ownerSettings?.autoConfirmBookings ?? true;

            journeys.push({
              journeyId: `DIRECT-${route._id}-${round.startTime}-${Date.now()}`,
              type: 'direct',
              segments: 1,
              roundLabel: round.roundLabel || `Round at ${round.startTime}`,
              roundStartTime: round.startTime,
              autoConfirm,
              legs: [
                {
                  segmentNumber: 1,
                  routeId: route._id,
                  busId: route.busId._id,
                  chassisNumber: route.busId.chassisNumber,
                  busType: route.busId.busType || 'Standard',
                  layoutPreset: route.busId.layoutPreset || '',
                  totalSeats: route.busId.totalSeats || 40,
                  seatConfiguration: route.busId.seatConfiguration || [],
                  busNumber: route.busId.busNumber || route.busId.registrationNumber || route.busId.chassisNumber,
                  busName: route.busId.busName || route.busId.ownerId?.ownerSettings?.businessName || 'Night Bus Travels',
                  photos: route.busId.photos || [],
                  from,
                  to,
                  departureTime,
                  arrivalTime,
                  roundStartTime: round.startTime,
                  duration: calculateDuration(departureTime, arrivalTime),
                  durationMinutes: getTimeDifferenceMinutes(departureTime, arrivalTime),
                  availableSeats,
                  pricePerPerson: basePrice,
                  totalPrice: basePrice * passengers,
                  autoConfirm,
                  amenities: route.busId.amenities || []
                }
              ],
              totalPrice: basePrice * passengers,
              totalDurationMinutes: getTimeDifferenceMinutes(departureTime, arrivalTime),
              availability: availableSeats,
              stops: {
                count: route.stops.length,
                intermediate: route.stops
                  .slice(fromIndex + 1, toIndex)
                  .map(s => s.name)
              }
            });
          }
        }
      }
    }

    console.log(
      `[DIRECT JOURNEYS] Found ${journeys.length} direct routes: ${from} -> ${to}`
    );
    return journeys;
  } catch (error) {
    console.error('[DIRECT JOURNEY ERROR]', error);
    return journeys;
  }
}

/**
 * Find connecting journeys (2 or 3 segments)
 */
async function findConnectingJourneys(
  from,
  to,
  dayName,
  passengers,
  maxSegments
) {
  const journeys = [];

  try {
    if (maxSegments === 2) {
      // Find 2-segment journeys (A -> B -> C)
      const intermediates = await findIntermediateStops(from, to, dayName);

      for (const intermediate of intermediates) {
        const leg1 = await findLegs(from, intermediate, dayName, passengers);
        const leg2 = await findLegs(intermediate, to, dayName, passengers);

        for (const route1 of leg1) {
          for (const route2 of leg2) {
            // Validate buffer time (30-60 minutes)
            const bufferMinutes = getTimeDifferenceMinutes(
              route1.arrivalTime,
              route2.departureTime
            );

            if (bufferMinutes >= 30 && bufferMinutes <= 180) {
              const totalPrice =
                (route1.pricePerPerson + route2.pricePerPerson) * passengers;
              const totalDuration = calculateDuration(
                route1.departureTime,
                route2.arrivalTime
              );

              journeys.push({
                journeyId: `2SEG-${route1.routeId}-${route2.routeId}-${Date.now()}`,
                type: 'connecting',
                segments: 2,
                legs: [
                  {
                    segmentNumber: 1,
                    ...route1,
                    totalPrice: route1.pricePerPerson * passengers
                  },
                  {
                    segmentNumber: 2,
                    ...route2,
                    totalPrice: route2.pricePerPerson * passengers,
                    bufferTime: bufferMinutes,
                    bufferWarning:
                      bufferMinutes < 45
                        ? 'Tight connection - only ' + bufferMinutes + ' mins'
                        : null
                  }
                ],
                totalPrice,
                totalDurationMinutes: getTimeDifferenceMinutes(
                  route1.departureTime,
                  route2.arrivalTime
                ),
                connectionPoint: intermediate,
                bufferMinutes,
                availability: Math.min(route1.availableSeats, route2.availableSeats)
              });
            }
          }
        }
      }
    } else if (maxSegments === 3) {
      // Find 3-segment journeys (A -> B -> C -> D)
      const firstLegs = await findLegs(from, null, dayName, passengers);

      for (const leg1 of firstLegs) {
        const secondLegs = await findLegs(leg1.to, null, dayName, passengers);

        for (const leg2 of secondLegs) {
          // Check first buffer
          const buffer1 = getTimeDifferenceMinutes(
            leg1.arrivalTime,
            leg2.departureTime
          );

          if (buffer1 >= 30 && buffer1 <= 180) {
            const finalLegs = await findLegs(leg2.to, to, dayName, passengers);

            for (const leg3 of finalLegs) {
              const buffer2 = getTimeDifferenceMinutes(
                leg2.arrivalTime,
                leg3.departureTime
              );

              if (buffer2 >= 30 && buffer2 <= 180) {
                const totalPrice =
                  (leg1.pricePerPerson +
                    leg2.pricePerPerson +
                    leg3.pricePerPerson) *
                  passengers;

                journeys.push({
                  journeyId: `3SEG-${leg1.routeId}-${leg2.routeId}-${leg3.routeId}-${Date.now()}`,
                  type: 'connecting',
                  segments: 3,
                  legs: [
                    {
                      segmentNumber: 1,
                      ...leg1,
                      totalPrice: leg1.pricePerPerson * passengers
                    },
                    {
                      segmentNumber: 2,
                      ...leg2,
                      totalPrice: leg2.pricePerPerson * passengers,
                      bufferTime: buffer1
                    },
                    {
                      segmentNumber: 3,
                      ...leg3,
                      totalPrice: leg3.pricePerPerson * passengers,
                      bufferTime: buffer2
                    }
                  ],
                  totalPrice,
                  totalDurationMinutes: getTimeDifferenceMinutes(
                    leg1.departureTime,
                    leg3.arrivalTime
                  ),
                  connectionPoints: [leg1.to, leg2.to],
                  bufferMinutes: [buffer1, buffer2]
                });
              }
            }
          }
        }
      }
    }

    console.log(
      `[CONNECTING JOURNEYS] Found ${journeys.length} ${maxSegments}-segment routes`
    );
    return journeys;
  } catch (error) {
    console.error('[CONNECTING JOURNEY ERROR]', error);
    return journeys;
  }
}

/**
 * Find individual route legs
 */
async function findLegs(from, to, dayName, passengers) {
  const legs = [];

  try {
    const routes = await Route.find(getDayMatchQuery(dayName)).populate({
      path: 'busId',
      populate: { path: 'ownerId', select: 'ownerSettings' }
    });

    for (const route of routes) {
      if (!route || !route.busId) continue;
      const fromIndex = findStopIndex(route, from);
      if (fromIndex === -1) continue;

      let toIndex = -1;
      if (to) {
        toIndex = findStopIndex(route, to);
        if (toIndex === -1 || toIndex <= fromIndex) continue;
      } else {
        // Return all possible destinations from this stop
        for (let i = fromIndex + 1; i < route.stops.length; i++) {
          const toName = route.stops[i].name;
          const bookedSeats = await Segment.countDocuments({
            routeId: route._id,
            status: { $in: ['confirmed', 'boarded', 'completed'] }
          });

          const availableSeats = route.busId.totalSeats - bookedSeats;

          if (availableSeats >= passengers) {
            legs.push({
              routeId: route._id,
              busId: route.busId._id,
              chassisNumber: route.busId.chassisNumber,
              busType: route.busId.busType || 'Standard',
              busNumber: route.busId.busNumber || route.busId.registrationNumber || route.busId.chassisNumber,
              busName: route.busId.busName || route.busId.ownerId?.ownerSettings?.businessName || 'Night Bus Travels',
              photos: route.busId.photos || [],
              from,
              to: toName,
              departureTime: route.stops[fromIndex].departureTime,
              arrivalTime: route.stops[i].arrivalTime,
              duration: calculateDuration(
                route.stops[fromIndex].departureTime,
                route.stops[i].arrivalTime
              ),
              durationMinutes: getTimeDifferenceMinutes(
                route.stops[fromIndex].departureTime,
                route.stops[i].arrivalTime
              ),
              availableSeats,
              pricePerPerson: calculateSegmentPrice(route, fromIndex, i),
              amenities: route.busId.amenities || []
            });
          }
        }
        return legs;
      }

      const bookedSeats = await Segment.countDocuments({
        routeId: route._id,
        status: { $in: ['confirmed', 'boarded', 'completed'] }
      });
      const availableSeats = route.busId.totalSeats - bookedSeats;

      if (availableSeats >= passengers) {
        // Iterate through rounds (with fallback to default round if rounds array is empty)
        let roundsToUse = route.rounds;
        if (!roundsToUse || roundsToUse.length === 0) {
          roundsToUse = [{
            startTime: route.departureTime || route.stops[0]?.departureTime || '07:00',
            roundLabel: 'Standard Round',
            isActive: true
          }];
        }
        for (const round of roundsToUse) {
          if (!round.isActive) continue;

          const firstStopDep = route.stops[0].departureTime;
          const offsetMinutes = getTimeDifferenceMinutes(firstStopDep, round.startTime);

          const departureTime = adjustTimeByMinutes(route.stops[fromIndex].departureTime, offsetMinutes);
          const arrivalTime = adjustTimeByMinutes(route.stops[toIndex].arrivalTime, offsetMinutes);

          // Availability check per round
          const bookedInRound = await Segment.countDocuments({
            routeId: route._id,
            roundStartTime: round.startTime,
            status: { $in: ['confirmed', 'boarded', 'completed'] }
          });
          const availableInRound = route.busId.totalSeats - bookedInRound;

          if (availableInRound >= passengers) {
            legs.push({
              routeId: route._id,
              busId: route.busId._id,
              chassisNumber: route.busId.chassisNumber,
              busType: route.busId.busType || 'Standard',
              busNumber: route.busId.busNumber || route.busId.registrationNumber || route.busId.chassisNumber,
              busName: route.busId.busName || route.busId.ownerId?.ownerSettings?.businessName || 'Night Bus Travels',
              photos: route.busId.photos || [],
              from,
              to,
              departureTime,
              arrivalTime,
              roundStartTime: round.startTime,
              duration: calculateDuration(departureTime, arrivalTime),
              durationMinutes: getTimeDifferenceMinutes(departureTime, arrivalTime),
              availableSeats: availableInRound,
              pricePerPerson: calculateSegmentPrice(route, fromIndex, toIndex),
              amenities: route.busId.amenities || []
            });
          }
        }
      }
    }

    return legs;
  } catch (error) {
    console.error('[FIND LEGS ERROR]', error);
    return legs;
  }
}

/**
 * Find next available date for a route
 */
async function findNextAvailableDate(from, to, startDate) {
  try {
    for (let i = 1; i <= 30; i++) {
      // Check next 30 days
      const checkDate = new Date(startDate);
      checkDate.setDate(checkDate.getDate() + i);
      const dayName = [
        'Sun',
        'Mon',
        'Tue',
        'Wed',
        'Thu',
        'Fri',
        'Sat'
      ][checkDate.getDay()];

      const routes = await Route.find(getDayMatchQuery(dayName)).lean();

      for (const route of routes) {
        const fromIdx = findStopIndex(route, from);
        const toIdx = findStopIndex(route, to);
        if (fromIdx !== -1 && toIdx !== -1 && fromIdx < toIdx) {
          return checkDate.toISOString().split('T')[0];
        }
      }
    }

    return null;
  } catch (error) {
    console.error('[NEXT AVAILABLE DATE ERROR]', error);
    return null;
  }
}

/**
 * Find all intermediate stops between two cities
 */
async function findIntermediateStops(from, to, dayName) {
  const intermediates = new Set();

  try {
    const routes = await Route.find(getDayMatchQuery(dayName));

    for (const route of routes) {
      const fromIdx = findStopIndex(route, from);
      const toIdx = findStopIndex(route, to);

      if (fromIdx !== -1 && toIdx !== -1 && fromIdx < toIdx) {
        for (let i = fromIdx + 1; i < toIdx; i++) {
          if (route.stops[i]?.name) {
            intermediates.add(route.stops[i].name);
          }
        }
      }
    }

    return Array.from(intermediates);
  } catch (error) {
    console.error('[INTERMEDIATE STOPS ERROR]', error);
    return [];
  }
}

/**
 * Calculate price for a segment (between two stops)
 */
function calculateSegmentPrice(route, fromIndex, toIndex) {
  try {
    const basePrice = typeof route.basePrice === 'number' && route.basePrice > 0 ? route.basePrice : 500;
    const fromStopName = route.stops?.[fromIndex]?.name;
    const toStopName = route.stops?.[toIndex]?.name;

    // 1. Respect explicit customPricing configured in Route Engine
    if (Array.isArray(route.customPricing) && fromStopName && toStopName) {
      const exact = route.customPricing.find(
        (p) =>
          p.fromStop &&
          p.toStop &&
          p.fromStop.toLowerCase() === fromStopName.toLowerCase() &&
          p.toStop.toLowerCase() === toStopName.toLowerCase()
      );
      if (exact && typeof exact.price === 'number' && exact.price > 0) {
        return exact.price;
      }
    }

    // 2. Full route (first stop to last stop) returns the exact owner basePrice (e.g. ₹50 or ₹10)
    const totalStops = Array.isArray(route.stops) ? route.stops.length : 0;
    if (totalStops >= 2 && fromIndex === 0 && toIndex === totalStops - 1) {
      return basePrice;
    }

    // 3. Partial segment scales proportionally against basePrice instead of inflating above it
    if (totalStops >= 2 && toIndex > fromIndex) {
      const ratio = (toIndex - fromIndex) / Math.max(1, totalStops - 1);
      return Math.max(1, Math.round(basePrice * ratio));
    }

    return basePrice;
  } catch (error) {
    return route.basePrice || 500;
  }
}

/**
 * Calculate time difference in minutes
 */
function getTimeDifferenceMinutes(time1, time2) {
  try {
    const [h1, m1] = time1.split(':').map(Number);
    const [h2, m2] = time2.split(':').map(Number);
    let diff = (h2 * 60 + m2) - (h1 * 60 + m1);

    // Handle overnight journeys
    if (diff < 0) {
      diff += 24 * 60;
    }

    return diff;
  } catch {
    return 0;
  }
}

/**
 * Calculate human-readable duration
 */
function calculateDuration(startTime, endTime) {
  const minutes = getTimeDifferenceMinutes(startTime, endTime);
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;

  if (hours === 0) {
    return `${mins}m`;
  }
  return `${hours}h ${mins}m`;
}

/**
 * Adjust a time string (HH:MM) by a number of minutes
 */
function adjustTimeByMinutes(timeStr, minutes) {
  try {
    const [h, m] = timeStr.split(':').map(Number);
    let totalMinutes = h * 60 + m + minutes;

    // Normalize to 24-hour cycle
    totalMinutes = totalMinutes % (24 * 60);
    if (totalMinutes < 0) totalMinutes += 24 * 60;

    const newH = Math.floor(totalMinutes / 60);
    const newM = totalMinutes % 60;

    return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
  } catch {
    return timeStr;
  }
}


// ==================== ADDITIONAL ENDPOINTS ====================


// Calculate price for a journey
exports.calculatePrice = async (req, res) => {
  try {
    const {
      routeId,
      passengers,
      class: travelClass = 'economy'
    } = req.body;

    const route = await Route.findById(routeId);
    if (!route) {
      return res.status(404).json({
        success: false,
        message: 'Route not found'
      });
    }

    const basePricePerPerson = route.basePrice || 500;
    const classMultiplier = travelClass === 'premium' ? 1.5 : 1;

    const pricePerPerson = basePricePerPerson * classMultiplier;
    const baseTotal = pricePerPerson * (passengers || 1);
    const platformFee = baseTotal * 0.05;
    const taxes = baseTotal * 0.18;
    const finalPrice = baseTotal + platformFee + taxes;

    res.status(200).json({
      success: true,
      pricing: {
        basePrice: baseTotal,
        platformFee: parseFloat(platformFee.toFixed(2)),
        taxes: parseFloat(taxes.toFixed(2)),
        finalPrice: parseFloat(finalPrice.toFixed(2)),
        pricePerPerson: parseFloat(pricePerPerson.toFixed(2))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get journey by ID
exports.getJourneyById = async (req, res) => {
  try {
    const journey = await Journey.findById(req.params.id).populate(
      'segments'
    );
    if (!journey) {
      return res.status(404).json({
        success: false,
        message: 'Journey not found'
      });
    }
    res.status(200).json({ success: true, journey });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get user journeys
exports.getUserJourneys = async (req, res) => {
  try {
    const journeys = await Journey.find({
      customerId: req.params.userId
    }).populate('segments');
    res.status(200).json({ success: true, journeys });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== Add this to controllers/journeyController.js ====================

/**
 * Get recommendations for a cancelled or unavailable journey
 */
const recommendationService = require('../services/recommendationService');

exports.getRecommendations = async (req, res) => {
  try {
    const { from, to, date, passengers } = req.body;
    
    if (!from || !to || !date) {
      return res.status(400).json({
        success: false,
        message: 'Missing required parameters: from, to, date'
      });
    }

    const recommendations = await recommendationService.getSimilarJourneys(from, to, date, passengers || 1);

    res.json({
      success: true,
      recommendations
    });
  } catch (error) {
    console.error('[RECOMMENDATIONS ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get booked seats for a specific route and date
 */
exports.getBookedSeats = async (req, res) => {
  try {
    const { routeId, busId, travelDate, roundStartTime } = req.body;

    if (!routeId || !busId || !travelDate) {
      return res.status(400).json({
        success: false,
        message: 'Missing required parameters: routeId, busId, travelDate'
      });
    }

    const startOfDay = new Date(travelDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(travelDate);
    endOfDay.setHours(23, 59, 59, 999);

    const segQuery = {
      routeId,
      busId,
      travelDate: { $gte: startOfDay, $lte: endOfDay },
      status: { $in: ['confirmed', 'boarded', 'requested'] } // Include requested for pending confirmations
    };
    if (roundStartTime) {
      segQuery.roundStartTime = roundStartTime;
    }

    // Find all segments (bookings) for this route and date
    const segments = await Segment.find(segQuery).select('seatNumber');

    const seatLabels = segments.map(seg => String(seg.seatNumber || '')).filter(Boolean);

    // Extract legacy numeric seat numbers if applicable, alongside exact seat labels
    const bookedSeatNumbers = segments.map(seg => {
      const seatNum = seg.seatNumber;
      if (typeof seatNum === 'string' && seatNum.match(/^\d+[A-D]$/)) {
        const row = parseInt(seatNum.match(/^\d+/)[0]);
        const col = seatNum.charCodeAt(seatNum.length - 1) - 65;
        return (row - 1) * 4 + col + 1;
      }
      const n = parseInt(seatNum);
      return isNaN(n) ? seatNum : n;
    }).filter(Boolean);

    res.json({
      success: true,
      bookedSeats: bookedSeatNumbers,
      seatLabels
    });

  } catch (error) {
    console.error('[BOOKED SEATS ERROR]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  searchJourneys: exports.searchJourneys,
  calculatePrice: exports.calculatePrice,
  getJourneyById: exports.getJourneyById,
  getUserJourneys: exports.getUserJourneys,
  getBookedSeats: exports.getBookedSeats,
  getRecommendations: exports.getRecommendations
};