import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IUser extends Document {
  email: string;
  password?: string;
  role?: 'recruiter' | 'job-seeker' | 'admin' | null;
  name?: string;

  providers?: {
    google?: { id: string };
    facebook?: { id: string };
    credentials?: { passwordHash: string };
  };

  favouriteJobs?: mongoose.Types.ObjectId[];
  favouriteCandidates?: mongoose.Types.ObjectId[];
  favouriteTalentAlertPrefs?: Array<{
    cvId: mongoose.Types.ObjectId;
    notifyWhenAvailableNow: boolean;
    notifyWhenAvailableSoon: boolean;
  }>;

  companyId?: mongoose.Types.ObjectId;

  lastOnline?: Date;

  /** Total successful logins (recruiters and job seekers only) */
  loginCount?: number;

  notesEnabled?: boolean;

  /** Beta access to Verified Talent Network profile editor */
  talentNetworkBeta?: boolean;

  /** Talent Network intro modal campaign the user permanently dismissed */
  talentNetworkIntroDismissedCampaign?: string | null;

  mustResetPassword?: boolean;
  passwordMigrated?: boolean;

  /** Recruiter 7-day follow-up email tracking */
  recruiterFollowUpEmailSent?: boolean;
  lastRecruiterFollowUpEmailAt?: Date | null;

  /**
   * First-touch acquisition attribution (set once at registration; never overwrite).
   */
  acquisition?: {
    sourceCategory?: string;
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_term?: string;
    utm_content?: string;
    referrer?: string;
    capturedAt?: Date;
  };

  // 🔹 Migration metadata
  legacy?: {
    source: 'drupal7' | 'drupal';
    userId?: number;
    drupalUid?: string;
    migratedAt?: Date;
    roles?: string[];
  };

  createdAt: Date;
  updatedAt: Date;
}

const UserSchema: Schema = new Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      index: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: false,
    },
    role: {
      type: String,
      enum: ['recruiter', 'job-seeker', 'admin'],
      required: false,
      default: null,
    },
    name: {
      type: String,
      required: false,
    },
    providers: {
      google: {
        id: { type: String },
      },
      facebook: {
        id: { type: String },
      },
      credentials: {
        passwordHash: { type: String },
      },
      default: {},
    },
    favouriteJobs: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Job',
      },
    ],
    favouriteCandidates: [
      {
        type: Schema.Types.ObjectId,
        ref: 'CV',
      },
    ],
    favouriteTalentAlertPrefs: [
      {
        cvId: {
          type: Schema.Types.ObjectId,
          ref: 'CV',
          required: true,
        },
        notifyWhenAvailableNow: {
          type: Boolean,
          default: true,
        },
        notifyWhenAvailableSoon: {
          type: Boolean,
          default: false,
        },
      },
    ],
    companyId: {
      type: Schema.Types.ObjectId,
      ref: 'Company',
      required: false,
      index: true,
    },
    lastOnline: Date,
    loginCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    notesEnabled: {
      type: Boolean,
      default: true,
    },
    talentNetworkBeta: {
      type: Boolean,
      default: false,
    },
    talentNetworkIntroDismissedCampaign: {
      type: String,
      required: false,
      default: null,
    },
    mustResetPassword: {
      type: Boolean,
      default: false,
      index: true,
    },
    passwordMigrated: {
      type: Boolean,
      default: false,
    },
    recruiterFollowUpEmailSent: {
      type: Boolean,
      default: false,
    },
    lastRecruiterFollowUpEmailAt: {
      type: Date,
      default: null,
    },

    acquisition: {
      sourceCategory: { type: String },
      utm_source: { type: String },
      utm_medium: { type: String },
      utm_campaign: { type: String },
      utm_term: { type: String },
      utm_content: { type: String },
      referrer: { type: String },
      capturedAt: { type: Date },
    },

    // 🔹 Legacy / migration
    legacy: {
      source: {
        type: String,
        enum: ['drupal7', 'drupal'],
      },
      userId: Number,
      drupalUid: String,
      migratedAt: Date,
      roles: [String],
    },
  },
  { timestamps: true }
);

UserSchema.index({ 'acquisition.sourceCategory': 1, createdAt: -1 });

const User = (mongoose.models.User as Model<IUser>) ||
  mongoose.model<IUser>('User', UserSchema);

export default User;
