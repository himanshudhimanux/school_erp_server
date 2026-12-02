import mongoose from 'mongoose';
import { tenantPlugin } from '../../plugins/tenant.plugin.js';

const { ObjectId } = mongoose.Schema.Types;

/**
 * Issued student certificates.
 *  transfer   Transfer Certificate (TC): the student leaves the school
 *  character  Character certificate: conduct during the period of study
 *  no_dues    No Dues certificate: fees, library and hostel are clear
 *
 * `data` is a snapshot of everything printed (school header, student details, dues), taken
 * when the certificate is issued, so later edits never change an issued certificate.
 */
export const CERTIFICATE_TYPES = ['transfer', 'character', 'no_dues'];
export const CERTIFICATE_PREFIX = { transfer: 'TC', character: 'CC', no_dues: 'ND' };
export const CONDUCT_GRADES = ['Excellent', 'Very good', 'Good', 'Satisfactory'];

const certificateSchema = new mongoose.Schema(
  {
    type: { type: String, enum: CERTIFICATE_TYPES, required: true },
    certificateNo: { type: String, required: true, maxlength: 30 },
    studentId: { type: ObjectId, ref: 'Student', required: true },
    campusId: { type: ObjectId, ref: 'Campus', required: true },
    issuedOn: { type: Date, required: true },
    status: { type: String, enum: ['issued', 'cancelled'], default: 'issued' },
    data: { type: mongoose.Schema.Types.Mixed, required: true },
    // A TC issued while dues were still open: why, and what was open at the time.
    duesOverride: {
      type: { _id: false, reason: { type: String, maxlength: 300 }, dues: mongoose.Schema.Types.Mixed },
      default: null,
    },
    issuedBy: { type: ObjectId, ref: 'User' },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: ObjectId, ref: 'User', default: null },
    cancelReason: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true, minimize: false },
);
certificateSchema.plugin(tenantPlugin);
certificateSchema.index({ schoolId: 1, certificateNo: 1 }, { unique: true });
certificateSchema.index({ schoolId: 1, studentId: 1, createdAt: -1 });
certificateSchema.index({ schoolId: 1, type: 1, createdAt: -1 });
// A student has at most one valid TC.
certificateSchema.index({ schoolId: 1, studentId: 1 }, { unique: true, name: 'one_valid_tc', partialFilterExpression: { type: 'transfer', status: 'issued' } });
export const Certificate = mongoose.model('Certificate', certificateSchema);
