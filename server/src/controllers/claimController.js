const crypto = require('crypto');
const prisma = require('../config/db');
const { successResponse, errorResponse } = require('../utils/response');

// Security: In-memory sliding rate-limiter for Handover OTP attempts
// Map: itemId -> { count: number, lockedUntil: number | null }
const otpAttemptsMap = new Map();
const MAX_OTP_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15-minute security lockout

const submitClaim = async (req, res) => {
  try {
    const { itemId } = req.params;
    const { proofAnswer, additionalDetails } = req.body;

    if (!proofAnswer || proofAnswer.trim() === '') {
      return errorResponse(res, 'Proof of ownership answer is required.', 400);
    }

    const item = await prisma.item.findUnique({
      where: { id: itemId },
    });

    if (!item) {
      return errorResponse(res, 'Item not found.', 404);
    }

    if (item.userId === req.user.id) {
      return errorResponse(res, 'You cannot claim an item you reported yourself.', 400);
    }

    if (item.status === 'RESOLVED') {
      return errorResponse(res, 'This item has already been claimed and resolved.', 400);
    }

    // Check if user already submitted a pending claim on this item
    const existingClaim = await prisma.claim.findFirst({
      where: {
        itemId,
        claimantId: req.user.id,
        claimStatus: 'PENDING',
      },
    });

    if (existingClaim) {
      return errorResponse(res, 'You already have a pending claim on this item.', 409);
    }

    let attachmentUrl = null;
    if (req.file) {
      attachmentUrl = `/uploads/${req.file.filename}`;
    }

    const claim = await prisma.claim.create({
      data: {
        itemId,
        claimantId: req.user.id,
        proofAnswer: proofAnswer.trim(),
        additionalDetails: additionalDetails ? additionalDetails.trim() : null,
        proofAttachmentUrl: attachmentUrl,
        claimStatus: 'PENDING',
      },
      include: {
        claimant: {
          select: { id: true, fullName: true, email: true },
        },
      },
    });

    // Update item status to CLAIM_PENDING
    await prisma.item.update({
      where: { id: itemId },
      data: { status: 'CLAIM_PENDING' },
    });

    // Notify item finder/reporter
    await prisma.notification.create({
      data: {
        userId: item.userId,
        title: 'New Ownership Claim Submitted',
        message: `${req.user.fullName} has submitted a claim for "${item.title}". Review their proof answer.`,
        actionLink: `/items/${item.id}`,
      },
    });

    return successResponse(res, 'Claim submitted successfully!', claim, 201);
  } catch (error) {
    console.error('submitClaim error:', error);
    return errorResponse(res, 'Failed to submit claim.', 500, error.message);
  }
};

