import mongoose, { Schema, Document, Model, Types } from 'mongoose';

export const TALENT_SEARCH_ANALYTICS_EVENTS = [
  'talent_search',
  'talent_search_page',
  'talent_profile_view',
  'email_revealed',
  'phone_revealed',
  'contact_email_clicked',
  'contact_phone_clicked',
  'candidate_contacted',
] as const;

export type TalentSearchAnalyticsEvent = (typeof TALENT_SEARCH_ANALYTICS_EVENTS)[number];

export const TALENT_SEARCH_ANALYTICS_ROLES = ['recruiter', 'admin'] as const;
export type TalentSearchAnalyticsRole = (typeof TALENT_SEARCH_ANALYTICS_ROLES)[number];

export interface ITalentSearchAnalytics extends Document {
  event: TalentSearchAnalyticsEvent;
  recruiterId: Types.ObjectId;
  role: TalentSearchAnalyticsRole;
  /** Recruiter's company at event time (optional; absent on historical events). */
  companyId?: Types.ObjectId | null;
  filters?: Record<string, unknown>;
  activeFilterKeys?: string[];
  resultCount?: number | null;
  /** CV id for profile/contact events (not User id). */
  candidateId?: Types.ObjectId | null;
  /** Optional vacancy context (e.g. Contact Candidate). */
  jobId?: Types.ObjectId | null;
  /**
   * Atomic dedupe key (sparse unique). Used for contact events; absent on search/view.
   * Never store email/phone values.
   */
  dedupeKey?: string | null;
  createdAt: Date;
}

const TalentSearchAnalyticsSchema: Schema = new Schema(
  {
    event: {
      type: String,
      enum: TALENT_SEARCH_ANALYTICS_EVENTS,
      required: true,
      index: true,
    },
    recruiterId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    role: {
      type: String,
      enum: TALENT_SEARCH_ANALYTICS_ROLES,
      required: true,
      index: true,
    },
    companyId: {
      type: Schema.Types.ObjectId,
      ref: 'Company',
      required: false,
      default: null,
    },
    filters: {
      type: Schema.Types.Mixed,
    },
    activeFilterKeys: {
      type: [String],
      default: [],
    },
    resultCount: {
      type: Number,
      default: null,
    },
    candidateId: {
      type: Schema.Types.ObjectId,
      ref: 'CV',
      default: null,
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: 'Job',
      default: null,
    },
    dedupeKey: {
      type: String,
      // No default — field must be absent on ordinary search/view events so the
      // sparse unique index does not index null and collide across documents.
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    collection: 'talentSearchAnalytics',
  }
);

TalentSearchAnalyticsSchema.index({ createdAt: -1 });
TalentSearchAnalyticsSchema.index({ event: 1, role: 1, createdAt: -1 });
TalentSearchAnalyticsSchema.index({ recruiterId: 1, createdAt: -1 });
TalentSearchAnalyticsSchema.index({ companyId: 1, createdAt: -1 });
TalentSearchAnalyticsSchema.index({ event: 1, recruiterId: 1, candidateId: 1, createdAt: -1 });
TalentSearchAnalyticsSchema.index(
  { dedupeKey: 1 },
  { unique: true, sparse: true, name: 'talentSearchAnalytics_dedupeKey_unique' }
);

const TalentSearchAnalytics: Model<ITalentSearchAnalytics> =
  (mongoose.models.TalentSearchAnalytics as Model<ITalentSearchAnalytics>) ||
  mongoose.model<ITalentSearchAnalytics>('TalentSearchAnalytics', TalentSearchAnalyticsSchema);

export default TalentSearchAnalytics;
