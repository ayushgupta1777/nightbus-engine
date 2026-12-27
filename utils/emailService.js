// ==================== utils/emailService.js ====================
const nodemailer = require('nodemailer');
const https = require('https');

/**
 * Helper to perform HTTPS POST requests (compatible with all Node.js versions)
 */
const postJSON = (url, headers, body) => {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options = {
      method: 'POST',
      hostname: urlObj.hostname,
      path: urlObj.pathname,
      headers: headers
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data: parsed });
        } catch (e) {
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data: { message: data } });
        }
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.write(JSON.stringify(body));
    req.end();
  });
};

/**
 * Real email service using Nodemailer (Gmail SMTP) or Brevo HTTP API.
 */
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT) || 465,
  secure: parseInt(process.env.SMTP_PORT) === 465 || !process.env.SMTP_PORT, // true for 465, false for other ports
  auth: {
    user: process.env.GMAIL_USER || process.env.SMTP_USER,
    pass: process.env.GMAIL_APP_PASS || process.env.SMTP_PASS
  }
});

const dispatchEmail = async ({ to, subject, text, html, senderName = 'Night Bus Auth' }) => {
  const recipients = (Array.isArray(to) ? to : [to]).filter((e) => e && String(e).includes('@'));
  if (recipients.length === 0) {
    return { success: false, error: 'No valid email recipients provided' };
  }

  // 1. Prefer Brevo HTTP API if key is set (safe from Hostinger SMTP port blocks)
  if (process.env.BREVO_API_KEY) {
    try {
      const response = await postJSON(
        'https://api.brevo.com/v3/smtp/email',
        {
          'accept': 'application/json',
          'api-key': process.env.BREVO_API_KEY,
          'content-type': 'application/json'
        },
        {
          sender: {
            name: senderName,
            email: process.env.BREVO_SENDER || process.env.GMAIL_USER || process.env.SMTP_USER || 'support@nightbusjourney.com'
          },
          to: recipients.map((email) => ({ email })),
          subject,
          htmlContent: html,
          textContent: text
        }
      );

      if (!response.ok) {
        throw new Error(response.data.message || 'Failed to send via Brevo API');
      }

      console.log(`✅ Email sent successfully to ${recipients.join(', ')} via Brevo API`);
      return { success: true, messageId: response.data.messageId };
    } catch (error) {
      console.error('❌ Brevo API Email Error:', error);
      return { success: false, error: error.message };
    }
  }

  // 2. Fallback to Nodemailer SMTP
  try {
    const mailOptions = {
      from: `"${senderName}" <${process.env.GMAIL_USER || process.env.SMTP_USER}>`,
      to: recipients.join(', '),
      subject,
      text,
      html
    };

    const info = await transporter.sendMail(mailOptions);
    console.log(`✅ Email sent successfully to ${recipients.join(', ')}: ${info.messageId}`);

    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error('❌ SMTP Email Error:', error);
    if (error.code === 'EAUTH') {
      console.log('💡 TIP: Check if SMTP_PASS / GMAIL_APP_PASS is a valid App Password and not blocked.');
    }
    return { success: false, error: error.message };
  }
};

const sendOTP = async (email, otp) => {
  const htmlContent = `
    <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #eee; border-radius: 10px; max-width: 500px;">
      <h2 style="color: #6366f1; text-align: center;">Night Bus Verification</h2>
      <p>Hello,</p>
      <p>Use the following 6-digit OTP to complete your verification process. This code is valid for 10 minutes.</p>
      <div style="background-color: #f3f4f6; padding: 15px; text-align: center; border-radius: 8px; margin: 20px 0;">
        <span style="font-size: 32px; font-weight: bold; letter-spacing: 5px; color: #111827;">${otp}</span>
      </div>
      <p style="color: #6b7280; font-size: 12px; text-align: center;">If you didn't request this, please ignore this email.</p>
      <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;" />
      <p style="text-align: center; font-weight: bold; color: #6366f1;">Night Bus Team</p>
    </div>
  `;

  return dispatchEmail({
    to: email,
    subject: 'Your Verification Code - Night Bus',
    text: `Your OTP for Night Bus is: ${otp}. It expires in 10 minutes.`,
    html: htmlContent,
    senderName: 'Night Bus Auth'
  });
};

