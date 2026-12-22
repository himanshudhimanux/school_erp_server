import mongoose from 'mongoose';
import { tenantPlugin } from '../../plugins/tenant.plugin.js';

const { ObjectId } = mongoose.Schema.Types;

export const HOMEWORK_STATUSES = ['published', 'cancelled'];

/**
 * Homework set for one section and subject. Students and parents of that section see it
 * through the portal. There are no file attachments or student submissions yet.
 */
const homeworkSchema = new mongoose.Schema(
  {
    sessionId: { type: ObjectId, ref: 'AcademicSession', required: true },
    classId: { type: ObjectId, ref: 'SchoolClass', required: true },
    sectionId: { type: ObjectId, ref: 'Section', required: true },
    subjectId: { type: ObjectId, ref: 'Subject', required: true },
    title: { type: String, required: true, trim: true, maxlength: 150 },
    instructions: { type: String, trim: true, maxlength: 5000, default: '' },
    assignedOn: { type: Date, required: true },
    dueDate: { type: Date, required: true },
    status: { type: String, enum: HOMEWORK_STATUSES, default: 'published' },
    createdBy: { type: ObjectId, ref: 'Membership', required: true },
    updatedBy: { type: ObjectId, ref: 'Membership', default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: ObjectId, ref: 'Membership', default: null },
    cancelReason: { type: String, trim: true, maxlength: 300, default: null },
  },
  { timestamps: true },
);

homeworkSchema.index({ schoolId: 1, sectionId: 1, dueDate: -1 });
homeworkSchema.index({ schoolId: 1, createdBy: 1, dueDate: -1 });
homeworkSchema.index({ schoolId: 1, subjectId: 1 });
homeworkSchema.plugin(tenantPlugin);

export const Homework = mongoose.model('Homework', homeworkSchema);
