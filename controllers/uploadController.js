import crypto from 'crypto';
import imageModel from '../models/imageModel.js';
import { successResponse, errorResponse } from '../utils/responseHelper.js';
import { getValidateWidth, getAllowedExtensionWithContentType } from '../utils/commonHelper.js';

// Simple in-memory job tracking (good enough for a single-node server).
// If you deploy multiple instances, move this to Redis/DB.
const batchJobs = new Map();
function createBatchJobId() {
  // ClickHouse schema expects UUID, so use a real UUID.
  return crypto.randomUUID();
}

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
      if (typeof imageUrl === 'string' && (imageUrl.includes('%3A') || imageUrl.includes('%2F'))) {
        try {
          imageUrl = decodeURIComponent(imageUrl);
        } catch {
          console.error('Image URL decode failed:', imageUrl);
        }
      }
      let size = req.query.size != null ? Number(req.query.size) : null;
      if (size == null || isNaN(size)) {
        try {
          const u = new URL(imageUrl);
          const w = u.searchParams.get('w') || u.searchParams.get('width');
          size = w ? Number(w) : 800;
        } catch {
          size = 800;
        }
      }
      const userAgent = (req.get('User-Agent') || '').toLowerCase();
      const isMobile = /mobile|android|iphone|ipod|ipad|webos|blackberry|iemobile|opera mini/i.test(userAgent);
      if (isMobile && size > 480) size = 480;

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
      // INSERT_YOUR_CODE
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

      const body = req.body || {};
      const chunkSize = body.chunkSize ?? body.chunk_size ?? 1000;
      const maxChunks = body.maxChunks ?? null;
      const maxRows = body.maxRows ?? null;
      const snapshot = body.snapshot === false ? false : true;

      const jobId = (typeof body.jobId === 'string' && body.jobId.trim())
        ? body.jobId.trim()
        : createBatchJobId();
      batchJobs.set(jobId, {
        status: 'running',
        startedAt: new Date().toISOString(),
        params: { chunkSize, maxChunks, maxRows, snapshot },
        processedRows: 0,
        lastId: 0,
        variantsDone: 0,
        variantsFail: 0,
      });

      // Fire-and-forget background worker.
      (async () => {
        try {
          const targetFormat = (typeof body.targetFormat === 'string' && body.targetFormat.trim())
            ? body.targetFormat.trim().toLowerCase()
            : 'source';//'webp';

          // Accept widths from either `body.widths` (array) or `body.width` (comma-separated string).
          let widths = [];
          // If no widths provided, default to [200, 300, 1200]
          if (!body.widths && !body.width) {
            widths = [200, 300, 1280];
          }
          if (Array.isArray(body.widths)) {
            widths = body.widths.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w > 0);
          } else if (typeof body.width === 'string') {
            // keep existing whitelist behavior if they send a string
            widths = getValidateWidth(body.width);
          } else if (typeof body.width === 'number' && Number.isFinite(body.width) && body.width > 0) {
            widths = [body.width];
          }

          // Basic fallback: if whitelist validation filtered everything out, allow raw numeric widths.
          // This helps when UI sends values that aren't in `getAllowedWidths()`.
          if (!widths.length && Array.isArray(body.widths)) {
            widths = body.widths.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w > 0);
          }
          if (!widths.length) throw new Error('widths are required (send body.width="200,300,1280" or body.widths=[...])');
          const summary = await imageModel.getImageUrlsFromWp({
            processVariants: true,
            jobId,
            widths,
            targetFormat,
            chunkSize,
            maxChunks,
            maxRows,
            snapshot,
            onChunk: async (_rows, meta) => {
              const job = batchJobs.get(jobId);
              if (!job) return;
              if (meta?.lastId != null) job.lastId = meta.lastId;
              job.processedRows += Array.isArray(_rows) ? _rows.length : 0;
            },
          });
          const job = batchJobs.get(jobId);
          if (job) {
            batchJobs.set(jobId, {
              ...job,
              status: 'completed',
              finishedAt: new Date().toISOString(),
              summary,
            });
          }
          // Cleanup completed job after some time to avoid unbounded memory usage.
          setTimeout(() => batchJobs.delete(jobId), 10 * 60 * 1000);
          console.log(`Batch job ${jobId} completed`, summary);
        } catch (err) {
          console.error(`Batch job ${jobId} failed:`, err.message);
          const job = batchJobs.get(jobId);
          if (job) {
            batchJobs.set(jobId, {
              ...job,
              status: 'failed',
              finishedAt: new Date().toISOString(),
              error: err.message || 'Unknown error',
            });
          }
          setTimeout(() => batchJobs.delete(jobId), 10 * 60 * 1000);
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
}

export default new UploadController();