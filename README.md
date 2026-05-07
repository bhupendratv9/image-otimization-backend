# MediaForge Backend API 

Backend server for uploading generated images to AWS S3 and storing metadata in DynamoDB.

## Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Environment Variables:**
   Create a `.env` file in the root directory:
   ```env
   AWS_ACCESS_KEY_ID=your-access-key
   AWS_SECRET_ACCESS_KEY=your-secret-key
   AWS_REGION=ap-south-1
   S3_BUCKET_NAME=your-bucket-name
   AWS_DYNAMODB_TABLE=your-table-name
   AWS_STRORAGE_FOLDER=generated-images/
   PORT=3001
   API_BASE_URL=http://localhost:3001
   ```

3. **Start the server:**
   ```bash
   npm start
   ```
   Or:
   ```bash
   node app.js
   ```

## API Endpoints

### POST /api/upload
Uploads an image to S3 and saves metadata to DynamoDB.

**Request Body:**
```json
{
  "imageData": "data:image/png;base64,iVBORw0KG...",
  "fileName": "mediaforge-website_thumbnail-1234567890.png",
  "type": "WEBSITE_THUMBNAIL",
  "prompt": "Image description/prompt"
}
```

**Response:**
```json
{
  "success": true,
  "message": "File uploaded to S3 successfully",
  "data": {
    "s3Url": "https://bucket.s3.region.amazonaws.com/path/file.png",
    "key": "path/file.png",
    "bucket": "bucket-name"
  },
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

### GET /api/health
Health check endpoint.

**Response:**
```json
{
  "status": "OK",
  "message": "Server is running",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

## Architecture

This server follows MVC (Model-View-Controller) architecture:

- **Models** (`models/`): Business logic and S3/DynamoDB operations
- **Controllers** (`controllers/`): HTTP request/response handling
- **Routes** (`routes/`): API endpoint definitions
- **Config** (`config/`): AWS S3 and DynamoDB client configuration
- **Utils** (`utils/`): Response formatting helpers

## Project Structure

```
mediaforge-backend/
├── app.js                 # Main server file
├── config/                # AWS configuration
│   ├── s3Config.js
│   └── dynamoDBConfig.js
├── controllers/           # Request handlers
│   └── uploadController.js
├── models/                # Business logic
│   └── imageModel.js
├── routes/                # API routes
│   └── uploadRoutes.js
├── utils/                 # Helper functions
│   └── responseHelper.js
├── package.json
└── README.md
```

<!-- Short explanation of your JSON
widths: creates optimized variants at 200, 300, 1280 px widths.
targetFormat: outputs in WebP format.
chunkSize: processes WordPress attachments in batches of 1000 rows per chunk.
maxChunks: stops after 5 chunks (so max ~5000 rows with chunkSize 1000).
maxRows: hard cap of 5000 total rows processed.
snapshot: true = takes a “MAX(ID) snapshot” so new uploads during processing don’t change the dataset mid-run. -->

######################
CREATE TABLE "metrics"."admin_users_v3" AS "metrics"."admin_users";

CREATE TABLE "metrics"."image_store_v3" AS "metrics"."image_store";


CREATE TABLE IF NOT EXISTS metrics.image_batch_jobs
(
  jobId UUID,
  -- lifecycle / state
  status LowCardinality(String),
  error String DEFAULT '',
  -- job params (for debugging / reproducibility)
  chunkSize UInt32,
  maxChunks Nullable(UInt32),
  maxRows   Nullable(UInt64),
  snapshot  UInt8,                 -- 1/0
  -- checkpoint / progress
  lastId UInt64 DEFAULT 0,        -- WordPress attachment ID checkpoint
  processedRows UInt64 DEFAULT 0, -- number of wp_posts rows processed so far
  variantsDone UInt64 DEFAULT 0,
  variantsFail UInt64 DEFAULT 0,
  -- timestamps
  startedAt DateTime,
  finishedAt Nullable(DateTime),
  updatedAt DateTime DEFAULT now(),
  -- insert-order correctness
  version UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(updatedAt)
ORDER BY (jobId);


Request body (all options)
{
  "jobId": "OPTIONAL-UUID-TO-RESUME",
  "chunkSize": 1000,
  "maxChunks": null,
  "maxRows": null,
  "snapshot": true,
  "targetFormat": "source",
  "widths": [200, 300, 1280],
  "width": "200,300,1280",
  "attachmentConcurrency": 5
}

#########

{
  "chunkSize": 1000,
  "snapshot": true,
  "targetFormat": "source",
  "widths": [200, 300, 1280],
  "attachmentConcurrency": 5
}


#############
{
  "jobId": "PUT-YOUR-JOBID-HERE",
  "chunkSize": 11,
  "maxRows": 11,
  "snapshot": true,
  "targetFormat": "source",
  "widths": [200, 300, 1280],
  "attachmentConcurrency": 2
}

### Query
SELECT COUNT(DISTINCT attachmentId)
FROM metrics.image_jobs_v3
WHERE status = 'done';

