const fs = require('fs');
const path = require('path');
const multer = require('multer');
const express = require('express');
const router = express.Router();
const qaFeedbackController = require('../controllers/qaFeedbackController');

const qaUploadDir = path.join(__dirname, '../uploads/qa');
if (!fs.existsSync(qaUploadDir)) {
  fs.mkdirSync(qaUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, qaUploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.jpg';
    cb(null, `qa-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024, files: 4 }
});

// Upload QA screenshots / bug images
router.post('/upload-images', upload.array('images', 4), qaFeedbackController.uploadQaImages);

// Submit new feedback / issue report
router.post('/', qaFeedbackController.createFeedback);

// Fetch all feedback (filter by status, type, severity, route)
router.get('/', qaFeedbackController.getAllFeedback);

// Fetch next pending issue for autonomous resolution
router.get('/next', qaFeedbackController.getNextPending);

// Request revert/revoke of AI file changes for a resolved ticket
router.post('/:id/revert', qaFeedbackController.requestRevert);

// Fetch single report by ID
router.get('/:id', qaFeedbackController.getFeedbackById);

// Update status & resolution notes
router.patch('/:id', qaFeedbackController.updateFeedback);

// Delete report
router.delete('/:id', qaFeedbackController.deleteFeedback);

module.exports = router;
