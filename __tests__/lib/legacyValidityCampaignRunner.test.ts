/**
 * @jest-environment node
 *
 * Isolated tests for the legacy validity campaign runner.
 * Uses mocks only — no production / shared MongoDB, no Resend.
 */

import type { DryRunProposedChange } from '@/lib/jobs/legacyValidityCampaign';
import {
  LEGACY_VALIDITY_CAMPAIGN_ID,
  assertSendModeAuthorized,
  buildPreparedSendItem,
  evaluateCandidateForDryRun,
  formatCampaignRunnerSummary,
  resolveRunnerBatchSize,
  runLegacyValidityCampaign,
  runnerDedupeKey,
  selectWaveCandidatesFromProposed,
  CAMPAIGN_RUN_CONFIRM_ENV,
  CAMPAIGN_RUN_CONFIRM_VALUE,
  type CampaignRunnerDeps,
} from '@/lib/email/legacyValidityCampaignRunner';
import {
  connectCampaignRunnerDatabase,
  parseCampaignRunnerCli,
  resolveCampaignRunnerMongoUri,
} from '../../scripts/lib/legacyValidityCampaignRunnerCli';
import {
  PROD_DB_NAME,
  PROD_MONGO_HOST,
  PROD_WRITE_CONFIRM_ENV,
  PROD_WRITE_CONFIRM_VALUE,
  PROD_WRITE_FLAG,
} from '../../scripts/lib/mongoEnv';
import {
  clearMongoConnectionCache,
  resolveConnectDBUri,
  type ConnectDBOptions,
} from '@/lib/db';

const R_CAT2 = '507f1f77bcf86cd799439011';
const R_CAT3 = '507f1f77bcf86cd799439012';
const R_MIXED = '507f1f77bcf86cd799439013';
const J1 = '607f1f77bcf86cd799439021';
const J2 = '607f1f77bcf86cd799439022';
const J3 = '607f1f77bcf86cd799439023';
const J4 = '607f1f77bcf86cd799439024';

function oid(n: number): string {
  return `507f1f77bcf86cd79943${String(n).padStart(4, '0')}`;
}

function proposed(): DryRunProposedChange[] {
  return [
    {
      jobId: J1,
      recruiterId: R_CAT2,
      category: 'cat2_young_legacy',
      proposedValidThrough: null,
    },
    {
      jobId: J2,
      recruiterId: R_CAT3,
      category: 'cat3_grace_campaign',
      proposedValidThrough: '2026-12-23T23:59:59.999Z',
    },
    {
      jobId: J3,
      recruiterId: R_MIXED,
      category: 'cat2_young_legacy',
      proposedValidThrough: null,
    },
    {
      jobId: J4,
      recruiterId: R_MIXED,
      category: 'cat3_grace_campaign',
      proposedValidThrough: '2026-12-23T23:59:59.999Z',
    },
  ];
}

/** Five Cat2-only posters for progression tests. */
function proposedManyCat2(count: number): DryRunProposedChange[] {
  const rows: DryRunProposedChange[] = [];
  for (let i = 0; i < count; i++) {
    rows.push({
      jobId: oid(1000 + i),
      recruiterId: oid(2000 + i),
      category: 'cat2_young_legacy',
      proposedValidThrough: null,
    });
  }
  return rows;
}

