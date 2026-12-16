// ==================== utils/cancellationPolicies.js ====================
// Canonical policy bundles shared with web frontend so displayed slabs and
// backend automated wallet refunds match 100%.

const ADMIN_POLICY_BUNDLES = {
  pol_flex_standard: {
    id: 'pol_flex_standard',
    name: 'Flexi Saver Multi-Tier Policy',
    slabs: [
      { minHours: 24, maxHours: null, label: 'More than 24 hrs before departure', refundPercent: 90 },
      { minHours: 12, maxHours: 24, label: '12 to 24 hrs before departure', refundPercent: 75 },
      { minHours: 4, maxHours: 12, label: '4 to 12 hrs before departure', refundPercent: 50 },
      { minHours: 0, maxHours: 4, label: 'Less than 4 hrs / After departure', refundPercent: 0 },
    ],
  },
  pol_pilgrim_easy: {
    id: 'pol_pilgrim_easy',
    name: 'Pilgrim & Yatra Easy Cancel Shield',
    slabs: [
      { minHours: 48, maxHours: null, label: '48+ hrs before journey start', refundPercent: 100 },
      { minHours: 24, maxHours: 48, label: '24 to 48 hrs before journey start', refundPercent: 85 },
      { minHours: 6, maxHours: 24, label: '6 to 24 hrs before journey start', refundPercent: 60 },
      { minHours: 0, maxHours: 6, label: 'Under 6 hrs before journey start', refundPercent: 25 },
    ],
  },
  pol_strict_peak: {
    id: 'pol_strict_peak',
    name: 'Peak Express Saver (Strict)',
    slabs: [
      { minHours: 72, maxHours: null, label: 'More than 72 hrs before departure', refundPercent: 70 },
      { minHours: 24, maxHours: 72, label: '24 to 72 hrs before departure', refundPercent: 40 },
      { minHours: 0, maxHours: 24, label: 'Within 24 hrs of departure', refundPercent: 0 },
    ],
  },
};

const getPolicyById = (policyId, defaultId = 'pol_pilgrim_easy') => {
  return ADMIN_POLICY_BUNDLES[policyId] || ADMIN_POLICY_BUNDLES[defaultId] || ADMIN_POLICY_BUNDLES.pol_pilgrim_easy;
};

const combineDateAndTime = (dateInput, timeStr = '06:00 AM') => {
  if (!dateInput) return null;
  const base = new Date(dateInput);
  if (Number.isNaN(base.getTime())) return null;

  if (typeof timeStr === 'string' && timeStr.trim()) {
    const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
    if (match) {
      let hours = Number(match[1]);
      const mins = Number(match[2]);
      const mer = (match[3] || '').toUpperCase();
      if (mer === 'PM' && hours < 12) hours += 12;
      if (mer === 'AM' && hours === 12) hours = 0;
      const combined = new Date(base);
      combined.setHours(hours, mins, 0, 0);
      // If startDate already carried a specific non-midnight UTC timestamp in tests, preserve the exact timestamp
      if (base.getUTCHours() === 0 && base.getUTCMinutes() === 0 && base.getUTCSeconds() === 0) {
        return combined;
      }
    }
  }
  return base;
};

const calculateRefundBreakdown = ({
  policyId,
  totalAmount = 0,
  departureDate,
  departureTime = '06:00 AM',
  cancellationDate = new Date(),
  defaultPolicyId = 'pol_pilgrim_easy',
}) => {
  const policy = getPolicyById(policyId, defaultPolicyId);
  const amount = Math.max(0, Number(totalAmount) || 0);
  const cancelAt = new Date(cancellationDate);
  const depAt = combineDateAndTime(departureDate, departureTime);

  const rawHours = depAt ? (depAt.getTime() - cancelAt.getTime()) / (1000 * 60 * 60) : 72;
  const hoursRemaining = Math.max(0, Math.round(rawHours));

  let matchedSlab = null;
  if (rawHours < 0) {
    matchedSlab = { label: 'After departure (No refund)', refundPercent: 0 };
  } else {
    const sorted = [...policy.slabs].sort((a, b) => (b.minHours || 0) - (a.minHours || 0));
    matchedSlab =
      sorted.find((s) => rawHours >= (s.minHours || 0)) ||
      sorted[sorted.length - 1] ||
      { label: 'No refund window', refundPercent: 0 };
  }

  const refundPercent = Number(matchedSlab?.refundPercent || 0);
  const refundAmount = Math.round((amount * refundPercent) / 100);
  const cancellationFee = Math.max(0, amount - refundAmount);

  return {
    policy,
    hoursRemaining,
    matchedSlab,
    refundPercent,
    originalAmount: amount,
    cancellationFee,
    refundAmount,
  };
};

module.exports = {
  ADMIN_POLICY_BUNDLES,
  getPolicyById,
  calculateRefundBreakdown,
};
