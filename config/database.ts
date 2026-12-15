import mongoose, { type Connection } from 'mongoose';

import config from './config.ts';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const connectDB = async () => {
  try {
    if (!config.MONGODB_URI) throw new Error('MONGODB_URI is not set');
    const conn = await mongoose.connect(config.MONGODB_URI);

    console.log(`✅ MongoDB Connected: ${conn.connection.host}`);
    await dropLegacyIndexes(conn.connection);
  } catch (error) {
    console.error(`❌ Error connecting to MongoDB: ${errorMessage(error)}`);
    process.exit(1);
  }
};

/**
 * Users used to be keyed by a unique `clerkId`. Users created since email/password sign-in have no
 * `clerkId`, so that index sees every one of them as `null` and rejects the second sign-up. Dropping
 * it removes only the index; old documents keep their field.
 */
const dropLegacyIndexes = async (connection: Connection) => {
  try {
    await connection.collection('users').dropIndex('clerkId_1');
    console.log('🧹 Dropped legacy users.clerkId_1 index');
  } catch (error) {
    // Already gone, or no users collection yet.
    const codeName = error instanceof mongoose.mongo.MongoServerError ? error.codeName : undefined;
    if (codeName !== 'IndexNotFound' && codeName !== 'NamespaceNotFound') {
      console.error(`Couldn't drop users.clerkId_1: ${errorMessage(error)}`);
    }
  }
};

export default connectDB;
