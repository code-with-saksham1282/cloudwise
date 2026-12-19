/**
 * MongoDB Atlas helper with serverless connection caching.
 * Reuses the client and database handle across warm Vercel invocations via globals.
 */

const { MongoClient } = require('mongodb');

const SCENARIOS_COLLECTION = 'scenarios';

/**
 * Connect to MongoDB (or return the cached connection) and ensure indexes exist.
 * Throws an error with code "DB_NOT_CONFIGURED" if MONGODB_URI is missing.
 */
async function getDb() {
  if (global._cloudwiseMongoClient && global._cloudwiseMongoDb) {
    return global._cloudwiseMongoDb;
  }

  const uri = (process.env.MONGODB_URI || '').trim();
  if (!uri) {
    const err = new Error(
      'MONGODB_URI is not configured. Set it in .env or Vercel environment variables.'
    );
    err.code = 'DB_NOT_CONFIGURED';
    throw err;
  }

  // Share one in-flight promise so concurrent cold-start requests open a single client
  if (!global._cloudwiseMongoPromise) {
    const dbName = (process.env.MONGODB_DB || '').trim() || undefined;
    const client = new MongoClient(uri);

    global._cloudwiseMongoPromise = client
      .connect()
      .then(async (connectedClient) => {
        const db = connectedClient.db(dbName);

        // Enforce unique scenarioId values in the scenarios collection
        await db
          .collection(SCENARIOS_COLLECTION)
          .createIndex({ scenarioId: 1 }, { unique: true });

        global._cloudwiseMongoClient = connectedClient;
        global._cloudwiseMongoDb = db;
        return db;
      })
      .catch(async (err) => {
        global._cloudwiseMongoPromise = null;
        await client.close().catch(() => {});
        throw err;
      });
  }

  return global._cloudwiseMongoPromise;
}

/**
 * Convenience helper returning the cached `scenarios` collection handle.
 */
async function getScenariosCollection() {
  const db = await getDb();
  return db.collection(SCENARIOS_COLLECTION);
}

module.exports = { getDb, getScenariosCollection, SCENARIOS_COLLECTION };
