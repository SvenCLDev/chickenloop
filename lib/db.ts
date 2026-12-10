import mongoose from 'mongoose';

// Import all models to ensure they are registered
// This prevents "Schema hasn't been registered" errors in serverless environments
import '@/models/User';
import '@/models/Job';
import '@/models/Company';
import '@/models/CV';
import '@/models/AuditLog';
import '@/models/CareerAdvice';
import '@/models/Application';
import '@/models/ReferenceVerificationToken';
import '@/models/SavedSearch';
import '@/models/TalentSavedSearch';
import '@/models/TalentAlertEvent';
import '@/models/StripeEvent';

interface MongooseCache {
  conn: typeof mongoose | null;
  promise: Promise<typeof mongoose> | null;
  /**
   * When set (scripted connections), subsequent connectDB() calls must reuse
   * this exact URI and must never fall back to process.env.MONGODB_URI.
   */
  selectedUri: string | null;
  /** When false, mongoose autoIndex is disabled for the next connect. */
  autoIndex: boolean;
  /** When false, mongoose autoCreate is disabled for the next connect. */
  autoCreate: boolean;
}

declare global {
  var mongoose: MongooseCache | undefined;
}

// Cache the connection across hot reloads in dev.
global.mongoose = global.mongoose || {
  conn: null,
  promise: null,
  selectedUri: null,
  autoIndex: true,
  autoCreate: true,
};
const cached = global.mongoose;
// Backfill fields if an older hot-reload cache shape is present.
if (!('selectedUri' in cached) || cached.selectedUri === undefined) {
  cached.selectedUri = null;
}
if (cached.autoIndex === undefined) cached.autoIndex = true;
if (cached.autoCreate === undefined) cached.autoCreate = true;

/** Mongoose readyState: 0 disconnected, 1 connected, 2 connecting, 3 disconnecting */
function isMongooseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export type ConnectDBOptions = {
  /**
   * Explicit MongoDB URI (campaign runner / scripts).
   * Pins the shared cache so later bare `connectDB()` calls reuse this URI
   * and never fall back to `MONGODB_URI`.
   */
  uri?: string;
  /** Disable mongoose autoIndex for this connection (dry-run defence-in-depth). */
  disableAutoIndex?: boolean;
  /** Disable mongoose autoCreate for this connection (dry-run defence-in-depth). */
  disableAutoCreate?: boolean;
};

/**
 * Resolve which URI connectDB will use. Pure — no I/O.
 * Fail closed when neither an explicit/pinned URI nor MONGODB_URI is available.
 */
export function resolveConnectDBUri(params: {
  optionsUri?: string | null;
  selectedUri?: string | null;
  envMongoUri?: string | null;
}): { uri: string; pinned: boolean } {
  const explicit =
    typeof params.optionsUri === 'string' ? params.optionsUri.trim() : '';
  if (explicit) {
    return { uri: explicit, pinned: true };
  }

  const selected =
    typeof params.selectedUri === 'string' ? params.selectedUri.trim() : '';
  if (selected) {
    return { uri: selected, pinned: true };
  }

  const envUri =
    typeof params.envMongoUri === 'string' ? params.envMongoUri.trim() : '';
  if (!envUri) {
    throw new Error(
      'MONGODB_URI is not defined. Please check your .env.local file.',
    );
  }
  return { uri: envUri, pinned: false };
}

/**
 * Fail-closed gate before pinning an explicit runner/script URI onto the
 * shared mongoose cache. Pure — no I/O.
 *
 * Never relabel an existing unpinned connection as belonging to a new URI.
 */
export function assertExplicitUriPinAllowed(params: {
  explicitUri: string;
  selectedUri: string | null;
  hasCachedConn: boolean;
  hasPendingPromise: boolean;
  /** mongoose.connection.readyState */
  readyState: number;
}): void {
  const explicit = params.explicitUri.trim();
  if (!explicit) {
    throw new Error('connectDB refused: explicit uri is empty');
  }

  if (params.selectedUri && params.selectedUri !== explicit) {
    throw new Error(
      'connectDB refused: a different MongoDB URI is already selected for this process',
    );
  }

  if (params.selectedUri === explicit) {
    // Matching pin — reuse is allowed.
    return;
  }

  // No pin yet — refuse if any connection/promise/readyState already exists.
  // readyState: 1 connected, 2 connecting, 3 disconnecting.
  if (
    params.readyState === 1 ||
    params.readyState === 2 ||
    params.readyState === 3
  ) {
    throw new Error(
      'connectDB refused: cannot pin an explicit URI over an existing unpinned MongoDB connection',
    );
  }
  if (params.hasCachedConn || params.hasPendingPromise) {
    throw new Error(
      'connectDB refused: cannot pin an explicit URI over an existing unpinned MongoDB connection cache',
    );
  }
}

function clearFailedExplicitPin(): void {
  cached.conn = null;
  cached.promise = null;
  cached.selectedUri = null;
  cached.autoIndex = true;
  cached.autoCreate = true;
}

/**
 * Connect using the shared mongoose cache.
 *
 * Normal app callers: `await connectDB()` → uses `MONGODB_URI`.
 * Campaign runner / scripts: `await connectDB({ uri })` → pins `uri` so
 * subsequent `connectDB()` calls from helpers reuse that exact connection.
 */