const getClaimsForItem = async (req, res) => {
  try {
    const { itemId } = req.params;

    const item = await prisma.item.findUnique({ where: { id: itemId } });
    if (!item) {
      return errorResponse(res, 'Item not found.', 404);
    }

    // Only owner of the item or admin / security staff can view claims
    if (item.userId !== req.user.id && req.user.role !== 'ADMIN' && req.user.role !== 'SECURITY_STAFF') {
      return errorResponse(res, 'Unauthorized to view claims for this item.', 403);
    }

    const claims = await prisma.claim.findMany({
      where: { itemId },
      include: {
        claimant: {
          select: { id: true, fullName: true, email: true, studentId: true, phone: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return successResponse(res, 'Claims retrieved.', claims);
  } catch (error) {
    console.error('getClaimsForItem error:', error);
    return errorResponse(res, 'Failed to fetch claims.', 500, error.message);
  }
};

const updateClaimStatus = async (req, res) => {
  try {
    const { claimId } = req.params;
    const { status, meetingLocation, meetingTime, meetingNotes } = req.body; // 'APPROVED' or 'REJECTED'

    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return errorResponse(res, 'Invalid status. Must be APPROVED or REJECTED.', 400);
    }

    const claim = await prisma.claim.findUnique({
      where: { id: claimId },
      include: { item: true, claimant: true },
    });

    if (!claim) {
      return errorResponse(res, 'Claim not found.', 404);
    }

    const isOwner = claim.item.userId === req.user.id;
    const isStaffOrAdmin = req.user.role === 'ADMIN' || req.user.role === 'SECURITY_STAFF';

    if (!isOwner && !isStaffOrAdmin) {
      return errorResponse(res, 'Unauthorized to update this claim.', 403);
    }

    let rawOtp = null;
    let otpHash = null;
    const cleanMeetingLocation = meetingLocation ? meetingLocation.trim() : null;
    const parsedMeetingTime = meetingTime ? new Date(meetingTime) : null;
    const cleanMeetingTime = parsedMeetingTime && !isNaN(parsedMeetingTime.getTime()) ? parsedMeetingTime : null;
    const cleanMeetingNotes = meetingNotes ? meetingNotes.trim() : null;

    if (status === 'APPROVED') {
      // Clear any prior security lockouts on new OTP generation
      otpAttemptsMap.delete(claim.itemId);

      // Generate a 6-digit secure handover OTP
      rawOtp = Math.floor(100000 + Math.random() * 900000).toString();
      otpHash = crypto.createHash('sha256').update(rawOtp).digest('hex');

      // Update item with OTP hash
      await prisma.item.update({
        where: { id: claim.itemId },
        data: {
          handoverOtpHash: otpHash,
          status: 'CLAIM_PENDING',
        },
      });

      // Construct rich notification message for the claimant
      let notifMessage = `Your claim for "${claim.item.title}" was approved! Your Handover Code is: ${rawOtp}.`;
      if (cleanMeetingLocation) {
        notifMessage += ` Meetup Spot: ${cleanMeetingLocation}.`;
      }
      if (cleanMeetingTime) {
        const timeFormatted = cleanMeetingTime.toLocaleString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });
        notifMessage += ` Scheduled Time: ${timeFormatted}.`;
      }
      if (cleanMeetingNotes) {
        notifMessage += ` Instructions: ${cleanMeetingNotes}.`;
      }
      notifMessage += ` Present this 6-digit code when meeting in person.`;

      // Notify claimant with OTP and meeting details
      await prisma.notification.create({
        data: {
          userId: claim.claimantId,
          title: 'Claim Approved! Handover Rendezvous Scheduled',
          message: notifMessage,
          actionLink: `/items/${claim.itemId}`,
        },
      });
    }

    const updatedClaim = await prisma.claim.update({
      where: { id: claimId },
      data: {
        claimStatus: status,
        resolvedAt: status === 'APPROVED' ? new Date() : null,
        ...(status === 'APPROVED' && {
          meetingLocation: cleanMeetingLocation,
          meetingTime: cleanMeetingTime,
          meetingNotes: cleanMeetingNotes,
        }),
      },
      include: {
        claimant: {
          select: { id: true, fullName: true, email: true },
        },
      },
    });

    return successResponse(res, `Claim ${status.toLowerCase()} successfully.`, {
      claim: updatedClaim,
      ...(rawOtp && { handoverOtp: rawOtp }), // Returned for confirmation
    });
  } catch (error) {
    console.error('updateClaimStatus error:', error);
    return errorResponse(res, 'Failed to update claim.', 500, error.message);
  }
};

const updateMeetupSchedule = async (req, res) => {
  try {
    const { claimId } = req.params;
    const { meetingLocation, meetingTime, meetingNotes } = req.body;

    const claim = await prisma.claim.findUnique({
      where: { id: claimId },
      include: { item: true, claimant: true },
    });

    if (!claim) {
      return errorResponse(res, 'Claim not found.', 404);
    }

    const isOwner = claim.item.userId === req.user.id;
    const isClaimant = claim.claimantId === req.user.id;
    const isStaffOrAdmin = req.user.role === 'ADMIN' || req.user.role === 'SECURITY_STAFF';

    if (!isOwner && !isClaimant && !isStaffOrAdmin) {
      return errorResponse(res, 'Unauthorized to update meetup schedule.', 403);
    }

    const cleanMeetingLocation = meetingLocation ? meetingLocation.trim() : claim.meetingLocation;
    const parsedMeetingTime = meetingTime ? new Date(meetingTime) : null;
    const cleanMeetingTime = parsedMeetingTime && !isNaN(parsedMeetingTime.getTime()) ? parsedMeetingTime : claim.meetingTime;
    const cleanMeetingNotes = meetingNotes !== undefined ? (meetingNotes ? meetingNotes.trim() : null) : claim.meetingNotes;

    const updated = await prisma.claim.update({
      where: { id: claimId },
      data: {
        meetingLocation: cleanMeetingLocation,
        meetingTime: cleanMeetingTime,
        meetingNotes: cleanMeetingNotes,
      },
      include: {
        claimant: {
          select: { id: true, fullName: true, email: true },
        },
      },
    });

    // Notify the other party about the updated rendezvous
    const recipientId = isOwner ? claim.claimantId : claim.item.userId;
    const updaterName = req.user.fullName || (isOwner ? 'Finder' : 'Owner');

    let timeSnippet = '';
    if (cleanMeetingTime) {
      timeSnippet = ` for ${cleanMeetingTime.toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })}`;
    }

    await prisma.notification.create({
      data: {
        userId: recipientId,
        title: 'Handover Rendezvous Updated',
        message: `${updaterName} updated the handover meetup details for "${claim.item.title}". New Spot: ${cleanMeetingLocation || 'Campus Spot'}${timeSnippet}. Check notice for details.`,
        actionLink: `/items/${claim.itemId}`,
      },
    });

    return successResponse(res, 'Meetup rendezvous updated successfully.', updated);
  } catch (error) {
    console.error('updateMeetupSchedule error:', error);
    return errorResponse(res, 'Failed to update meetup schedule.', 500, error.message);
  }
};

const verifyHandoverOtp = async (req, res) => {
  try {
    const { itemId } = req.params;
    const { otp } = req.body;

    if (!otp || otp.toString().trim().length !== 6) {
      return errorResponse(res, 'Valid 6-digit OTP code is required.', 400);
    }

    const item = await prisma.item.findUnique({
      where: { id: itemId },
    });

    if (!item) {
      return errorResponse(res, 'Item not found.', 404);
    }

    const isOwner = item.userId === req.user.id;
    const isStaffOrAdmin = req.user.role === 'ADMIN' || req.user.role === 'SECURITY_STAFF';

    if (!isOwner && !isStaffOrAdmin) {
      return errorResponse(res, 'Unauthorized to verify handover for this item.', 403);
    }

    if (!item.handoverOtpHash) {
      return errorResponse(res, 'No handover OTP has been generated for this item yet.', 400);
    }

    // Check if verification is currently locked due to exceeded failed attempts
    const attemptRecord = otpAttemptsMap.get(itemId);
    if (attemptRecord && attemptRecord.lockedUntil && attemptRecord.lockedUntil > Date.now()) {
      const remainingMinutes = Math.ceil((attemptRecord.lockedUntil - Date.now()) / 60000);
      return errorResponse(
        res,
        `Too many failed attempts. Handover verification is locked for ${remainingMinutes} more minute(s) to protect against fraud.`,
        429
      );
    }

    const inputHash = crypto.createHash('sha256').update(otp.toString().trim()).digest('hex');

    if (inputHash !== item.handoverOtpHash) {
      const currentFailed = (attemptRecord ? attemptRecord.count : 0) + 1;
      if (currentFailed >= MAX_OTP_ATTEMPTS) {
        otpAttemptsMap.set(itemId, {
          count: currentFailed,
          lockedUntil: Date.now() + LOCKOUT_DURATION_MS,
        });

        await prisma.auditLog.create({
          data: {
            itemId,
            performedBy: req.user.id,
            action: 'OTP_VERIFICATION_LOCKED',
            metadata: { attempts: currentFailed, reason: 'Exceeded maximum allowable attempts' },
          },
        }).catch(() => {});

        return errorResponse(
          res,
          'Too many failed attempts. Verification locked for 15 minutes for anti-fraud protection.',
          429
        );
      }

      otpAttemptsMap.set(itemId, {
        count: currentFailed,
        lockedUntil: null,
      });

      const attemptsRemaining = MAX_OTP_ATTEMPTS - currentFailed;
      return errorResponse(
        res,
        `Incorrect verification code. ${attemptsRemaining} attempt(s) remaining before security lockout.`,
        400
      );
    }

    // Verification successful: clear rate-limiting history for this item
    otpAttemptsMap.delete(itemId);

    // Mark item as RESOLVED and claim as COMPLETED
    const [updatedItem] = await prisma.$transaction([
      prisma.item.update({
        where: { id: itemId },
        data: {
          status: 'RESOLVED',
          handoverOtpHash: null, // Clear used OTP
        },
      }),
      prisma.claim.updateMany({
        where: { itemId, claimStatus: 'APPROVED' },
        data: { claimStatus: 'COMPLETED', resolvedAt: new Date() },
      }),
      prisma.auditLog.create({
        data: {
          itemId,
          performedBy: req.user.id,
          action: 'ITEM_HANDOVER_VERIFIED',
          metadata: { timestamp: new Date(), verifiedByRole: req.user.role },
        },
      }),
    ]);

    return successResponse(res, 'Item handover verified! Marked as RESOLVED.', updatedItem);
  } catch (error) {
    console.error('verifyHandoverOtp error:', error);
    return errorResponse(res, 'Failed to verify handover.', 500, error.message);
  }
};

module.exports = {
  submitClaim,
  getClaimsForItem,
  updateClaimStatus,
  updateMeetupSchedule,
  verifyHandoverOtp,
};