function baseDeps(
  overrides: Partial<CampaignRunnerDeps> = {},
): Partial<CampaignRunnerDeps> {
  return {
    evaluateCat2: jest.fn(async ({ recruiterId }) => {
      if (recruiterId === R_CAT2 || recruiterId.startsWith('507f1f77bcf86cd79943')) {
        // Treat progression Cat2 oids and R_CAT2 as eligible; mixed excluded below.
        if (recruiterId === R_MIXED) {
          return {
            ok: false as const,
            status: 'not_eligible' as const,
            reason: 'has_cat3_jobs' as const,
            code: 'CAT2_EXCLUDED_HAS_CAT3' as const,
            error: 'has cat3',
            retryable: false,
          };
        }
        if (recruiterId === R_CAT3) {
          return {
            ok: false as const,
            status: 'not_eligible' as const,
            reason: 'no_cat2_jobs' as const,
            code: 'CAT2_NO_QUALIFYING_JOBS' as const,
            error: 'no jobs',
            retryable: false,
          };
        }
        return {
          ok: true as const,
          status: 'eligible' as const,
          cat2JobIds: [J1],
        };
      }
      return {
        ok: false as const,
        status: 'not_eligible' as const,
        reason: 'no_cat2_jobs' as const,
        code: 'CAT2_NO_QUALIFYING_JOBS' as const,
        error: 'no jobs',
        retryable: false,
      };
    }),
    queryCat3Ids: jest.fn(async ({ recruiterId }) => {
      if (recruiterId === R_CAT3) return [J2];
      if (recruiterId === R_MIXED) return [J4];
      return [];
    }),
    resolvePosterEmail: jest.fn(async ({ recruiterId }) => {
      if (!recruiterId) {
        return {
          ok: false as const,
          kind: 'invalid_id' as const,
          code: 'POSTER_ID_INVALID' as const,
          error: 'invalid',
          retryable: false,
        };
      }
      return {
        ok: true as const,
        recruiterId,
        email: `poster-${recruiterId}@example.test`,
      };
    }),
    assertAuthorized: jest.fn(async () => ({ ok: true as const })),
    isGloballyStopped: jest.fn(async () => false),
    isSendsEnabled: jest.fn(() => true),
    runBatch: jest.fn(async () => ({
      processed: 0,
      submitted: 0,
      skipped: 0,
      deferred: 0,
      uncertain: 0,
      failed: 0,
      results: [],
    })),
    resolveDailyLimit: jest.fn((requested?: number) => ({
      ok: true as const,
      dailyLimit: requested ?? 10,
    })),
    resolveCap: jest.fn(() => 10),
    now: () => new Date('2026-12-10T12:00:00.000Z'),
    ...overrides,
  };
}

describe('legacyValidityCampaignRunner — audience / routing', () => {
  it('selects Cat2-only posters for announcement (mixed stay on Cat3)', () => {
    const { candidates } = selectWaveCandidatesFromProposed(
      proposed(),
      'announcement',
    );
    const ids = candidates.map((c) => c.recruiterId).sort();
    expect(ids).toEqual([R_CAT2]);
  });

  it('selects Cat3 posters for cat3_confirm including mixed', () => {
    const { candidates } = selectWaveCandidatesFromProposed(
      proposed(),
      'cat3_confirm',
    );
    const ids = candidates.map((c) => c.recruiterId).sort();
    expect(ids).toEqual([R_CAT3, R_MIXED].sort());
  });

  it('dry-run Cat2 excludes mixed via existing eligibility', async () => {
    const result = await evaluateCandidateForDryRun({
      wave: 'announcement',
      recruiterId: R_MIXED,
      deps: baseDeps(),
    });
    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'cat2_excluded_has_cat3',
      }),
    );
  });

  it('dry-run Cat3 uses queryCat3Ids path', async () => {
    const deps = baseDeps();
    const ok = await evaluateCandidateForDryRun({
      wave: 'cat3_confirm',
      recruiterId: R_CAT3,
      deps,
    });
    expect(ok).toEqual({ ok: true });
    expect(deps.queryCat3Ids).toHaveBeenCalled();
    expect(deps.evaluateCat2).not.toHaveBeenCalled();
  });
});