async function connectDB(options?: ConnectDBOptions) {
  if (options?.uri !== undefined) {
    const explicit = options.uri.trim();
    assertExplicitUriPinAllowed({
      explicitUri: explicit,
      selectedUri: cached.selectedUri,
      hasCachedConn: cached.conn != null,
      hasPendingPromise: cached.promise != null,
      readyState: mongoose.connection.readyState,
    });

    if (options.disableAutoIndex) {
      cached.autoIndex = false;
    }
    if (options.disableAutoCreate) {
      cached.autoCreate = false;
    }

    // Matching pin + live connection: reuse without re-labeling.
    if (
      cached.selectedUri === explicit &&
      cached.conn &&
      isMongooseConnected()
    ) {
      console.log('[connectDB] Reusing existing MongoDB connection');
      return cached.conn;
    }

    // Provisional pin — cleared if connect fails so we never leave a false pin.
    cached.selectedUri = explicit;

    try {
      return await establishConnection(explicit);
    } catch (error) {
      clearFailedExplicitPin();
      throw error;
    }
  }

  const resolved = resolveConnectDBUri({
    optionsUri: null,
    selectedUri: cached.selectedUri,
    envMongoUri: process.env.MONGODB_URI,
  });
  const uri = resolved.uri;

  // Reuse only when the default connection is actually connected. Returning a stale
  // `cached.conn` after idle disconnect / pool close causes buffered ops to time out
  // ("buffering timed out after 10000ms") on User.findOne and similar.
  if (cached.conn && isMongooseConnected()) {
    // Pinned script connections: never silently switch to MONGODB_URI.
    if (cached.selectedUri && cached.selectedUri !== uri) {
      throw new Error(
        'connectDB refused: connected URI does not match the selected script URI',
      );
    }
    console.log('[connectDB] Reusing existing MongoDB connection');
    return cached.conn;
  }

  if (cached.conn && !isMongooseConnected()) {
    console.warn('[connectDB] Cached connection is not ready; clearing and reconnecting');
    cached.conn = null;
    cached.promise = null;
    try {
      await mongoose.disconnect();
    } catch {
      /* ignore */
    }
  }

  // If we have a cached promise but the default connection is fully disconnected,
  // that promise may already be resolved from an older connection cycle.
  // Reusing it returns immediately while readyState stays 0.
  if (cached.promise && mongoose.connection.readyState === 0) {
    console.warn('[connectDB] Cached promise exists while disconnected; forcing reconnect');
    cached.promise = null;
    cached.conn = null;
  }

  return establishConnection(uri);
}

async function establishConnection(uri: string): Promise<typeof mongoose> {
  if (!cached.promise) {
    const isLocal = uri.includes('localhost') || uri.includes('127.0.0.1');

    const opts: mongoose.ConnectOptions = {
      bufferCommands: false,
      serverSelectionTimeoutMS: isLocal ? 5000 : 10000,
      socketTimeoutMS: isLocal ? 30000 : 60000,
      connectTimeoutMS: isLocal ? 5000 : 10000,
      maxPoolSize: isLocal ? 15 : 5,
      minPoolSize: isLocal ? 3 : 1,
      maxIdleTimeMS: isLocal ? 30000 : 10000,
      retryWrites: true,
      retryReads: true,
      directConnection: isLocal ? true : false,
      compressors: ['zlib' as const],
      autoIndex: cached.autoIndex,
      autoCreate: cached.autoCreate,
    };

    console.log('[connectDB] Creating new MongoDB connection');
    cached.promise = mongoose.connect(uri, opts).catch((error) => {
      cached.promise = null;
      console.error('[connectDB] MongoDB connection error:', error?.message || error);
      throw error;
    });
  } else {
    console.log('[connectDB] Reusing pending MongoDB connection promise');
  }

  cached.conn = await cached.promise;
  return cached.conn;
}

/** Selected/pinned URI for scripted connections (null for normal app usage). */
export function getSelectedMongoUri(): string | null {
  return cached.selectedUri;
}

/**
 * Clear the shared connection cache (tests / script shutdown).
 * Does not itself call mongoose.disconnect — callers should disconnect first if needed.
 */
export function clearMongoConnectionCache(): void {
  cached.conn = null;
  cached.promise = null;
  cached.selectedUri = null;
  cached.autoIndex = true;
  cached.autoCreate = true;
}

/** Current autoIndex/autoCreate flags that will apply on the next connect. */
export function getMongoConnectionAutoFlags(): {
  autoIndex: boolean;
  autoCreate: boolean;
} {
  return { autoIndex: cached.autoIndex, autoCreate: cached.autoCreate };
}

/**
 * Test helper: inspect cache flags without exposing the mutable cache object.
 * @internal
 */
export function getMongoConnectionCacheSnapshot(): {
  hasCachedConn: boolean;
  hasPendingPromise: boolean;
  selectedUri: string | null;
  autoIndex: boolean;
  autoCreate: boolean;
} {
  return {
    hasCachedConn: cached.conn != null,
    hasPendingPromise: cached.promise != null,
    selectedUri: cached.selectedUri,
    autoIndex: cached.autoIndex,
    autoCreate: cached.autoCreate,
  };
}

/**
 * Test helper: seed cache fields for fail-closed pin tests (no real I/O).
 * @internal
 */
export function __testOnly_seedMongoConnectionCache(seed: {
  selectedUri?: string | null;
  hasCachedConn?: boolean;
  hasPendingPromise?: boolean;
  autoIndex?: boolean;
  autoCreate?: boolean;
}): void {
  if (seed.selectedUri !== undefined) cached.selectedUri = seed.selectedUri;
  if (seed.hasCachedConn === true) {
    cached.conn = mongoose;
  } else if (seed.hasCachedConn === false) {
    cached.conn = null;
  }
  if (seed.hasPendingPromise === true) {
    cached.promise = Promise.resolve(mongoose);
  } else if (seed.hasPendingPromise === false) {
    cached.promise = null;
  }
  if (seed.autoIndex !== undefined) cached.autoIndex = seed.autoIndex;
  if (seed.autoCreate !== undefined) cached.autoCreate = seed.autoCreate;
}

export default connectDB;
