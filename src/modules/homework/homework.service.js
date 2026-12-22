import mongoose from 'mongoose';
import { Homework } from './homework.model.js';
import { Section, SchoolClass, Subject, ClassSubject, TeachingAssignment, AcademicSession } from '../academics/academics.models.js';
import { Enrollment } from '../students/student.model.js';
import { getSessionOr404, assertSessionOpen, teacherMap, nameMap, idStr, escapeRegex } from '../academics/academics.common.js';
import { getSectionDoc } from '../academics/section.service.js';
import { studentAccess, assertSectionAccess, isSectionScopedTeacher } from '../students/access.js';
import { todayIn } from '../../utils/dates.js';
import { ApiError } from '../../utils/ApiError.js';
import { recordAudit } from '../audit/audit.service.js';

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const schoolToday = (tenant) => todayIn(tenant.school?.timezone || 'UTC');

/** due_today / upcoming / past_due / cancelled, from the school's own date. */
export function displayStatus(h, today) {
  if (h.status === 'cancelled') return 'cancelled';
  const due = new Date(h.dueDate).getTime();
  if (due === today.getTime()) return 'due_today';
  return due > today.getTime() ? 'upcoming' : 'past_due';
}

async function decorate(schoolId, rows, today) {
  const [sections, subjects, teachers] = await Promise.all([
    nameMap(Section, schoolId, rows.map((r) => r.sectionId), 'name classId'),
    nameMap(Subject, schoolId, rows.map((r) => r.subjectId), 'name code'),
    teacherMap(schoolId, rows.map((r) => r.createdBy)),
  ]);
  const classes = await nameMap(SchoolClass, schoolId, rows.map((r) => r.classId), 'name');
  return rows.map((r) => {
    const sec = sections.get(idStr(r.sectionId));
    const subject = subjects.get(idStr(r.subjectId));
    const teacher = teachers.get(idStr(r.createdBy));
    return {
      _id: r._id,
      title: r.title,
      instructions: r.instructions || '',
      section: { id: r.sectionId, displayName: `${classes.get(idStr(r.classId))?.name ?? ''} - ${sec?.name ?? ''}` },
      subject: subject ? { id: subject._id, name: subject.name, code: subject.code ?? null } : null,
      teacher: teacher ? { id: teacher.id, name: teacher.name } : null,
      assignedOn: r.assignedOn,
      dueDate: r.dueDate,
      status: r.status,
      displayStatus: displayStatus(r, today),
      cancelReason: r.cancelReason ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

/**
 * Who may set homework for a section and subject: anyone with homework.create who is not a
 * section-scoped teacher (admins, principals), or a teacher who teaches that subject in the
 * section or is its class teacher.
 */
async function assertCanTeach(tenant, section, subjectId) {
  if (!isSectionScopedTeacher(tenant)) return;
  if (String(section.classTeacherId) === String(tenant.membershipId)) return;
  const teaches = await TeachingAssignment.exists({ schoolId: tenant.schoolId, sectionId: section._id, subjectId, teacherId: tenant.membershipId });
  if (!teaches) throw ApiError.forbidden('You can only set homework for subjects you teach in this section', { code: 'NOT_SUBJECT_TEACHER' });
}

/** Changes are limited to the author unless the caller manages homework for the whole school. */
function assertCanChange(tenant, hw) {
  if (isSectionScopedTeacher(tenant) && String(hw.createdBy) !== String(tenant.membershipId)) {
    throw ApiError.forbidden('Only the teacher who set this homework can change it', { code: 'NOT_AUTHOR' });
  }
}

async function getDoc(tenant, id) {
  const hw = await Homework.findOne({ _id: id, schoolId: tenant.schoolId });
  if (!hw) throw ApiError.notFound('Homework not found');
  const section = await Section.findOne({ _id: hw.sectionId, schoolId: tenant.schoolId }).lean();
  assertSectionAccess(await studentAccess(tenant, { sessionId: hw.sessionId }), section || { _id: hw.sectionId });
  return hw;
}

function assertDates(assignedOn, dueDate) {
  if (dueDate < assignedOn) throw ApiError.validation([{ field: 'body.dueDate', message: 'Due date must be on or after the assigned date' }]);
}

/* ------------------------------ staff ------------------------------ */

export async function listHomework(tenant, { page, limit, sectionId, subjectId, status, mine, from, to, search, order = 'desc' }) {
  const schoolId = tenant.schoolId;
  const access = await studentAccess(tenant);
  const filter = { schoolId };
  if (sectionId) {
    const section = await getSectionDoc(tenant, sectionId);
    assertSectionAccess(access, section);
    filter.sectionId = section._id;
  } else if (access.sectionIds) {
    filter.sectionId = { $in: access.sectionIds.map(oid) };
  } else if (access.campusIds) {
    filter.sectionId = { $in: await Section.distinct('_id', { schoolId, campusId: { $in: access.campusIds.map(oid) } }) };
  }
  if (subjectId) filter.subjectId = subjectId;
  if (status) filter.status = status;
  if (mine) filter.createdBy = tenant.membershipId;
  if (from || to) filter.dueDate = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (search) filter.title = new RegExp(escapeRegex(search), 'i');
  const [rows, total] = await Promise.all([
    Homework.find(filter).sort(order === 'asc' ? { dueDate: 1, _id: 1 } : { dueDate: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Homework.countDocuments(filter),
  ]);
  return { items: await decorate(schoolId, rows, schoolToday(tenant)), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function getHomework(tenant, id) {
  const hw = await getDoc(tenant, id);
  const [row] = await decorate(tenant.schoolId, [hw.toObject()], schoolToday(tenant));
  return { ...row, canEdit: !isSectionScopedTeacher(tenant) || String(hw.createdBy) === String(tenant.membershipId) };
}

export async function createHomework(tenant, data, ctx) {
  const schoolId = tenant.schoolId;
  const section = await getSectionDoc(tenant, data.sectionId);
  if (section.status !== 'active') throw ApiError.badRequest('This section is inactive', { code: 'SECTION_INACTIVE' });
  const session = await getSessionOr404(schoolId, section.sessionId);
  assertSessionOpen(session);
  assertSectionAccess(await studentAccess(tenant, { sessionId: session._id }), section);
  const onCurriculum = await ClassSubject.exists({ schoolId, sessionId: session._id, classId: section.classId, subjectId: data.subjectId });
  if (!onCurriculum) throw ApiError.badRequest('This subject is not taught in this class', { code: 'SUBJECT_NOT_IN_CLASS' });
  await assertCanTeach(tenant, section, data.subjectId);

  const assignedOn = data.assignedOn || schoolToday(tenant);
  assertDates(assignedOn, data.dueDate);
  const hw = await Homework.create({
    schoolId,
    sessionId: session._id,
    classId: section.classId,
    sectionId: section._id,
    subjectId: data.subjectId,
    title: data.title,
    instructions: data.instructions || '',
    assignedOn,
    dueDate: data.dueDate,
    createdBy: tenant.membershipId,
  });
  await recordAudit({ ...ctx, action: 'homework.created', entityType: 'Homework', entityId: hw._id, metadata: { sectionId: section._id, subjectId: data.subjectId, dueDate: data.dueDate } });
  return getHomework(tenant, hw._id);
}

export async function updateHomework(tenant, id, data, ctx) {
  const hw = await getDoc(tenant, id);
  assertCanChange(tenant, hw);
  if (hw.status === 'cancelled') throw ApiError.conflict('Cancelled homework cannot be edited', { code: 'HOMEWORK_CANCELLED' });
  assertSessionOpen(await getSessionOr404(tenant.schoolId, hw.sessionId));
  const next = { ...data };
  assertDates(next.assignedOn || hw.assignedOn, next.dueDate || hw.dueDate);
  hw.set({ ...next, updatedBy: tenant.membershipId });
  await hw.save();
  await recordAudit({ ...ctx, action: 'homework.updated', entityType: 'Homework', entityId: hw._id, metadata: { changed: Object.keys(data) } });
  return getHomework(tenant, hw._id);
}

export async function cancelHomework(tenant, id, { reason }, ctx) {
  const hw = await getDoc(tenant, id);
  assertCanChange(tenant, hw);
  const updated = await Homework.findOneAndUpdate(
    { _id: hw._id, schoolId: tenant.schoolId, status: 'published' },
    { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: tenant.membershipId, cancelReason: reason || null } },
    { new: true },
  );
  if (!updated) throw ApiError.conflict('This homework is already cancelled', { code: 'ALREADY_CANCELLED' });
  await recordAudit({ ...ctx, action: 'homework.cancelled', entityType: 'Homework', entityId: hw._id, metadata: { reason } });
  return getHomework(tenant, hw._id);
}

export async function deleteHomework(tenant, id, ctx) {
  const hw = await getDoc(tenant, id);
  assertCanChange(tenant, hw);
  await Homework.deleteOne({ _id: hw._id, schoolId: tenant.schoolId });
  await recordAudit({ ...ctx, action: 'homework.deleted', entityType: 'Homework', entityId: hw._id, metadata: { title: hw.title, sectionId: hw.sectionId } });
}

/* ------------------------------ family ------------------------------ */

/** The student's current section, or null when they are not enrolled this session. */
async function currentSectionOf(schoolId, studentId) {
  const session = await AcademicSession.findOne({ schoolId, isCurrent: true }).select('_id').lean();
  if (!session) return null;
  const e = await Enrollment.findOne({ schoolId, studentId, sessionId: session._id, status: 'active' }).select('sectionId').lean();
  return e?.sectionId ?? null;
}

/**
 * Homework of a student's current section (the caller has already been checked to belong to
 * the student's family). `when`: upcoming (due today or later, soonest first) or past.
 */
export async function familyHomework(tenant, studentId, { page, limit, when = 'upcoming', subjectId }) {
  const schoolId = tenant.schoolId;
  const sectionId = await currentSectionOf(schoolId, studentId);
  const today = schoolToday(tenant);
  if (!sectionId) return { items: [], meta: { page, limit, total: 0, totalPages: 0, today } };
  const filter = { schoolId, sectionId, status: 'published', dueDate: when === 'past' ? { $lt: today } : { $gte: today } };
  if (subjectId) filter.subjectId = subjectId;
  const [rows, total] = await Promise.all([
    Homework.find(filter).sort(when === 'past' ? { dueDate: -1, _id: -1 } : { dueDate: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Homework.countDocuments(filter),
  ]);
  return { items: await decorate(schoolId, rows, today), meta: { page, limit, total, totalPages: Math.ceil(total / limit), today } };
}

/** One homework item, only if it belongs to the student's current section. */
export async function familyHomeworkItem(tenant, studentId, id) {
  const sectionId = await currentSectionOf(tenant.schoolId, studentId);
  const hw = sectionId && (await Homework.findOne({ _id: id, schoolId: tenant.schoolId, sectionId }).lean());
  if (!hw) throw ApiError.notFound('Homework not found');
  const [row] = await decorate(tenant.schoolId, [hw], schoolToday(tenant));
  return row;
}
