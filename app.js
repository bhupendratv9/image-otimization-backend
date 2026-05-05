import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import uploadRoutes from './routes/uploadRoutes.js';
import authRoutes from './routes/authRoutes.js';

// Load .env once at startup. Changes to .env require restarting the app (e.g. npm run dev).
dotenv.config();

function requireEnv(name) {
  const v = process.env[name];
  if (!v || typeof v !== 'string' || v.trim().length === 0) {
    // Fail fast so auth errors show up immediately.
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
}

// Auth requires these secrets to be configured.
requireEnv('JWT_ACCESS_TOKEN_SECRET');
requireEnv('JWT_REFRESH_TOKEN_SECRET');

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(
  cors({
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()) : true,
    credentials: true,
  })
);
app.use(express.json({ limit: '50mb' })); // Increased limit for base64 images
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cookieParser());

// Routes
app.use('/api', uploadRoutes);
app.use('/api/auth', authRoutes);

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(500).json({
    success: false,
    message: err.message || 'Internal server error',
    timestamp: new Date().toISOString(),
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`Image Optimization Server running on ${PORT}`);
  console.log(`Health check: ${process.env.API_BASE_URL}:${process.env.PORT}/api/health`);
});

export default app;