const sendQaResolutionEmail = async (ticket, extraRecipients = []) => {
  const baseStaging = process.env.STAGING_WEB_URL || 'https://ayushgupta1777.github.io/nightbus-dev';
  const cleanRoute = (ticket.route || '/').startsWith('/') ? (ticket.route || '/') : `/${ticket.route}`;
  const screenLink = ticket.screenUrl || `${baseStaging}${cleanRoute === '/' ? '/' : cleanRoute}`;
  const portalLink = `${baseStaging}/qa-portal`;

  const recipients = Array.from(
    new Set(
      [
        process.env.QA_NOTIFY_EMAIL || 'support@nightbusjourney.com',
        'support@nightbusjourney.com',
        ticket.testerEmail,
        ...(Array.isArray(extraRecipients) ? extraRecipients : [extraRecipients])
      ]
        .filter((x) => x && String(x).includes('@'))
        .map((x) => String(x).trim().toLowerCase())
    )
  );

  const understandingText = ticket.aiUnderstanding || 'Reviewed reported screen behavior, user role flow, and exact requirements submitted by the QA tester.';
  const resultText = ticket.aiResultSummary || ticket.aiResolutionNotes || 'Fix implemented, linted, built, and deployed to staging.';

  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; max-width: 600px; background: #ffffff;">
      <div style="background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); color: #ffffff; padding: 16px 20px; border-radius: 10px;">
        <h2 style="margin: 0; font-size: 18px;">✅ QA Ticket Resolved & Deployed — Night Bus</h2>
        <p style="margin: 4px 0 0; font-size: 12px; color: #e0e7ff;">Ticket #${ticket._id || ''} • ${ticket.screenName || 'Screen'} (${ticket.userRole || 'customer'})</p>
      </div>
      <div style="margin-top: 16px;">
        <p style="font-size: 12px; font-weight: bold; color: #64748b; text-transform: uppercase; margin-bottom: 4px;">Your Test / Requirement</p>
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; font-size: 13px; color: #0f172a;">${ticket.description || ticket.title || ''}</div>
      </div>
      <div style="margin-top: 14px;">
        <p style="font-size: 12px; font-weight: bold; color: #4338ca; text-transform: uppercase; margin-bottom: 4px;">What AI Understood</p>
        <div style="background: #eef2ff; border: 1px solid #c7d2fe; border-radius: 8px; padding: 10px 12px; font-size: 13px; color: #1e1b4b;">${understandingText}</div>
      </div>
      <div style="margin-top: 14px;">
        <p style="font-size: 12px; font-weight: bold; color: #047857; text-transform: uppercase; margin-bottom: 4px;">Fixes Done & Verification Result</p>
        <div style="background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 8px; padding: 10px 12px; font-size: 13px; color: #064e3b;">${resultText}</div>
      </div>
      <div style="margin-top: 18px;">
        <a href="${screenLink}" style="display: inline-block; background: #4f46e5; color: #ffffff; text-decoration: none; font-weight: bold; padding: 10px 16px; border-radius: 8px; font-size: 13px; margin-right: 8px;">Verify Screen Now →</a>
        <a href="${portalLink}" style="display: inline-block; background: #f1f5f9; color: #0f172a; text-decoration: none; font-weight: bold; padding: 10px 16px; border-radius: 8px; font-size: 13px;">Open QA History Portal</a>
      </div>
    </div>
  `;

  return dispatchEmail({
    to: recipients,
    subject: `✅ QA Resolved [${ticket.screenName || 'Screen'}]: ${(ticket.title || 'Update').slice(0, 55)}`,
    text: `QA Ticket Resolved (#${ticket._id})\nScreen: ${ticket.screenName} (${screenLink})\nWhat AI Understood: ${understandingText}\nResult: ${resultText}\nQA Portal: ${portalLink}`,
    html,
    senderName: 'Night Bus QA Bot'
  });
};

