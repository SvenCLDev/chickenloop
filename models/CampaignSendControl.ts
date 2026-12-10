import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * DB-backed campaign control latch (emergency stop without redeploy).
 * Not seeded by default — missing document means "not stopped via DB".
 * Combined with env CAMPAIGN_SENDS_STOPPED in campaignSendControls.
 */

export const CAMPAIGN_GLOBAL_STOP_KEY = 'legacy_validity_campaign_global_stop';

export interface ICampaignSendControl extends Document {
  key: string;
  /** When true, new campaign provider submissions must be refused. */
  stopped: boolean;
  note?: string | null;
  /** Set on first transition to stopped; preserved across idempotent re-activates. */
  stoppedAt?: Date | null;
  stoppedByUserId?: string | null;
  stoppedByEmail?: string | null;
  /** Set on explicit resume; not cleared automatically. */
  clearedAt?: Date | null;
  clearedByUserId?: string | null;
  clearedByEmail?: string | null;
  updatedAt: Date;
  createdAt: Date;
}

const CampaignSendControlSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    stopped: { type: Boolean, required: true, default: false },
    note: { type: String, default: null },
    stoppedAt: { type: Date, default: null },
    stoppedByUserId: { type: String, default: null },
    stoppedByEmail: { type: String, default: null },
    clearedAt: { type: Date, default: null },
    clearedByUserId: { type: String, default: null },
    clearedByEmail: { type: String, default: null },
  },
  { timestamps: true },
);

const CampaignSendControl =
  (mongoose.models.CampaignSendControl as Model<ICampaignSendControl>) ||
  mongoose.model<ICampaignSendControl>(
    'CampaignSendControl',
    CampaignSendControlSchema,
  );

export default CampaignSendControl;
