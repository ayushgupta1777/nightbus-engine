const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../../app');
const Bus = require('../../models/Bus');
const YatraPackage = require('../../models/YatraPackage');
const YatraBooking = require('../../models/YatraBooking');
const Wallet = require('../../models/Wallet');

describe('Yatra Booking Production Lifecycle & Policy Refunds', () => {
  let customerToken;
  let customerId;
  let ownerToken;
  let ownerId;
  let busId;

  beforeEach(async () => {
    const custRes = await request(app).post('/api/auth/register').send({
      name: 'Pilgrim Devotee',
      email: 'pilgrim.prod@example.com',
      phone: '9988776655',
      password: 'Password123!',
      role: 'customer',
    });
    customerToken = custRes.body.data.token;
    customerId = custRes.body.data.user.id || custRes.body.data.user._id;

    await Wallet.create({
      userId: customerId,
      balance: 20000,
      isActive: true,
    });

    const ownerRes = await request(app).post('/api/auth/register').send({
      name: 'Yatra Operator',
      email: 'owner.prod@example.com',
      phone: '8877665544',
      password: 'Password123!',
      role: 'bus_owner',
    });
    ownerToken = ownerRes.body.data.token;
    ownerId = ownerRes.body.data.user.id || ownerRes.body.data.user._id;

    const bus = await Bus.create({
      ownerId,
      busNumber: 'UP-32-YT-4001',
      operatorName: 'Divine Yatras',
      busType: 'AC_Sleeper',
      totalSeats: 40,
      seatLayout: '2+1',
      baseFarePerKm: 3.0,
      status: 'active',
    });
    busId = bus._id;
  });

  test('1. Public package listing works without auth token & string pickupPoints succeed on owner create', async () => {
    const startDate = new Date(Date.now() + 86400000 * 5);
    const endDate = new Date(Date.now() + 86400000 * 10);

    const createRes = await request(app)
      .post('/api/yatra/owner/packages')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        busId,
        title: 'Kashi & Ayodhya Darshan',
        category: 'religious',
        destinationCity: 'Varanasi',
        departurePoint: { city: 'Lucknow', time: '06:00 AM', address: 'Alambagh Bus Stand' },
        pickupPoints: ['Alambagh Main Gate', 'Charbagh Station'],
        dropPoints: ['Kashi Vishwanath Gate', 'Ayodhya Dham'],
        confirmationMode: 'manual',
        cancellationPolicyId: 'pol_strict_peak',
        startDate,
        endDate,
        pricePerPerson: 3000,
        totalSeats: 40,
        status: 'active',
      });

    expect(createRes.statusCode).toBe(201);
    expect(createRes.body.success).toBe(true);
    expect(createRes.body.data.confirmationMode).toBe('manual');
    expect(createRes.body.data.cancellationPolicyId).toBe('pol_strict_peak');
    expect(createRes.body.data.pickupPoints).toEqual(['Alambagh Main Gate', 'Charbagh Station']);

    const pkgId = createRes.body.data._id;

    // Guest browse without Bearer token
    const listRes = await request(app).get('/api/yatra/packages');
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data.some((p) => p._id === pkgId)).toBe(true);

    const detailRes = await request(app).get(`/api/yatra/packages/${pkgId}`);
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.body.data.title).toBe('Kashi & Ayodhya Darshan');
  });

  test('2. Policy-matched automated refund (pol_pilgrim_easy: 24-48h -> 85%) & full vs partial cancellation', async () => {
    // 36 hours before startDate -> pol_pilgrim_easy "24 to 48 hrs before journey start" => 85% refund
    const startDate = new Date(Date.now() + 36 * 60 * 60 * 1000);
    const endDate = new Date(Date.now() + 96 * 60 * 60 * 1000);

    const pkg = await YatraPackage.create({
      ownerId,
      busId,
      title: 'Mathura Vrindavan Weekend',
      category: 'religious',
      destinationCity: 'Vrindavan',
      departurePoint: { city: 'Delhi', address: 'ISBT' },
      startDate,
      endDate,
      pricePerPerson: 1000,
      totalSeats: 40,
      cancellationPolicyId: 'pol_pilgrim_easy',
      confirmationMode: 'auto',
      status: 'active',
    });

    const bookRes = await request(app)
      .post('/api/yatra/book')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        packageId: pkg._id,
        selectedSeats: ['L1', 'L2'],
        passengers: [
          { name: 'Ramesh', age: 52, gender: 'male' },
          { name: 'Suresh', age: 48, gender: 'male' },
        ],
        paymentMethod: 'wallet',
      });

    expect(bookRes.statusCode).toBe(201);
    const bookingId = bookRes.body.data._id;
    expect(bookRes.body.data.status).toBe('confirmed');
    expect(bookRes.body.data.selectedSeats).toEqual(['L1', 'L2']);

    let walletAfterBook = await Wallet.findOne({ userId: customerId });
    expect(walletAfterBook.balance).toBe(18000); // 20000 - 2000

    // Partial cancellation of 1 member (index 1: Suresh, share ₹1000 -> 85% = ₹850 refund)
    const partialRes = await request(app)
      .put(`/api/yatra/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Suresh unwell', cancelledMemberIndices: [1] });

    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.body.isPartialCancel).toBe(true);
    expect(partialRes.body.refundPercent).toBe(85);
    expect(partialRes.body.refundAmount).toBe(850);
    expect(partialRes.body.data.status).toBe('confirmed');
    expect(partialRes.body.data.seatsBooked).toBe(1);
    expect(partialRes.body.data.selectedSeats).toEqual(['L1']);
    expect(partialRes.body.data.passengers).toHaveLength(1);
    expect(partialRes.body.data.passengers[0].name).toBe('Ramesh');

    let walletAfterPartial = await Wallet.findOne({ userId: customerId });
    expect(walletAfterPartial.balance).toBe(18850); // 18000 + 850

    const pkgAfterPartial = await YatraPackage.findById(pkg._id);
    expect(pkgAfterPartial.bookedSeats).toBe(1);

    // Full cancellation of remaining 1 member (₹1000 -> 85% = ₹850 refund)
    const fullRes = await request(app)
      .put(`/api/yatra/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Trip postponed' });

    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.body.isPartialCancel).toBe(false);
    expect(fullRes.body.refundAmount).toBe(850);
    expect(fullRes.body.data.status).toBe('cancelled');
    expect(fullRes.body.data.paymentStatus).toBe('refunded');

    let walletAfterFull = await Wallet.findOne({ userId: customerId });
    expect(walletAfterFull.balance).toBe(19700); // 18850 + 850
    expect(walletAfterFull.totalRefunded).toBe(1700);

    const pkgAfterFull = await YatraPackage.findById(pkg._id);
    expect(pkgAfterFull.bookedSeats).toBe(0);
  });

  test('3. Berth collision prevention + Manual Owner Approval/Rejection with 100% auto-refund', async () => {
    const startDate = new Date(Date.now() + 86400000 * 6);
    const endDate = new Date(Date.now() + 86400000 * 10);

    const pkg = await YatraPackage.create({
      ownerId,
      busId,
      title: 'Dwarka Somnath Royale',
      category: 'religious',
      destinationCity: 'Dwarka',
      departurePoint: { city: 'Ahmedabad', address: 'Paldi' },
      startDate,
      endDate,
      pricePerPerson: 2500,
      totalSeats: 40,
      confirmationMode: 'manual',
      cancellationPolicyId: 'pol_pilgrim_easy',
      status: 'active',
    });

    // Book berth U1 under manual approval mode
    const req1 = await request(app)
      .post('/api/yatra/book')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        packageId: pkg._id,
        selectedSeats: ['U1'],
        passengers: [{ name: 'Meera Bai', age: 60, gender: 'female' }],
        paymentMethod: 'wallet',
      });

    expect(req1.statusCode).toBe(201);
    expect(req1.body.data.status).toBe('pending_approval');
    expect(req1.body.data.selectedSeats).toEqual(['U1']);

    // Another request trying to book the SAME berth U1 must fail and not hold seats
    const reqCollision = await request(app)
      .post('/api/yatra/book')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        packageId: pkg._id,
        selectedSeats: ['U1'],
        passengers: [{ name: 'Duplicate Attempt', age: 35, gender: 'male' }],
        paymentMethod: 'wallet',
      });

    expect(reqCollision.statusCode).toBe(400);
    expect(reqCollision.body.message).toMatch(/already booked/i);

    // Owner lists pending approvals queue
    const queueRes = await request(app)
      .get('/api/yatra/owner/bookings?status=pending_approval')
      .set('Authorization', `Bearer ${ownerToken}`);

    expect(queueRes.statusCode).toBe(200);
    expect(queueRes.body.data).toHaveLength(1);
    expect(queueRes.body.data[0]._id).toBe(req1.body.data._id);

    // Owner REJECTS -> 100% auto-refund + seat released
    const rejectRes = await request(app)
      .put(`/api/yatra/owner/bookings/${req1.body.data._id}/decision`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'reject', reason: 'Coach maintenance' });

    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.body.refundAmount).toBe(2500);
    expect(rejectRes.body.data.status).toBe('rejected');
    expect(rejectRes.body.data.paymentStatus).toBe('refunded');

    const walletAfterReject = await Wallet.findOne({ userId: customerId });
    expect(walletAfterReject.balance).toBe(20000); // 100% restored

    // Now berth U1 is free again for a new booking, which owner APPROVES
    const req2 = await request(app)
      .post('/api/yatra/book')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        packageId: pkg._id,
        selectedSeats: ['U1'],
        passengers: [{ name: 'Meera Bai', age: 60, gender: 'female' }],
        paymentMethod: 'wallet',
      });

    expect(req2.statusCode).toBe(201);
    expect(req2.body.data.status).toBe('pending_approval');

    const approveRes = await request(app)
      .put(`/api/yatra/owner/bookings/${req2.body.data._id}/decision`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'approve' });

    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.body.data.status).toBe('confirmed');
    expect(approveRes.body.data.approvedAt).toBeDefined();
  });
});
