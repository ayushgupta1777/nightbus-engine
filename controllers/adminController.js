// ==================== controllers/adminController.js ====================
const User = require('../models/User');
const Journey = require('../models/Journey');
const Bus = require('../models/Bus');
const Route = require('../models/Route');
const Segment = require('../models/Segment');
const ServiceProvider = require('../models/ServiceProvider');
const ServiceCategory = require('../models/ServiceCategory');
const Settlement = require('../models/Settlement');
const GlobalAnnouncement = require('../models/GlobalAnnouncement');
const VendorProduct = require('../models/VendorProduct');
const FoodOrder = require('../models/FoodOrder');
const { sendBroadcastNotification } = require('../utils/notifications');

// Get all users
exports.getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select('-password');
    res.status(200).json({ success: true, users });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get user details
exports.getUserDetails = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    res.status(200).json({ success: true, user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Update user
exports.updateUser = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, req.body, { new: true });
    res.status(200).json({ success: true, message: 'User updated', user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Delete user (Complete Hard Delete)
exports.deleteUser = async (req, res) => {
  try {
    const userId = req.params.id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const mongoose = require('mongoose');
    
    // Depending on role, delete associated data
    if (user.role === 'customer') {
      try { await mongoose.model('Journey').deleteMany({ customerId: userId }); } catch(e){}
      try { await mongoose.model('Segment').deleteMany({ passengerId: userId }); } catch(e){}
      try { await mongoose.model('FoodOrder').deleteMany({ passengerId: userId }); } catch(e){}
      try { await mongoose.model('RentalRequest').deleteMany({ userId: userId }); } catch(e){}
      try { await mongoose.model('RentalMatch').deleteMany({ customerId: userId }); } catch(e){}
      try { await mongoose.model('Review').deleteMany({ userId: userId }); } catch(e){}
      try { await mongoose.model('Wallet').findOneAndDelete({ userId: userId }); } catch(e){}
      try { await mongoose.model('WalletTransaction').deleteMany({ userId: userId }); } catch(e){}
    } else if (user.role === 'owner') {
      try { await mongoose.model('Bus').deleteMany({ ownerId: userId }); } catch(e){}
      try { await mongoose.model('Route').deleteMany({ ownerId: userId }); } catch(e){}
      try { await mongoose.model('OwnerRouteConfig').deleteMany({ ownerId: userId }); } catch(e){}
      try { await mongoose.model('RentalService').deleteMany({ ownerId: userId }); } catch(e){}
      try { await mongoose.model('RentalMatch').deleteMany({ ownerId: userId }); } catch(e){}
      try { await mongoose.model('Settlement').deleteMany({ vendorId: userId }); } catch(e){}
    } else if (user.role === 'vendor') {
      try { await mongoose.model('VendorProduct').deleteMany({ vendorId: userId }); } catch(e){}
      try { await mongoose.model('FoodVendor').deleteMany({ userId: userId }); } catch(e){}
      try { await mongoose.model('VendorOrder').deleteMany({ vendorId: userId }); } catch(e){}
      try { await mongoose.model('Settlement').deleteMany({ vendorId: userId }); } catch(e){}
    } else if (user.role === 'staff') {
      try { await mongoose.model('StaffAssignment').deleteMany({ staffId: userId }); } catch(e){}
    }
    
    // Global deletions for any user
    try { await mongoose.model('Notification').deleteMany({ userId: userId }); } catch(e){}
    try { await mongoose.model('Chat').deleteMany({ $or: [{ participant1: userId }, { participant2: userId }] }); } catch(e){}

    // Finally delete the user
    await User.findByIdAndDelete(userId);

    res.status(200).json({ success: true, message: 'User and all associated data completely deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get all bookings
exports.getAllBookings = async (req, res) => {
  try {
    const bookings = await Journey.find().populate('customerId').populate('segments');
    res.status(200).json({ success: true, bookings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get booking details
exports.getBookingDetails = async (req, res) => {
  try {
    const booking = await Journey.findById(req.params.id).populate('customerId').populate('segments');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    res.status(200).json({ success: true, booking });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get all buses
exports.getAllBuses = async (req, res) => {
  try {
    const buses = await Bus.find().populate('ownerId', 'name companyName email phone').sort('-createdAt');
    res.status(200).json({ success: true, buses });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get pending bus document verifications (24-72h manual SLA queue)
exports.getPendingBusVerifications = async (req, res) => {
  try {
    const buses = await Bus.find({
      verificationStatus: { $in: ['pending_approval', 'rejected'] }
    })
      .populate('ownerId', 'name companyName email phone')
      .sort('-createdAt');
    res.status(200).json({ success: true, count: buses.length, buses });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Approve or reject bus registration after 24-72h manual RC / Chassis / Insurance verification
exports.verifyBusRegistration = async (req, res) => {
  try {
    const { id } = req.params;
    const { decision, reason } = req.body; // 'approve' | 'reject'
    const bus = await Bus.findById(id);
    if (!bus) return res.status(404).json({ success: false, message: 'Bus not found' });

    if (decision === 'reject') {
      bus.verificationStatus = 'rejected';
      bus.isActive = false;
      bus.rejectionReason = reason || 'Document details mismatch (RC / Chassis / Insurance). Please re-submit.';
    } else {
      bus.verificationStatus = 'approved';
      bus.isActive = true;
      bus.verifiedAt = new Date();
      bus.verifiedBy = req.userId;
      bus.rejectionReason = '';
    }
    await bus.save();
    res.status(200).json({
      success: true,
      message: decision === 'reject' ? 'Bus registration rejected' : 'Bus verified & approved live on dashboard!',
      bus
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get all routes
exports.getAllRoutes = async (req, res) => {
  try {
    const routes = await Route.find().populate('ownerId');
    res.status(200).json({ success: true, routes });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get analytics
exports.getAnalytics = async (req, res) => {
  try {
    const totalUsers = await User.countDocuments();
    const totalBookings = await Journey.countDocuments();
    const totalBuses = await Bus.countDocuments();
    const totalRoutes = await Route.countDocuments();
    
    const totalRevenue = (await Journey.aggregate([
      { $group: { _id: null, total: { $sum: '$totalAmount' } } }
    ]))[0]?.total || 0;
    
    res.status(200).json({ 
      success: true, 
      analytics: {
        totalUsers,
        totalBookings,
        totalBuses,
        totalRoutes,
        totalRevenue
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Get transactions
exports.getTransactions = async (req, res) => {
  try {
    // TODO: Implement transaction history
    res.status(200).json({ success: true, transactions: [] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Verify vendor
exports.verifyVendor = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.vendorId,
      { isVerified: true },
      { new: true }
    );
    res.status(200).json({ success: true, message: 'Vendor verified', user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Verify owner
exports.verifyOwner = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.ownerId,
      { isVerified: true },
      { new: true }
    );
    res.status(200).json({ success: true, message: 'Owner verified', user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
// Block/Unblock user
exports.updateUserStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body;
    
    if (isActive === undefined) return res.status(400).json({ success: false, message: 'isActive status required' });

    const user = await User.findByIdAndUpdate(id, { isActive }, { new: true }).select('-password');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    
    res.status(200).json({ success: true, message: `User ${isActive ? 'unblocked' : 'blocked'}`, user });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Approve/Reject provider
exports.updateProviderApproval = async (req, res) => {
  try {
    const { providerId } = req.params;
    const { isApproved } = req.body;
    
    const provider = await ServiceProvider.findByIdAndUpdate(providerId, { isApproved }, { new: true });
    if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });
    
    res.status(200).json({ success: true, message: `Provider ${isApproved ? 'approved' : 'rejected'}`, provider });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Category management
exports.addCategory = async (req, res) => {
  try {
    const category = new ServiceCategory(req.body);
    await category.save();
    res.status(201).json({ success: true, data: category });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getAllCategories = async (req, res) => {
  try {
    const categories = await ServiceCategory.find();
    res.status(200).json({ success: true, data: categories });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteCategory = async (req, res) => {
  try {
    await ServiceCategory.findByIdAndDelete(req.params.id);
    res.status(200).json({ success: true, message: 'Category deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * ==================== GLOBAL ANNOUNCEMENTS ====================
 */

exports.sendGlobalBroadcast = async (req, res) => {
  try {
    const { title, body, targetRoles } = req.body;
    const adminId = req.userId || req.user?._id;

    if (!adminId) {
      return res.status(401).json({ success: false, message: 'Admin identification required' });
    }

    if (!title || !body) {
      return res.status(400).json({ success: false, message: 'Title and body are required' });
    }

    const announcement = await sendBroadcastNotification({
      title,
      body,
      targetRoles: targetRoles || ['all'],
      adminId
    });

    res.status(201).json({ 
      success: true, 
      message: 'Global broadcast sent successfully',
      announcement 
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getGlobalAnnouncements = async (req, res) => {
  try {
    const announcements = await GlobalAnnouncement.find().sort({ createdAt: -1 }).limit(50);
    res.status(200).json({ success: true, announcements });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * ==================== FINANCE & SETTLEMENTS ====================
 */

exports.getAllSettlements = async (req, res) => {
  try {
    const { status } = req.query;
    const query = status ? { status } : {};
    
    const settlements = await Settlement.find(query)
      .populate('ownerId', 'name phone')
      .sort({ createdAt: -1 });
      
    res.status(200).json({ success: true, settlements });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateSettlementStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, transactionId, notes } = req.body;
    
    const settlement = await Settlement.findById(id);
    if (!settlement) return res.status(404).json({ success: false, message: 'Settlement not found' });

    if (settlement.status === 'cancelled' || settlement.status === 'paid') {
      return res.status(400).json({ success: false, message: 'Settlement is already finalized' });
    }

    if (status === 'cancelled') {
      const Wallet = require('../models/Wallet');
      await Wallet.atomicCredit(settlement.ownerId, settlement.amount, {
        transactionId: `PAYOUT_REJ_${settlement._id.toString()}`,
        source: 'money_added',
        description: `Refund: Payout request of ₹${settlement.amount} rejected by admin`
      });
    }

    settlement.status = status;
    if (transactionId) settlement.transactionId = transactionId;
    if (notes) settlement.notes = notes;
    settlement.processedBy = req.userId;
    if (status === 'paid') {
      settlement.paidAt = new Date();
    }

    await settlement.save();
    
    res.status(200).json({ success: true, message: 'Settlement updated', settlement });
  } catch (error) {
    console.error('Update Settlement Status Error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * ==================== MARKETPLACE & FOOD ====================
 */

exports.getAllProducts = async (req, res) => {
  try {
    const products = await VendorProduct.find().populate('vendorId', 'name phone');
    res.status(200).json({ success: true, products });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.toggleProductStatus = async (req, res) => {
  try {
    const { productId } = req.params;
    const { isAvailable } = req.body;
    
    const product = await VendorProduct.findByIdAndUpdate(productId, { isAvailable }, { new: true });
    res.status(200).json({ success: true, message: 'Product status updated', product });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getGlobalFoodStats = async (req, res) => {
  try {
    const totalOrders = await FoodOrder.countDocuments();
    const pendingOrders = await FoodOrder.countDocuments({ status: 'pending' });
    const totalRevenue = await FoodOrder.aggregate([
      { $match: { status: 'delivered' } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } }
    ]);

    res.status(200).json({
      success: true,
      stats: {
        totalOrders,
        pendingOrders,
        deliveredRevenue: totalRevenue[0]?.total || 0
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};


/**
 * ==================== PLATFORM STATS ====================
 */

exports.getPlatformStats = async (req, res) => {
  try {
    const totalUsers = await User.countDocuments();
    
    const revenueResult = await Journey.aggregate([
      { $match: { paymentStatus: "completed" } },
      { $group: { _id: null, total: { $sum: "$totalAmount" } } }
    ]);
    const totalRevenue = revenueResult.length > 0 ? revenueResult[0].total : 0;
    
    let activeTrips = 0;
    try {
      const TripTimeline = require("../models/TripTimeline");
      activeTrips = await TripTimeline.countDocuments({ status: { $in: ["scheduled", "boarding", "running"] } });
    } catch (e) {
      // Ignore
    }

    res.status(200).json({
      success: true,
      stats: {
        totalRevenue,
        activeTrips,
        totalUsers,
        serviceStatus: "Healthy"
      }
    });
  } catch (error) {
    console.error("Platform Stats Error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};
