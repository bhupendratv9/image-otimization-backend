import imageModel from '../models/imageModel.js';
import batchJobModel from '../models/batchJobModel.js';
import { successResponse, errorResponse } from '../utils/responseHelper.js';
import {
  getValidateWidth,
  getAllowedExtensionWithContentType,
  decodeMaybeEncodedUrl,
  resolveRequestedSize,
  capSizeForMobile,
} from '../utils/commonHelper.js';
import { normalizeBatchRequest, resolveBatchWidths } from '../services/batch/batchRequestService.js';
import { initOrResumeBatchJob, markJobCancelled } from '../services/batch/batchJobService.js';
import { runBatchWorker } from '../services/batch/batchWorkerService.js';

/**
 * Controller: Handles HTTP request/response
 * Calls model methods and formats responses
 */
class UploadController {

  /**
   * Health check endpoint
   * @param {object} req - Express request object
   * @param {object} res - Express response object
   */
  healthCheck(req, res) {
    res.status(200).json({
      status: 'OK',
      message: 'Server is running',
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * GET: Render optimized image on-the-fly (no save). Use this URL in <img src="..."> to display.
   * @param {object} req - Express request object
   * @param {object} res - Express response object
   */
  async renderOptimizedImage(req, res) {
    try {
      const ts = new Date().toISOString();
      console.log(`[${ts}] GET /api/image – request received`);
      let imageUrl = req.query.url;
      console.log(`[${ts}] GET /api/image – url: ${imageUrl ? imageUrl.slice(0, 100) : '(missing)'}${imageUrl && imageUrl.length > 100 ? '...' : ''}`);
      if (!imageUrl) {
        return res.status(400).json(errorResponse('url query parameter is required'));
      }
      imageUrl = decodeMaybeEncodedUrl(imageUrl);
      let size = resolveRequestedSize(imageUrl, req.query.size);
      size = capSizeForMobile(size, req.get('User-Agent'));

      const { buffer, contentType } = await imageModel.getOptimizedBuffer(imageUrl, size);

      res.set('Content-Type', contentType);
      res.set('Cache-Control', `public, max-age=${process.env.MAX_AGE}`); 
      res.set('Vary', 'User-Agent'); // CDN caches desktop vs mobile separately
      res.setHeader('Content-type', contentType);
      res.send(buffer);
      console.log(`[${new Date().toISOString()}] GET /api/image - 200 OK, sent ${buffer?.length ?? 0} bytes`);
    } catch (error) {
      console.error(`[${new Date().toISOString()}] GET /api/image - error:`, error.message);
      res.status(500).json(errorResponse(error.message || 'Failed to render optimized image'));
    }
  }

  /**
   * Upload image: compress an uploaded file buffer and save to S3 or local storage.
   * This is intended for multipart/form-data uploads like:
   * 
   * @param {object} req - Express request object
   * @param {object} res - Express response object
   */
  async uploadImage(req, res) {
    try {
      console.log('Upload image request received');
      const imageInfo = {};
      const originalFilename = req.file && req.file.originalname ? req.file.originalname : null;
      if (!req.file) {
        return res.status(400).json(errorResponse('imgfile is required'));  
      }
      const imageExtension = req.body.imgExtension;    
      const path = req.body.folderPath;  
      
      const contentType = getAllowedExtensionWithContentType(imageExtension);
      if (!contentType) {
        return res.status(400).json(errorResponse('Invalid file type'));
      }
      imageInfo.extension = imageExtension;
      imageInfo.contentType = contentType;
      imageInfo.path = path;
            
      const widthParam = req.body?.width;
      const widths = getValidateWidth(widthParam);     
      if (widths.length === 0 || widths.error === true) {
        return res.status(400).json(errorResponse('Invalid width parameter'));
      }
      imageInfo.widths = widths;
      imageInfo.originalFilename = originalFilename;
      console.log('imageInfo-uploadImage', imageInfo);
      await imageModel.uploadImage(req.file.buffer, imageInfo);
      res.status(200).json(successResponse(null, 'Image uploaded successfully'));      
    } catch (error) {
      console.error('Upload image error:', error.message);
      res.status(500).json(errorResponse(error.message || 'Failed to upload image'));
    }
  }


 /**
  * Image batch processing: process a batch of images and save to S3 or local storage.
  * @param {object} req - Express request object
  * @param {object} res - Express response object
  */
  async imageBatchProcessing(req, res) {
    // IMPORTANT: This endpoint now starts a background job and returns immediately.
    // It does not return the dataset/results.
    try {
      console.log('Image batch processing request received (background)');
      const { body, jobId, chunkSize, maxChunks, maxRows, snapshot, targetFormat, attachmentConcurrency } = normalizeBatchRequest(req.body);
      const fallback = await initOrResumeBatchJob({ jobId, chunkSize, maxChunks, maxRows, snapshot });
      // Fire-and-forget background worker.
      (async () => {
        try {
          const widths = resolveBatchWidths(body);
          if (!widths.length) throw new Error('widths are required (send body.width="200,300,1280" or body.widths=[...])');
          await runBatchWorker({ jobId, body, targetFormat, widths, chunkSize, maxChunks, maxRows, snapshot, attachmentConcurrency, fallback });
        } catch (err) {
          console.error(`Batch job ${jobId} failed:`, err.message);
          const msg = err?.message || 'Unknown error';
          const isCancelled = msg.toLowerCase().includes('cancel');
          const latest = await batchJobModel.getLatest(jobId).catch(() => null);
          if (isCancelled) {
            await markJobCancelled({ jobId, chunkSize, maxChunks, maxRows, snapshot, latest, fallback });
            return;
          }
          await batchJobModel.upsertUpdate({
            jobId,
            status: 'failed',
            error: msg,
            chunkSize,
            maxChunks,
            maxRows,
            snapshot,
            lastId: latest?.lastId ?? 0,
            processedRows: latest?.processedRows ?? 0,
            variantsDone: latest?.variantsDone ?? 0,
            variantsFail: latest?.variantsFail ?? 0,
            startedAt: latest?.startedAt || fallback.initialStartedAt,
            finishedAt: new Date().toISOString(),
          });
        }
      })();
      return res.status(202).json(
        successResponse({ jobId, status: 'started' }, 'Batch job started')
      );
    } catch (error) {
      console.error('Image batch processing error:', error.message);
      res.status(500).json(errorResponse(error.message || 'Failed to start image batch'));
    }
  }

  /**
   * GET: Fetch latest batch job status from ClickHouse (durable, multi-instance safe).
   */
  async getBatchJobStatus(req, res) {
    try {
      const jobId = String(req.params.jobId || '').trim();
      if (!jobId) return res.status(400).json(errorResponse('jobId is required'));

      const job = await batchJobModel.getLatest(jobId);
      if (!job) return res.status(404).json(errorResponse('job not found'));

      return res.status(200).json(successResponse(job, 'Job status'));
    } catch (err) {
      console.error('getBatchJobStatus error:', err?.message || err);
      return res.status(500).json(errorResponse(err?.message || 'Failed to fetch job status'));
    }
  }

  /**
   * POST: Soft-cancel a running job. Worker checks status between chunks.
   */
  async cancelBatchJob(req, res) {
    try {
      const jobId = String(req.params.jobId || '').trim();
      if (!jobId) return res.status(400).json(errorResponse('jobId is required'));

      const result = await batchJobModel.requestCancel(jobId);
      if (!result.ok) {
        if (result.reason === 'not_found') return res.status(404).json(errorResponse('job not found'));
        if (result.reason === 'already_finished') return res.status(409).json(errorResponse(`job is already ${result.status}`));
        return res.status(400).json(errorResponse('unable to cancel job'));
      }

      return res.status(202).json(successResponse({ jobId, status: 'cancel_requested' }, 'Cancel requested'));
    } catch (err) {
      console.error('cancelBatchJob error:', err?.message || err);
      return res.status(500).json(errorResponse(err?.message || 'Failed to cancel job'));
    }
  }
}

export default new UploadController();