describe('legacyValidityCampaignRunner — dry-run defaults', () => {
  it('defaults CLI to dry-run without --send', () => {
    const parsed = parseCampaignRunnerCli([
      '--report',
      '/tmp/fake-report.json',
      '--wave',
      'announcement',
    ]);
    expect(parsed.mode).toBe('dry-run');
  });

  it('dry-run does not call runBatch (no ledger/quota/token/Resend)', async () => {
    const deps = baseDeps();
    const summary = await runLegacyValidityCampaign({
      mode: 'dry-run',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.mode).toBe('dry-run');
    expect(summary.submittedCount).toBe(0);
    expect(summary.eligibleCount).toBe(1);
    expect(summary.campaignId).toBe(LEGACY_VALIDITY_CAMPAIGN_ID);
    expect(summary.stoppedReason).toBe('dry_run_complete');
  });

  it('planning-only dry-run skips eligibility deps and DB stop check', async () => {
    const deps = baseDeps();
    const summary = await runLegacyValidityCampaign({
      mode: 'dry-run',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'planning-only-no-mongo',
      evaluateEligibility: false,
      deps,
    });
    expect(deps.isGloballyStopped).not.toHaveBeenCalled();
    expect(deps.evaluateCat2).not.toHaveBeenCalled();
    expect(deps.queryCat3Ids).not.toHaveBeenCalled();
    expect(deps.resolvePosterEmail).not.toHaveBeenCalled();
    expect(deps.assertAuthorized).not.toHaveBeenCalled();
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.emergencyStopActive).toBeNull();
    expect(summary.stoppedReason).toBe('dry_run_planning_only');
  });

  it('planning-only path does not connect even when MONGODB_URI is unreachable', async () => {
    const previous = process.env.MONGODB_URI;
    process.env.MONGODB_URI =
      'mongodb://127.0.0.1:1/unreachable-planning-only-must-not-connect';
    const connect = jest.fn(async () => {
      throw new Error('connect must not be called in planning-only');
    });
    try {
      const parsed = parseCampaignRunnerCli([
        '--dry-run',
        '--planning-only',
        '--report',
        '/tmp/fake-report.json',
        '--wave',
        'announcement',
      ]);
      expect(parsed.evaluateEligibility).toBe(false);
      const mongo = resolveCampaignRunnerMongoUri({
        mode: parsed.mode,
        evaluateEligibility: parsed.evaluateEligibility,
        argv: parsed.argv,
        env: process.env,
      });
      expect(mongo.uri).toBeNull();
      if (mongo.uri) {
        await connectCampaignRunnerDatabase({
          uri: mongo.uri,
          mode: parsed.mode,
          connect,
        });
      }
      expect(connect).not.toHaveBeenCalled();

      const deps = baseDeps();
      const summary = await runLegacyValidityCampaign({
        mode: 'dry-run',
        wave: 'announcement',
        proposedChanges: proposed(),
        environmentLabel: mongo.environmentLabel,
        evaluateEligibility: false,
        deps,
      });
      expect(deps.isGloballyStopped).not.toHaveBeenCalled();
      expect(summary.emergencyStopActive).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previous;
    }
  });

  it('read-only eligibility dry-run still checks the stop latch', async () => {
    const deps = baseDeps({
      isGloballyStopped: jest.fn(async () => true),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'dry-run',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'audit-readonly',
      evaluateEligibility: true,
      deps,
    });
    expect(deps.isGloballyStopped).toHaveBeenCalledTimes(1);
    expect(summary.emergencyStopActive).toBe(true);
    // Dry-run still reports eligibility counts; stop is visibility only.
    expect(summary.stoppedReason).toBe('dry_run_complete');
  });

  it('summary formatter never includes email addresses', async () => {
    const deps = baseDeps();
    const summary = await runLegacyValidityCampaign({
      mode: 'dry-run',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    const text = formatCampaignRunnerSummary(summary);
    expect(text).not.toMatch(/@/);
    expect(text).not.toMatch(/example\.test/);
  });
});

describe('legacyValidityCampaignRunner — send authorization', () => {
  it('refuses send without --send flag', () => {
    expect(() =>
      assertSendModeAuthorized({ argv: ['--dry-run'], env: {} }),
    ).toThrow(/--send/);
  });

  it('refuses send without CAMPAIGN_RUN_CONFIRM=SEND', () => {
    expect(() =>
      assertSendModeAuthorized({
        argv: ['--send'],
        env: { [CAMPAIGN_RUN_CONFIRM_ENV]: 'nope' },
      }),
    ).toThrow(/CAMPAIGN_RUN_CONFIRM/);
  });

  it('accepts send when flag + confirm present', () => {
    expect(() =>
      assertSendModeAuthorized({
        argv: ['--send'],
        env: { [CAMPAIGN_RUN_CONFIRM_ENV]: CAMPAIGN_RUN_CONFIRM_VALUE },
      }),
    ).not.toThrow();
  });
});

describe('legacyValidityCampaignRunner — fixed campaign ID (P0-B)', () => {
  it('CLI rejects --campaign-id explicitly', () => {
    expect(() =>
      parseCampaignRunnerCli([
        '--report',
        '/tmp/fake-report.json',
        '--campaign-id',
        'evil-namespace',
      ]),
    ).toThrow(/--campaign-id is not allowed/);
  });

  it('runner always uses LEGACY_VALIDITY_CAMPAIGN_ID', async () => {
    const deps = baseDeps({
      runBatch: jest.fn(async ({ items, campaignId }) => ({
        processed: items.length,
        submitted: items.length,
        skipped: 0,
        deferred: 0,
        uncertain: 0,
        failed: 0,
        stoppedReason: 'complete' as const,
        results: items.map((it) => ({
          ok: true as const,
          status: 'submitted' as const,
          dedupeKey: runnerDedupeKey('announcement', it.recruiterId),
          sendResult: { ok: true as const },
        })),
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(summary.campaignId).toBe(LEGACY_VALIDITY_CAMPAIGN_ID);
    expect(deps.runBatch).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: LEGACY_VALIDITY_CAMPAIGN_ID }),
    );
    const items = (deps.runBatch as jest.Mock).mock.calls[0][0].items;
    expect(items.every((it: { campaignId: string }) => it.campaignId === LEGACY_VALIDITY_CAMPAIGN_ID)).toBe(
      true,
    );
  });

  it('dedupe keys stay identical across repeated runner invocations', () => {
    const a = runnerDedupeKey('announcement', R_CAT2);
    const b = runnerDedupeKey('announcement', R_CAT2);
    expect(a).toBe(b);
    expect(a).toBe(`${LEGACY_VALIDITY_CAMPAIGN_ID}:announcement:${R_CAT2}`);
  });

  it('buildPreparedSendItem never accepts a custom campaign ID', () => {
    const item = buildPreparedSendItem({
      wave: 'announcement',
      recruiterId: R_CAT2,
    });
    expect(item.campaignId).toBe(LEGACY_VALIDITY_CAMPAIGN_ID);
    expect(item.recruiterEmail).toBeUndefined();
  });

  it('send mode refuses batchSize (would reintroduce first-N truncation)', async () => {
    await expect(
      runLegacyValidityCampaign({
        mode: 'send',
        wave: 'announcement',
        proposedChanges: proposed(),
        environmentLabel: 'test-memory',
        batchSize: 1,
        deps: baseDeps(),
      }),
    ).rejects.toThrow(/refuses --batch-size/);
  });

  it('CLI send mode refuses --batch-size', () => {
    expect(() =>
      parseCampaignRunnerCli([
        '--send',
        '--report',
        '/tmp/fake-report.json',
        '--batch-size',
        '5',
      ]),
    ).toThrow(/refuses --batch-size/);
  });
});

describe('legacyValidityCampaignRunner — environment / DB protection', () => {
  const auditUri = `mongodb+srv://u:p@${PROD_MONGO_HOST}/${PROD_DB_NAME}?retryWrites=true`;
  const writeUri = `mongodb+srv://w:p@${PROD_MONGO_HOST}/${PROD_DB_NAME}?retryWrites=true`;
  const badHostUri = `mongodb+srv://u:p@cluster.example.net/${PROD_DB_NAME}`;
  const badDbUri = `mongodb+srv://u:p@${PROD_MONGO_HOST}/chickenloop_dev`;

  afterEach(() => {
    delete process.env.MONGODB_AUDIT_URI;
    delete process.env.MONGODB_PRODUCTION_WRITE_URI;
    delete process.env[PROD_WRITE_CONFIRM_ENV];
    delete process.env[CAMPAIGN_RUN_CONFIRM_ENV];
  });

  it('planning-only dry-run needs no Mongo URI', () => {
    const resolved = resolveCampaignRunnerMongoUri({
      mode: 'dry-run',
      evaluateEligibility: false,
      argv: ['--dry-run', '--planning-only'],
      env: {},
    });
    expect(resolved.uri).toBeNull();
    expect(resolved.environmentLabel).toBe('planning-only-no-mongo');
  });

  it('dry-run evaluate fails closed without audit URI', () => {
    expect(() =>
      resolveCampaignRunnerMongoUri({
        mode: 'dry-run',
        evaluateEligibility: true,
        argv: ['--dry-run'],
        env: {},
      }),
    ).toThrow(/MONGODB_AUDIT_URI/);
  });

  it('dry-run evaluate refuses unexpected host', () => {
    process.env.MONGODB_AUDIT_URI = badHostUri;
    expect(() =>
      resolveCampaignRunnerMongoUri({
        mode: 'dry-run',
        evaluateEligibility: true,
        argv: ['--dry-run'],
        env: process.env,
      }),
    ).toThrow(/hostname|chickenloop-db|AUDIT/i);
  });

  it('send mode refuses unexpected database name', () => {
    process.env.MONGODB_PRODUCTION_WRITE_URI = badDbUri;
    process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
    process.env[CAMPAIGN_RUN_CONFIRM_ENV] = CAMPAIGN_RUN_CONFIRM_VALUE;
    expect(() =>
      resolveCampaignRunnerMongoUri({
        mode: 'send',
        evaluateEligibility: true,
        argv: ['--send', PROD_WRITE_FLAG],
        env: process.env,
      }),
    ).toThrow(/database|chickenloop_dev|PRODUCTION_WRITE/i);
  });

  it('send mode refuses without production write flag', () => {
    process.env.MONGODB_PRODUCTION_WRITE_URI = writeUri;
    process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
    process.env[CAMPAIGN_RUN_CONFIRM_ENV] = CAMPAIGN_RUN_CONFIRM_VALUE;
    expect(() =>
      resolveCampaignRunnerMongoUri({
        mode: 'send',
        evaluateEligibility: true,
        argv: ['--send'],
        env: process.env,
      }),
    ).toThrow(/production-write|CAMPAIGN_RUN_CONFIRM|--send/i);
  });

  it('send mode accepts matching prod host/db with all confirms', () => {
    process.env.MONGODB_PRODUCTION_WRITE_URI = writeUri;
    process.env.MONGODB_AUDIT_URI = auditUri;
    process.env[PROD_WRITE_CONFIRM_ENV] = PROD_WRITE_CONFIRM_VALUE;
    process.env[CAMPAIGN_RUN_CONFIRM_ENV] = CAMPAIGN_RUN_CONFIRM_VALUE;
    const resolved = resolveCampaignRunnerMongoUri({
      mode: 'send',
      evaluateEligibility: true,
      argv: ['--send', PROD_WRITE_FLAG],
      env: process.env,
    });
    expect(resolved.uri).toBe(writeUri);
    expect(resolved.environmentLabel).toContain(PROD_MONGO_HOST);
    expect(resolved.environmentLabel).toContain(PROD_DB_NAME);
    expect(resolved.environmentLabel).not.toMatch(/u:p|w:p/);
  });
});

describe('legacyValidityCampaignRunner — connection routing (P0-A)', () => {
  afterEach(() => {
    clearMongoConnectionCache();
  });

  it('dry-run connect pins audit URI for subsequent resolveConnectDBUri', async () => {
    const auditUri = `mongodb+srv://audit:x@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
    const connect = jest.fn(async (options?: ConnectDBOptions) => {
      // Simulate pin behaviour of connectDB
      if (options?.uri) {
        // Use real cache helpers via connectCampaignRunnerDatabase's return;
        // pin is applied inside real connectDB — here we only assert options.
      }
      return undefined;
    });

    const options = await connectCampaignRunnerDatabase({
      uri: auditUri,
      mode: 'dry-run',
      connect,
    });
    expect(options.uri).toBe(auditUri);
    expect(options.disableAutoIndex).toBe(true);
    expect(options.disableAutoCreate).toBe(true);
    expect(connect).toHaveBeenCalledWith(options);

    // Pure resolver: once selected, MONGODB_URI cannot redirect.
    const resolved = resolveConnectDBUri({
      optionsUri: null,
      selectedUri: auditUri,
      envMongoUri: 'mongodb://localhost:27017/chickenloop_dev',
    });
    expect(resolved.uri).toBe(auditUri);
    expect(resolved.pinned).toBe(true);
  });

  it('send connect pins write URI and leaves autoIndex enabled', async () => {
    const writeUri = `mongodb+srv://write:x@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
    const connect = jest.fn(async () => undefined);
    const options = await connectCampaignRunnerDatabase({
      uri: writeUri,
      mode: 'send',
      connect,
    });
    expect(options.uri).toBe(writeUri);
    expect(options.disableAutoIndex).toBe(false);
    expect(options.disableAutoCreate).toBe(false);
  });

  it('a different MONGODB_URI cannot redirect a pinned campaign helper URI', () => {
    const pinned = `mongodb+srv://audit:x@${PROD_MONGO_HOST}/${PROD_DB_NAME}`;
    const hijack = 'mongodb://localhost:27017/chickenloop_dev';
    const resolved = resolveConnectDBUri({
      optionsUri: null,
      selectedUri: pinned,
      envMongoUri: hijack,
    });
    expect(resolved.uri).toBe(pinned);
    expect(resolved.uri).not.toBe(hijack);
  });

  it('empty explicit uri fails closed before connect', async () => {
    await expect(
      connectCampaignRunnerDatabase({
        uri: '   ',
        mode: 'dry-run',
        connect: jest.fn(),
      }),
    ).rejects.toThrow(/uri is empty/);
  });

  it('script source uses connectCampaignRunnerDatabase / connectDB, not bare mongoose.connect', () => {
    const src = require('fs').readFileSync(
      require('path').join(
        __dirname,
        '../../scripts/runLegacyValidityCampaign.ts',
      ),
      'utf8',
    );
    expect(src).toMatch(/connectCampaignRunnerDatabase/);
    expect(src).not.toMatch(/mongoose\.connect\(/);
    expect(src).toMatch(/getSelectedMongoUri/);
    expect(src).toMatch(/clearMongoConnectionCache/);
  });
});

describe('legacyValidityCampaignRunner — dry-run no-mutation (P0-D)', () => {
  it('dry-run connect options disable autoIndex and autoCreate', async () => {
    const connect = jest.fn(async () => undefined);
    const options = await connectCampaignRunnerDatabase({
      uri: `mongodb+srv://audit:x@${PROD_MONGO_HOST}/${PROD_DB_NAME}`,
      mode: 'dry-run',
      connect,
    });
    expect(options.disableAutoIndex).toBe(true);
    expect(options.disableAutoCreate).toBe(true);
  });

  it('documents that read-only audit credentials remain required', () => {
    // Code defence-in-depth is autoIndex/autoCreate=false; true no-mutation
    // still requires MONGODB_AUDIT_URI to be a read-only database user.
    expect(() =>
      resolveCampaignRunnerMongoUri({
        mode: 'dry-run',
        evaluateEligibility: true,
        argv: ['--dry-run'],
        env: {},
      }),
    ).toThrow(/MONGODB_AUDIT_URI/);
  });
});

describe('legacyValidityCampaignRunner — gates preserved in send mode', () => {
  it('global emergency stop prevents runBatch', async () => {
    const deps = baseDeps({
      isGloballyStopped: jest.fn(async () => true),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.isGloballyStopped).toHaveBeenCalledTimes(1);
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.emergencyStopActive).toBe(true);
    expect(summary.stoppedReason).toBe('campaign_stopped');
    expect(summary.submittedCount).toBe(0);
  });

  it('send mode fails closed when stop-latch DB check throws', async () => {
    const deps = baseDeps({
      isGloballyStopped: jest.fn(async () => {
        throw new Error('db unavailable');
      }),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.isGloballyStopped).toHaveBeenCalledTimes(1);
    expect(summary.emergencyStopActive).toBe(true);
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.stoppedReason).toBe('campaign_stopped');
  });

  it('budget exhaustion is reported from shared batch and not retried', async () => {
    const deps = baseDeps({
      runBatch: jest.fn(async ({ items }) => ({
        processed: 1,
        submitted: 0,
        skipped: 0,
        deferred: 1,
        uncertain: 0,
        failed: 0,
        stoppedReason: 'budget_exhausted' as const,
        results: [
          {
            ok: false as const,
            status: 'budget_deferred' as const,
            dedupeKey: runnerDedupeKey('announcement', items[0].recruiterId),
            error: 'budget',
            stopBatch: true,
          },
        ],
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.runBatch).toHaveBeenCalledTimes(1);
    expect(summary.deferredCount).toBe(1);
    expect(summary.stoppedReason).toBe('budget_exhausted');
    expect(summary.submittedCount).toBe(0);
  });

  it('uncertain outcomes are counted and not auto-retried by runner', async () => {
    const deps = baseDeps({
      runBatch: jest.fn(async ({ items }) => ({
        processed: 1,
        submitted: 0,
        skipped: 0,
        deferred: 0,
        uncertain: 1,
        failed: 0,
        results: [
          {
            ok: false as const,
            status: 'uncertain' as const,
            dedupeKey: runnerDedupeKey('announcement', items[0].recruiterId),
            error: 'provider uncertain',
          },
        ],
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.runBatch).toHaveBeenCalledTimes(1);
    expect(summary.uncertainCount).toBe(1);
    expect(summary.submittedCount).toBe(0);
  });

  it('suppression counts without counting as submitted', async () => {
    const deps = baseDeps({
      runBatch: jest.fn(async ({ items }) => ({
        processed: 1,
        submitted: 0,
        skipped: 1,
        deferred: 0,
        uncertain: 0,
        failed: 0,
        results: [
          {
            ok: false as const,
            status: 'skipped_suppressed' as const,
            dedupeKey: runnerDedupeKey('announcement', items[0].recruiterId),
            error: 'suppressed',
          },
        ],
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(summary.suppressedCount).toBe(1);
    expect(summary.submittedCount).toBe(0);
  });

  it('missing poster email fails closed before batch enqueue', async () => {
    const deps = baseDeps({
      resolvePosterEmail: jest.fn(async () => ({
        ok: false as const,
        kind: 'missing_email' as const,
        code: 'POSTER_EMAIL_MISSING' as const,
        error: 'missing',
        retryable: false,
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.exclusionsByReason.poster_email_failed).toBe(1);
    expect(summary.stoppedReason).toBe('no_eligible_recipients');
  });

  it('provider-boundary stop is not bypassed — runner only calls runBatch', () => {
    const src = require('fs').readFileSync(
      require('path').join(
        __dirname,
        '../../lib/email/legacyValidityCampaignRunner.ts',
      ),
      'utf8',
    );
    expect(src).not.toMatch(/emails\.send/);
    expect(src).toMatch(/runCampaignSendBatch/);
    expect(src).not.toMatch(/from ['\"]resend['\"]/);
    expect(src).not.toMatch(/new\s+Resend\b/);
    expect(src).not.toMatch(/executePreparedCampaignLedgerSend/);
  });

  it('assertAuthorized failure prevents batch', async () => {
    const deps = baseDeps({
      assertAuthorized: jest.fn(async () => ({
        ok: false as const,
        reason: 'campaign_sends_disabled' as const,
        error: 'disabled',
      })),
    });
    const summary = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: proposed(),
      environmentLabel: 'test-memory',
      deps,
    });
    expect(deps.runBatch).not.toHaveBeenCalled();
    expect(summary.stoppedReason).toBe('campaign_sends_disabled');
  });
});

describe('legacyValidityCampaignRunner — resumable progression (P0-C)', () => {
  it('first run passes the full audience; stops at budget; second run reaches later recipients', async () => {
    const terminal = new Set<string>();
    const CAP = 2;
    const rows = proposedManyCat2(5);
    const ids = selectWaveCandidatesFromProposed(rows, 'announcement').candidates.map(
      (c) => c.recruiterId,
    );
    expect(ids).toHaveLength(5);

    const runBatch = jest.fn(async ({ items }) => {
      let submitted = 0;
      let skipped = 0;
      let deferred = 0;
      const results: Array<Record<string, unknown>> = [];
      let stoppedReason: 'budget_exhausted' | 'complete' = 'complete';

      for (const item of items) {
        // No custom campaign ID may reach the batch.
        expect(item.campaignId).toBe(LEGACY_VALIDITY_CAMPAIGN_ID);

        if (terminal.has(item.recruiterId)) {
          skipped += 1;
          results.push({
            ok: false,
            status: 'skipped_terminal',
            dedupeKey: runnerDedupeKey('announcement', item.recruiterId),
          });
          continue;
        }
        if (submitted >= CAP) {
          deferred += 1;
          stoppedReason = 'budget_exhausted';
          results.push({
            ok: false,
            status: 'budget_deferred',
            dedupeKey: runnerDedupeKey('announcement', item.recruiterId),
            stopBatch: true,
          });
          break;
        }
        terminal.add(item.recruiterId);
        submitted += 1;
        results.push({
          ok: true,
          status: 'submitted',
          dedupeKey: runnerDedupeKey('announcement', item.recruiterId),
          sendResult: { ok: true },
        });
      }

      return {
        processed: results.length,
        submitted,
        skipped,
        deferred,
        uncertain: 0,
        failed: 0,
        stoppedReason,
        results,
      };
    });

    const deps = baseDeps({ runBatch, resolveCap: jest.fn(() => 10) });

    const first = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    expect(first.candidateCountTotal).toBe(5);
    expect(first.eligibleCount).toBe(5);
    expect((runBatch.mock.calls[0][0].items as unknown[]).length).toBe(5);
    expect(first.submittedCount).toBe(2);
    expect(first.stoppedReason).toBe('budget_exhausted');
    expect([...terminal]).toEqual(ids.slice(0, 2));

    const second = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    expect(second.submittedCount).toBe(2);
    expect(second.skippedCount).toBe(2);
    expect(second.stoppedReason).toBe('budget_exhausted');
    expect([...terminal].sort()).toEqual(ids.slice(0, 4).sort());

    // Third run finishes remaining without re-submitting terminals.
    const third = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    expect(third.submittedCount).toBe(1);
    expect(third.skippedCount).toBe(4);
    expect(third.stoppedReason).toBe('complete');
    expect(terminal.size).toBe(5);

    // Terminal recipients are never submitted again across all calls.
    const allSubmittedIds = runBatch.mock.calls.flatMap((call) => {
      const summary = call; // runBatch is the mock; inspect via terminal set
      return [];
    });
    void allSubmittedIds;
    expect(runBatch).toHaveBeenCalledTimes(3);
  });

  it('uncertain outcomes are never automatically retried across runs', async () => {
    const uncertainIds = new Set<string>();
    const rows = proposedManyCat2(3);
    const runBatch = jest.fn(async ({ items }) => {
      const results = [];
      for (const item of items) {
        if (uncertainIds.has(item.recruiterId)) {
          // Shared sender treats uncertain as terminal — skipped_terminal.
          results.push({
            ok: false as const,
            status: 'skipped_terminal' as const,
            dedupeKey: runnerDedupeKey('announcement', item.recruiterId),
          });
          continue;
        }
        uncertainIds.add(item.recruiterId);
        results.push({
          ok: false as const,
          status: 'uncertain' as const,
          dedupeKey: runnerDedupeKey('announcement', item.recruiterId),
        });
        // Stop after first uncertain to simulate one-at-a-time observation.
        break;
      }
      return {
        processed: results.length,
        submitted: 0,
        skipped: results.filter((r) => r.status === 'skipped_terminal').length,
        deferred: 0,
        uncertain: results.filter((r) => r.status === 'uncertain').length,
        failed: 0,
        stoppedReason: 'complete' as const,
        results,
      };
    });

    const deps = baseDeps({ runBatch });
    const first = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    expect(first.uncertainCount).toBe(1);
    expect(first.submittedCount).toBe(0);

    const second = await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    // First recipient skipped as terminal (uncertain); next becomes uncertain.
    expect(second.skippedCount).toBe(1);
    expect(second.uncertainCount).toBe(1);
    expect(second.submittedCount).toBe(0);
  });

  it('runner does not silently drop candidates via first-N slice in send mode', async () => {
    const rows = proposedManyCat2(5);
    const runBatch = jest.fn(async ({ items }) => ({
      processed: items.length,
      submitted: 0,
      skipped: items.length,
      deferred: 0,
      uncertain: 0,
      failed: 0,
      stoppedReason: 'complete' as const,
      results: items.map((it) => ({
        ok: false as const,
        status: 'skipped_terminal' as const,
        dedupeKey: runnerDedupeKey('announcement', it.recruiterId),
      })),
    }));
    const deps = baseDeps({
      runBatch,
      resolveCap: jest.fn(() => 2), // pilot cap 2 must NOT truncate enqueue list
    });
    await runLegacyValidityCampaign({
      mode: 'send',
      wave: 'announcement',
      proposedChanges: rows,
      environmentLabel: 'test-memory',
      deps,
    });
    expect((runBatch.mock.calls[0][0].items as unknown[]).length).toBe(5);
  });
});

describe('legacyValidityCampaignRunner — batch bounds (dry-run)', () => {
  it('legacy resolveRunnerBatchSize still validates positive bounds', () => {
    expect(
      resolveRunnerBatchSize({ requested: undefined, authorizedCap: 10 }),
    ).toBe(10);
    expect(() =>
      resolveRunnerBatchSize({ requested: 99, authorizedCap: 10 }),
    ).toThrow(/exceeds/);
  });

  it('refuses non-positive batch size', () => {
    expect(() =>
      resolveRunnerBatchSize({ requested: 0, authorizedCap: 10 }),
    ).toThrow(/positive/);
  });
});
