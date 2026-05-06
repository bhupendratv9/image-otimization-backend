import express from 'express';
import multer from 'multer';
import uploadController from '../controllers/uploadController.js';

const router = express.Router();
const upload = multer(); 

// Health check endpoint
router.get('/health', uploadController.healthCheck.bind(uploadController));

// Optimized image: GET renders on-the-fly   
router.get('/image', uploadController.renderOptimizedImage.bind(uploadController));

// Upload image: POST uploads and optimizes (expects field name "imgfile")
router.post('/upload', upload.single('imgfile'), uploadController.uploadImage.bind(uploadController));

// Image batch processing: POST processes a batch of images
router.post('/image-batch-processing', uploadController.imageBatchProcessing.bind(uploadController));

// Batch job status + soft-cancel
router.get('/image-batch-processing/:jobId/status', uploadController.getBatchJobStatus.bind(uploadController));
router.post('/image-batch-processing/:jobId/cancel', uploadController.cancelBatchJob.bind(uploadController));

export default router;
