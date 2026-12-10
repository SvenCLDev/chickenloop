/**
 * @jest-environment node
 *
 * Isolated URI-selection / pin tests for lib/db.ts.
 * Does not open production or shared databases.
 */

import mongoose from 'mongoose';
import connectDB, {
  __testOnly_seedMongoConnectionCache,
  assertExplicitUriPinAllowed,
  clearMongoConnectionCache,
  getMongoConnectionAutoFlags,
  getMongoConnectionCacheSnapshot,
  getSelectedMongoUri,
  resolveConnectDBUri,
} from '@/lib/db';

describe('resolveConnectDBUri', () => {
  it('prefers explicit uri and marks it pinned', () => {
    const r = resolveConnectDBUri({
      optionsUri: 'mongodb://audit.example/chickenloop',
      selectedUri: null,
      envMongoUri: 'mongodb://dev.example/chickenloop_dev',
    });
    expect(r).toEqual({
      uri: 'mongodb://audit.example/chickenloop',
      pinned: true,
    });
  });

  it('uses selected/pinned uri over MONGODB_URI', () => {
    const r = resolveConnectDBUri({
      optionsUri: null,
      selectedUri: 'mongodb://write.example/chickenloop',
      envMongoUri: 'mongodb://dev.example/chickenloop_dev',
    });
    expect(r).toEqual({
      uri: 'mongodb://write.example/chickenloop',
      pinned: true,
    });
  });

  it('falls back to MONGODB_URI only when nothing is pinned', () => {
    const r = resolveConnectDBUri({
      optionsUri: null,
      selectedUri: null,
      envMongoUri: 'mongodb://localhost:27017/chickenloop_dev',
    });
    expect(r).toEqual({
      uri: 'mongodb://localhost:27017/chickenloop_dev',
      pinned: false,
    });
  });

  it('fails closed when no uri is available', () => {
    expect(() =>
      resolveConnectDBUri({
        optionsUri: null,
        selectedUri: null,
        envMongoUri: null,
      }),
    ).toThrow(/MONGODB_URI is not defined/);
  });

  it('fails closed on blank env uri', () => {
    expect(() =>
      resolveConnectDBUri({
        optionsUri: '  ',
        selectedUri: null,
        envMongoUri: '   ',
      }),
    ).toThrow(/MONGODB_URI is not defined/);
  });
});

describe('assertExplicitUriPinAllowed', () => {
  const uri = 'mongodb://audit.example/chickenloop';

  it('allows explicit URI with a clean disconnected cache', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: uri,
        selectedUri: null,
        hasCachedConn: false,
        hasPendingPromise: false,
        readyState: 0,
      }),
    ).not.toThrow();
  });

  it('refuses explicit URI with a pre-existing unpinned connected connection', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: uri,
        selectedUri: null,
        hasCachedConn: true,
        hasPendingPromise: false,
        readyState: 1,
      }),
    ).toThrow(/unpinned MongoDB connection/);
  });

  it('refuses explicit URI with a pre-existing unpinned pending/connecting connection', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: uri,
        selectedUri: null,
        hasCachedConn: false,
        hasPendingPromise: true,
        readyState: 2,
      }),
    ).toThrow(/unpinned MongoDB connection/);
  });

  it('allows explicit URI matching an existing pin', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: uri,
        selectedUri: uri,
        hasCachedConn: true,
        hasPendingPromise: false,
        readyState: 1,
      }),
    ).not.toThrow();
  });

  it('refuses conflicting explicit URI', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: 'mongodb://other.example/chickenloop',
        selectedUri: uri,
        hasCachedConn: true,
        hasPendingPromise: false,
        readyState: 1,
      }),
    ).toThrow(/different MongoDB URI is already selected/);
  });

  it('refuses empty explicit URI', () => {
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: '   ',
        selectedUri: null,
        hasCachedConn: false,
        hasPendingPromise: false,
        readyState: 0,
      }),
    ).toThrow(/explicit uri is empty/);
  });
});

