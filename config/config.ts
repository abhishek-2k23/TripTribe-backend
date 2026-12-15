import dotenv from 'dotenv';

dotenv.config();

export default {
  NODE_ENV: process.env.NODE_ENV,
  PORT: process.env.PORT || 3000,
  MONGODB_URI: process.env.MONGODB_URI,
  /** Checked at server start (index.ts); `?? ""` only keeps scripts that never sign tokens importable. */
  JWT_SECRET: process.env.JWT_SECRET ?? '',
  JWT_EXPIRE: process.env.JWT_EXPIRE || '30d',
  BCRYPT_ROUNDS: 12,
  RATE_LIMIT_WINDOW: 15 * 60 * 1000, // 15 minutes
  RATE_LIMIT_MAX: 100, // requests per window
  CLOUDIANRY_API_KEY: process.env.CLOUDINARY_API_KEY,
  CLOUDINARY_SECRET_KEY: process.env.CLOUDINARY_API_SECRET,
  CLOUDIANRY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME
};