const sendRefundStatusEmail = async ({
  to,
  customerName = 'Traveller',
  bookingRef = '',
  title = 'Booking',
  amount = 0,
  refundMethod = 'razorpay_original_source',
  status = 'initiated',
  refundId = '',
  bankRef = '',
  speed = 'normal',
  etaText = '5-7 business days to original UPI / Bank account'
}) => {
  if (!to || !String(to).includes('@')) {
    return { success: false, error: 'No customer email' };
  }

  const isCompleted = status === 'completed' || status === 'processed';
  const isFailed = status === 'failed';
  const isWallet = refundMethod === 'wallet';

  const headline = isFailed
    ? '⚠️ Refund Action Required'
    : isCompleted
      ? (isWallet ? '✅ Refund Credited to NightBus Wallet' : '✅ Refund Credited to Your Bank / UPI')
      : '↩️ Refund Initiated to Original Payment Method';

  const statusColor = isFailed ? '#dc2626' : isCompleted ? '#059669' : '#4f46e5';

  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; max-width: 580px; background: #ffffff;">
      <div style="background: ${statusColor}; color: #ffffff; padding: 16px 20px; border-radius: 10px;">
        <h2 style="margin: 0; font-size: 18px;">${headline}</h2>
        <p style="margin: 4px 0 0; font-size: 12px; opacity: 0.9;">Booking Ref: ${bookingRef || 'NightBus'} • ${title}</p>
      </div>
      <div style="margin-top: 16px; font-size: 14px; color: #0f172a;">
        <p>Hi ${customerName},</p>
        <p>${
          isFailed
            ? `We could not complete your refund of <strong>₹${amount}</strong> automatically. Our team has logged this and will retry or process it directly.`
            : isCompleted
              ? `Your refund of <strong>₹${amount}</strong> has been ${isWallet ? 'credited to your NightBus Wallet' : 'settled to your original UPI / Bank / Card account'}.`
              : `Your cancellation is confirmed and a refund of <strong>₹${amount}</strong> has been initiated back to your original payment source (${speed === 'instant' || speed === 'optimum' ? 'Instant UPI/IMPS' : etaText}).`
        }</p>
      </div>
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-top: 12px; font-size: 13px; color: #334155;">
        <div><strong>Refund Amount:</strong> ₹${amount}</div>
        <div><strong>Destination:</strong> ${isWallet ? 'NightBus Wallet' : 'Original Bank / UPI / Card (via Razorpay)'}</div>
        ${refundId ? `<div><strong>Gateway Refund ID:</strong> <code>${refundId}</code></div>` : ''}
        ${bankRef ? `<div><strong>Bank / UPI Ref (RRN / ARN):</strong> <code>${bankRef}</code></div>` : ''}
        <div><strong>Expected Credit Time:</strong> ${isCompleted ? 'Completed' : etaText}</div>
      </div>
      <p style="margin-top: 16px; font-size: 12px; color: #64748b;">Need help? Reply to this email or contact support@nightbusjourney.com with your Booking Ref.</p>
    </div>
  `;

  return dispatchEmail({
    to,
    subject: `${headline} — ₹${amount} (${bookingRef || 'NightBus'})`,
    text: `${headline}\nBooking: ${bookingRef} (${title})\nAmount: ₹${amount}\nRefund ID: ${refundId || 'N/A'}\nBank/UPI Ref: ${bankRef || 'Pending settlement'}\nETA: ${isCompleted ? 'Completed' : etaText}`,
    html,
    senderName: 'Night Bus Refunds'
  });
};

/**
 * Send Yatra booking confirmation, pending-approval, or operator-approved email
 */
const sendYatraStatusEmail = async ({
  to,
  customerName = 'Pilgrim',
  bookingRef = '',
  title = 'Yatra Package',
  status = 'confirmed',
  boardingOtp = '',
  amount = 0,
  seatsBooked = 1,
  startDate = null
}) => {
  const isPending = status === 'pending_approval';
  const isApproved = status === 'approved';
  const headline = isPending
    ? '⏳ Yatra Booking Request Received'
    : isApproved
      ? '✅ Yatra Booking Approved by Operator'
      : '🛕 Yatra Booking Confirmed!';
  const accent = isPending ? '#d97706' : '#059669';
  const dateLabel = startDate ? new Date(startDate).toDateString() : 'Scheduled Departure';

  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #e2e8f0; border-radius: 14px; max-width: 580px; background: #ffffff;">
      <div style="background: ${accent}; color: #ffffff; padding: 16px 20px; border-radius: 10px;">
        <h2 style="margin: 0; font-size: 18px;">${headline}</h2>
        <p style="margin: 4px 0 0; font-size: 12px; opacity: 0.9;">Booking Ref: ${bookingRef || 'NightBus'} • ${title}</p>
      </div>
      <div style="margin-top: 16px; font-size: 14px; color: #0f172a;">
        <p>Namaste ${customerName},</p>
        <p>${
          isPending
            ? `Your booking request for <strong>${title}</strong> (${seatsBooked} seat(s), ₹${amount}) has been sent to the Bus Owner for approval.`
            : `Your pilgrimage journey <strong>${title}</strong> (${seatsBooked} seat(s), ₹${amount}) is confirmed!${boardingOtp ? ` Show Boarding OTP <strong>${boardingOtp}</strong> to the crew at pickup.` : ''}`
        }</p>
      </div>
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-top: 12px; font-size: 13px; color: #334155;">
        <div><strong>Booking Ref:</strong> ${bookingRef || 'N/A'}</div>
        <div><strong>Departure:</strong> ${dateLabel}</div>
        <div><strong>Seats Booked:</strong> ${seatsBooked}</div>
        <div><strong>Total Paid:</strong> ₹${amount}</div>
        ${!isPending && boardingOtp ? `<div><strong>Boarding OTP:</strong> <code style="font-size: 15px;">${boardingOtp}</code></div>` : ''}
      </div>
      <p style="margin-top: 16px; font-size: 12px; color: #64748b;">Questions? Reply or write to support@nightbusjourney.com with your Booking Ref.</p>
    </div>
  `;

  return dispatchEmail({
    to,
    subject: `${headline} (${bookingRef || title})`,
    text: `${headline}\nBooking: ${bookingRef} (${title})\nSeats: ${seatsBooked}\nAmount: ₹${amount}\nDeparture: ${dateLabel}${!isPending && boardingOtp ? `\nBoarding OTP: ${boardingOtp}` : ''}`,
    html,
    senderName: 'Night Bus Yatra'
  });
};

module.exports = {
  sendOTP,
  sendQaResolutionEmail,
  sendRefundStatusEmail,
  sendYatraStatusEmail
};