describe('connectDB explicit URI pin behaviour', () => {
  const memoryUri = () => process.env.MONGODB_URI!;

  async function restoreJestMemoryConnection(): Promise<void> {
    clearMongoConnectionCache();
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(memoryUri());
    }
  }

  afterEach(async () => {
    clearMongoConnectionCache();
    await restoreJestMemoryConnection();
  });

  it('explicit URI with a clean disconnected cache succeeds', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    expect(mongoose.connection.readyState).toBe(0);

    const uri = memoryUri();
    await connectDB({ uri });
    expect(getSelectedMongoUri()).toBe(uri);
    expect(mongoose.connection.readyState).toBe(1);
  }, 30000);

  it('explicit URI with a pre-existing unpinned connected connection refuses', async () => {
    // jest.setup leaves mongoose connected with no selectedUri pin.
    clearMongoConnectionCache();
    expect(mongoose.connection.readyState).toBe(1);
    expect(getSelectedMongoUri()).toBeNull();

    await expect(
      connectDB({ uri: memoryUri() }),
    ).rejects.toThrow(/unpinned MongoDB connection/);
    expect(getSelectedMongoUri()).toBeNull();
  });

  it('explicit URI with a pre-existing unpinned pending connection refuses', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    __testOnly_seedMongoConnectionCache({
      selectedUri: null,
      hasCachedConn: false,
      hasPendingPromise: true,
    });
    expect(() =>
      assertExplicitUriPinAllowed({
        explicitUri: memoryUri(),
        selectedUri: getSelectedMongoUri(),
        hasCachedConn: getMongoConnectionCacheSnapshot().hasCachedConn,
        hasPendingPromise: getMongoConnectionCacheSnapshot().hasPendingPromise,
        readyState: 0,
      }),
    ).toThrow(/unpinned MongoDB connection cache/);

    await expect(connectDB({ uri: memoryUri() })).rejects.toThrow(
      /unpinned MongoDB connection/,
    );
    expect(getSelectedMongoUri()).toBeNull();
  });

  it('explicit URI matching an existing pin reuses the connection', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    const uri = memoryUri();
    await connectDB({ uri });
    const first = getSelectedMongoUri();
    await connectDB({ uri });
    expect(getSelectedMongoUri()).toBe(first);
    expect(getSelectedMongoUri()).toBe(uri);
  }, 30000);

  it('conflicting explicit URI refuses', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    const uri = memoryUri();
    await connectDB({ uri });
    await expect(
      connectDB({ uri: 'mongodb://127.0.0.1:27017/other-db' }),
    ).rejects.toThrow(/different MongoDB URI is already selected/);
    expect(getSelectedMongoUri()).toBe(uri);
  }, 30000);

  it('failed connection does not leave a false pin or stale promise', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    await expect(
      connectDB({
        uri: 'mongodb://127.0.0.1:1/nope-must-fail-fast',
      }),
    ).rejects.toThrow();
    const snap = getMongoConnectionCacheSnapshot();
    expect(snap.selectedUri).toBeNull();
    expect(snap.hasPendingPromise).toBe(false);
    expect(snap.hasCachedConn).toBe(false);
    expect(getMongoConnectionAutoFlags()).toEqual({
      autoIndex: true,
      autoCreate: true,
    });
  }, 30000);

  it('normal unpinned application connection still uses MONGODB_URI', async () => {
    await mongoose.disconnect();
    clearMongoConnectionCache();
    expect(getSelectedMongoUri()).toBeNull();
    await connectDB();
    expect(getSelectedMongoUri()).toBeNull();
    expect(mongoose.connection.readyState).toBe(1);
    const resolved = resolveConnectDBUri({
      optionsUri: null,
      selectedUri: getSelectedMongoUri(),
      envMongoUri: process.env.MONGODB_URI,
    });
    expect(resolved.pinned).toBe(false);
    expect(resolved.uri).toBe(process.env.MONGODB_URI);
  }, 30000);
});

describe('mongo connection cache pin helpers', () => {
  afterEach(() => {
    clearMongoConnectionCache();
  });

  it('starts with no selected uri and auto flags enabled', () => {
    clearMongoConnectionCache();
    expect(getSelectedMongoUri()).toBeNull();
    expect(getMongoConnectionAutoFlags()).toEqual({
      autoIndex: true,
      autoCreate: true,
    });
  });
});
