import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Per-UTC-day operational send budget counter for a campaign.
 * `reservedCount` includes active claims + successful sends counted that day.
 * Not a Resend account quota — Chickenloop safety budget only.
 */

export interface ICampaignEmailBudgetDay extends Document {
  campaignId: string;
  /** YYYY-MM-DD (UTC) */
  utcDay: string;
  reservedCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const CampaignEmailBudgetDaySchema = new Schema(
  {
    campaignId: { type: String, required: true },
    utcDay: { type: String, required: true },
    reservedCount: { type: Number, required: true, default: 0, min: 0 },
  },
  { timestamps: true },
);

CampaignEmailBudgetDaySchema.index(
  { campaignId: 1, utcDay: 1 },
  { unique: true },
);

const CampaignEmailBudgetDay =
  (mongoose.models.CampaignEmailBudgetDay as Model<ICampaignEmailBudgetDay>) ||
  mongoose.model<ICampaignEmailBudgetDay>(
    'CampaignEmailBudgetDay',
    CampaignEmailBudgetDaySchema,
  );

export default CampaignEmailBudgetDay;
