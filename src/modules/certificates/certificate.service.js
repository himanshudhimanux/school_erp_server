import { Certificate, CERTIFICATE_PREFIX } from './certificate.model.js';
import { Student, Enrollment, LEFT_STATUSES, fullName } from '../students/student.model.js';
import { studentAccess, getStudentDoc } from '../students/access.js';
import { decorateEnrollments } from '../students/enrollment.service.js';
import { updateStudent } from '../students/student.service.js';
import { Guardian, StudentGuardian } from '../parents/guardian.model.js';
import { ClassSubject, Subject } from '../academics/academics.models.js';
import { nameMap, idStr } from '../academics/academics.common.js';
import { AttendanceRecord } from '../attendance/attendance.models.js';
import { FeeInvoice } from '../fees/fee.models.js';
import { schoolToday } from '../fees/invoice.service.js';
import { amountInWords } from '../fees/money.js';
import { Book, BookIssue } from '../library/library.models.js';
import { HostelAllocation, Hostel, HostelRoom } from '../hostel/hostel.service.js';
import { School } from '../schools/school.model.js';
import { User } from '../users/user.model.js';
import { nextSequence } from '../counters/counter.model.js';
import { escapeRegex } from '../common/person.schema.js';
import { ApiError } from '../../utils/ApiError.js';
import { recordAudit } from '../audit/audit.service.js';
import { logger } from '../../utils/logger.js';

const OPEN_INVOICE = ['unpaid', 'partially_paid'];
export const LEAVING_STATUSES = ['transferred', 'alumni', 'withdrawn'];

/* ------------------------------ words ------------------------------ */

const ORDINALS = ['', 'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth', 'Ninth', 'Tenth', 'Eleventh', 'Twelfth', 'Thirteenth', 'Fourteenth', 'Fifteenth', 'Sixteenth', 'Seventeenth', 'Eighteenth', 'Nineteenth', 'Twentieth', 'Twenty First', 'Twenty Second', 'Twenty Third', 'Twenty Fourth', 'Twenty Fifth', 'Twenty Sixth', 'Twenty Seventh', 'Twenty Eighth', 'Twenty Ninth', 'Thirtieth', 'Thirty First'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A date-only value in words, as written on a TC: "Fifteenth August Two Thousand Ten". */
export function dateInWords(value) {
  if (!value) return null;
  const d = new Date(value);
  const year = amountInWords(d.getUTCFullYear() * 100, { major: '', minorUnit: '' }).replace(/ Only$/, '');
  return `${ORDINALS[d.getUTCDate()]} ${MONTHS[d.getUTCMonth()]} ${year}`;
}

/* ------------------------------ settings & header ------------------------------ */

export async function certificateSettings(schoolId) {
  const s = await School.findById(schoolId).select('settings.certificates').lean();
  const c = s?.settings?.certificates || {};
  return { affiliationNo: c.affiliationNo ?? null, schoolCode: c.schoolCode ?? null };
}

export async function updateCertificateSettings(tenant, data, ctx) {
  const $set = Object.fromEntries(Object.entries(data).map(([k, v]) => [`settings.certificates.${k}`, v || null]));
  await School.updateOne({ _id: tenant.schoolId }, { $set }, { runValidators: true });
  await recordAudit({ ...ctx, action: 'certificates.settings_updated', entityType: 'School', entityId: tenant.schoolId, metadata: { changed: Object.keys(data) } });
  return certificateSettings(tenant.schoolId);
}

/** School details printed at the top of every certificate. */
async function schoolHeader(schoolId) {
  const s = await School.findById(schoolId).select('name address phone email settings.branding settings.certificates').lean();
  const a = s.address || {};
  return {
    name: s.name,
    address: [a.line1, a.line2, a.city, a.state, a.postalCode].filter(Boolean).join(', ') || null,
    phone: s.phone ?? null,
    email: s.email ?? null,
    logoUrl: s.settings?.branding?.logoUrl ?? null,
    affiliationNo: s.settings?.certificates?.affiliationNo ?? null,
    schoolCode: s.settings?.certificates?.schoolCode ?? null,
  };
}

/* ------------------------------ student record ------------------------------ */

/** Everything a certificate prints about the student, read from the school's records. */
async function studentRecord(schoolId, student) {
  const [links, enrollmentRows] = await Promise.all([
    StudentGuardian.find({ schoolId, studentId: student._id }).lean(),
    Enrollment.find({ schoolId, studentId: student._id }).sort({ enrolledOn: 1, _id: 1 }).lean(),
  ]);
  const guardians = await nameMap(Guardian, schoolId, links.map((l) => l.guardianId), 'name');
  const nameOf = (relation) => guardians.get(idStr(links.find((l) => l.relation === relation)?.guardianId))?.name ?? null;
  const primary = links.find((l) => l.isPrimary) || links[0];

  const enrollments = await decorateEnrollments(schoolId, enrollmentRows);
  const first = enrollments[0] || null;
  // The class the student is (or was last) in: the current active placement, else the latest one.
  const last = enrollments.find((e) => e.status === 'active' && e.session?.isCurrent) || enrollments.at(-1) || null;

  let attendance = null;
  let subjects = [];
  if (last) {
    const [counts, classSubjects] = await Promise.all([
      AttendanceRecord.aggregate([{ $match: { schoolId: student.schoolId, studentId: student._id, sessionId: last.sessionId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      ClassSubject.find({ schoolId, sessionId: last.sessionId, classId: last.classId }).sort({ order: 1 }).lean(),
    ]);
    const by = Object.fromEntries(counts.map((c) => [c._id, c.n]));
    const total = counts.reduce((t, c) => t + c.n, 0);
    attendance = total ? { workingDays: total, present: (by.present || 0) + (by.late || 0) } : null;
    const names = await nameMap(Subject, schoolId, classSubjects.map((c) => c.subjectId), 'name');
    subjects = classSubjects.map((c) => names.get(idStr(c.subjectId))?.name).filter(Boolean);
  }

  return {
    student: {
      id: student._id,
      name: fullName(student),
      admissionNo: student.admissionNo,
      gender: student.gender,
      dateOfBirth: student.dateOfBirth ?? null,
      dateOfBirthInWords: dateInWords(student.dateOfBirth),
      nationality: student.nationality || null,
      category: student.category || null,
      admissionDate: student.admissionDate,
      leftOn: student.leftOn ?? null,
      status: student.status,
    },
    fatherName: nameOf('father'),
    motherName: nameOf('mother'),
    guardianName: primary ? (guardians.get(idStr(primary.guardianId))?.name ?? null) : null,
    guardianRelation: primary?.relation ?? null,
    admittedClass: first?.class?.name ?? null,
    lastClass: last ? { className: last.class?.name ?? null, section: last.section?.name ?? null, session: last.session?.name ?? null, rollNo: last.rollNo ?? null } : null,
    attendance,
    subjects,
  };
}

/* ------------------------------ dues ------------------------------ */

const balance = (rows) => rows.reduce((t, i) => t + (i.total - i.paidAmount), 0);

/**
 * What the student still owes or holds: fee balances (due now and not yet due), library books
 * not returned, unpaid library fines and a hostel room still allotted. Charged library fines are
 * fee invoices, so they are counted under fees.
 */
export async function studentDues(schoolId, student, today) {
  const [invoices, loans, stay] = await Promise.all([
    FeeInvoice.find({ schoolId, studentId: student._id, status: { $in: OPEN_INVOICE } }).select('invoiceNo title dueDate total paidAmount').sort({ dueDate: 1 }).lean(),
    BookIssue.find({ schoolId, studentId: student._id, $or: [{ status: 'issued' }, { fineStatus: 'pending' }] }).select('bookId status dueDate fine fineStatus').lean(),
    HostelAllocation.findOne({ schoolId, studentId: student._id, status: 'active' }).lean(),
  ]);
  const due = invoices.filter((i) => i.dueDate <= today);
  const upcoming = invoices.filter((i) => i.dueDate > today);
  const books = await nameMap(Book, schoolId, loans.map((l) => l.bookId), 'title');
  const booksOut = loans.filter((l) => l.status === 'issued');
  const fines = loans.filter((l) => l.fineStatus === 'pending');
  let hostel = null;
  if (stay) {
    const [h, r] = await Promise.all([Hostel.findOne({ schoolId, _id: stay.hostelId }).select('name').lean(), HostelRoom.findOne({ schoolId, _id: stay.roomId }).select('number').lean()]);
    hostel = { allocationId: stay._id, hostel: h?.name ?? null, room: r?.number ?? null, fromDate: stay.fromDate };
  }
  const inv = (i) => ({ id: i._id, invoiceNo: i.invoiceNo, title: i.title, dueDate: i.dueDate, balance: i.total - i.paidAmount });

  const fees = { dueAmount: balance(due), due: due.map(inv), upcomingAmount: balance(upcoming), upcoming: upcoming.map(inv) };
  const library = {
    booksOut: booksOut.map((l) => ({ issueId: l._id, title: books.get(idStr(l.bookId))?.title ?? 'Book', dueDate: l.dueDate })),
    pendingFines: fines.reduce((t, l) => t + l.fine, 0),
    fineCount: fines.length,
  };
  // No Dues: nothing payable today and nothing borrowed. Instalments not yet due are shown, not blocking.
  const noDuesBlockers = [];
  if (fees.dueAmount > 0) noDuesBlockers.push({ key: 'fees_due', amount: fees.dueAmount, message: `${due.length} fee invoice(s) due and unpaid` });
  if (library.booksOut.length) noDuesBlockers.push({ key: 'library_books', count: library.booksOut.length, message: `${library.booksOut.length} library book(s) not returned` });
  if (library.fineCount) noDuesBlockers.push({ key: 'library_fines', amount: library.pendingFines, message: `${library.fineCount} unpaid library fine(s)` });
  // Leaving the school (TC): every balance, including later instalments, and the hostel room.
  const leavingBlockers = [...noDuesBlockers];
  if (fees.upcomingAmount > 0) leavingBlockers.push({ key: 'fees_upcoming', amount: fees.upcomingAmount, message: `${upcoming.length} fee invoice(s) not yet due (cancel them if they no longer apply)` });
  if (hostel) leavingBlockers.push({ key: 'hostel', message: `Hostel room still allotted (${[hostel.hostel, hostel.room].filter(Boolean).join(', ')})` });

  return { fees, library, hostel, noDuesBlockers, leavingBlockers, clearForNoDues: noDuesBlockers.length === 0, clearForTransfer: leavingBlockers.length === 0 };
}

/* ------------------------------ reading ------------------------------ */

async function scopeFilter(tenant) {
  const access = await studentAccess(tenant);
  const f = { schoolId: tenant.schoolId };
  if (access.campusIds) f.campusId = { $in: access.campusIds };
  if (access.studentIds) f.studentId = { $in: [...access.studentIds] };
  return f;
}

const summaryRow = (c) => ({
  _id: c._id,
  type: c.type,
  certificateNo: c.certificateNo,
  studentId: c.studentId,
  student: { name: c.data?.student?.name, admissionNo: c.data?.student?.admissionNo },
  issuedOn: c.issuedOn,
  status: c.status,
  duesOverride: Boolean(c.duesOverride),
  createdAt: c.createdAt,
});

export async function listCertificates(tenant, { page, limit, type, status, studentId, search }) {
  const filter = await scopeFilter(tenant);
  if (type) filter.type = type;
  if (status) filter.status = status;
  if (studentId) filter.studentId = filter.studentId ? { $in: filter.studentId.$in.filter((id) => String(id) === String(studentId)) } : studentId;
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    const ids = await Student.distinct('_id', { schoolId: tenant.schoolId, $or: [{ firstName: rx }, { lastName: rx }, { admissionNo: rx }] });
    filter.$or = [{ certificateNo: rx }, { studentId: { $in: ids } }];
  }
  const [rows, total] = await Promise.all([
    Certificate.find(filter).select('-data.subjects -duesOverride.dues').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Certificate.countDocuments(filter),
  ]);
  return { items: rows.map(summaryRow), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function getCertificate(tenant, id) {
  const c = await Certificate.findOne({ ...(await scopeFilter(tenant)), _id: id }).lean();
  if (!c) throw ApiError.notFound('Certificate not found');
  const users = await User.find({ _id: { $in: [c.issuedBy, c.cancelledBy].filter(Boolean) } }).select('name').lean();
  const userName = (uid) => users.find((u) => String(u._id) === String(uid))?.name ?? null;
  return {
    ...summaryRow(c),
    data: c.data,
    duesOverride: c.duesOverride,
    issuedByName: userName(c.issuedBy),
    cancelledAt: c.cancelledAt,
    cancelledByName: userName(c.cancelledBy),
    cancelReason: c.cancelReason ?? null,
  };
}

/**
 * What the issue form needs for one student: the details that will be printed, the dues check
 * and the certificates already issued.
 */
export async function certificateDraft(tenant, studentId) {
  const student = await getStudentDoc(tenant, studentId);
  const [record, dues, issued] = await Promise.all([
    studentRecord(tenant.schoolId, student),
    studentDues(tenant.schoolId, student, await schoolToday(tenant)),
    Certificate.find({ schoolId: tenant.schoolId, studentId: student._id }).select('-data.subjects -duesOverride.dues').sort({ createdAt: -1 }).lean(),
  ]);
  return { ...record, dues, certificates: issued.map(summaryRow), hasValidTransfer: issued.some((c) => c.type === 'transfer' && c.status === 'issued') };
}

/* ------------------------------ issuing ------------------------------ */

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export async function issueCertificate(tenant, body, ctx) {
  const schoolId = tenant.schoolId;
  const { type } = body;
  if (!tenant.permissions.has('certificates.issue') && !(type === 'no_dues' && tenant.permissions.has('certificates.no_dues'))) {
    throw ApiError.forbidden('You can only issue No Dues certificates', { code: 'PERMISSION_DENIED', details: { missing: ['certificates.issue'] } });
  }
  // A TC also marks the student as left, so it needs the right to change student records.
  if (type === 'transfer' && !tenant.permissions.has('students.update')) {
    throw ApiError.forbidden('Issuing a TC also marks the student as left, which needs permission to update students', { code: 'FORBIDDEN' });
  }
  const access = await studentAccess(tenant);
  const student = await getStudentDoc(tenant, body.studentId, access);
  const today = await schoolToday(tenant);
  const [record, dues, school] = await Promise.all([studentRecord(schoolId, student), studentDues(schoolId, student, today), schoolHeader(schoolId)]);

  let fields;
  let duesOverride = null;
  if (type === 'no_dues') {
    if (!dues.clearForNoDues) {
      throw ApiError.conflict(`A No Dues certificate cannot be issued yet: ${dues.noDuesBlockers.map((b) => b.message).join('; ')}`, { code: 'DUES_PENDING', details: { blockers: dues.noDuesBlockers } });
    }
    fields = {
      purpose: clean(body.purpose),
      remarks: clean(body.remarks),
      clearance: [
        { department: 'Fees', status: 'Cleared', note: dues.fees.upcomingAmount ? `${dues.fees.upcoming.length} instalment(s) not yet due` : null },
        { department: 'Library', status: 'Cleared', note: null },
        { department: 'Hostel', status: dues.hostel ? 'Resident' : 'Not applicable', note: dues.hostel ? [dues.hostel.hostel, dues.hostel.room].filter(Boolean).join(', ') : null },
      ],
      upcomingFees: dues.fees.upcomingAmount,
    };
  } else if (type === 'character') {
    fields = { conduct: body.conduct, purpose: clean(body.purpose), remarks: clean(body.remarks) };
  } else {
    if (await Certificate.exists({ schoolId, studentId: student._id, type: 'transfer', status: 'issued' })) {
      throw ApiError.conflict('This student already has a TC. Cancel it first to issue a new one.', { code: 'TC_ALREADY_ISSUED' });
    }
    if (body.leavingDate < student.admissionDate) throw ApiError.validation([{ field: 'body.leavingDate', message: 'Date of leaving cannot be before the admission date' }]);
    if (body.leavingDate > today) throw ApiError.validation([{ field: 'body.leavingDate', message: 'Date of leaving cannot be in the future' }]);
    if (!dues.clearForTransfer) {
      if (!clean(body.duesOverrideReason)) {
        throw ApiError.conflict(`Dues are still open: ${dues.leavingBlockers.map((b) => b.message).join('; ')}. Clear them, or give a reason to issue the TC anyway.`, { code: 'DUES_PENDING', details: { blockers: dues.leavingBlockers } });
      }
      duesOverride = { reason: clean(body.duesOverrideReason), dues: { blockers: dues.leavingBlockers, feesDue: dues.fees.dueAmount, feesUpcoming: dues.fees.upcomingAmount } };
    }
    const owed = dues.fees.dueAmount + dues.fees.upcomingAmount;
    fields = {
      leavingDate: body.leavingDate,
      leavingStatus: body.leavingStatus,
      reason: body.reason,
      conduct: body.conduct,
      promotion: body.promotion,
      lastExamResult: clean(body.lastExamResult),
      applicationDate: body.applicationDate ?? null,
      remarks: clean(body.remarks),
      feesStatus: owed ? 'Dues pending' : 'All dues cleared',
      feesOwed: owed,
    };
  }

  const seq = await nextSequence(schoolId, `certificate:${type}`);
  let cert;
  try {
    cert = await Certificate.create({
      schoolId,
      type,
      certificateNo: `${CERTIFICATE_PREFIX[type]}-${String(seq).padStart(4, '0')}`,
      studentId: student._id,
      campusId: student.campusId,
      issuedOn: today,
      data: { school, ...record, ...fields },
      duesOverride,
      issuedBy: ctx.actorId,
    });
  } catch (err) {
    // Two TCs for the same student at once: the partial unique index lets only one through.
    if (err?.code === 11000 && err.keyPattern?.studentId) {
      throw ApiError.conflict('This student already has a TC. Cancel it first to issue a new one.', { code: 'TC_ALREADY_ISSUED' });
    }
    throw err;
  }

  // A TC means the student has left: end the enrollment and free the seat (same path as a manual status change).
  if (type === 'transfer' && !LEFT_STATUSES.includes(student.status)) {
    try {
      await updateStudent(tenant, student._id, { status: body.leavingStatus, leftOn: body.leavingDate, leavingReason: body.reason }, ctx);
    } catch (err) {
      await Certificate.deleteOne({ _id: cert._id, schoolId }).catch((e) => logger.error({ err: e, certificateId: cert._id }, 'TC rollback failed'));
      throw err;
    }
  }
  await recordAudit({ ...ctx, action: 'certificate.issued', entityType: 'Certificate', entityId: cert._id, metadata: { type, certificateNo: cert.certificateNo, studentId: String(student._id), duesOverride: duesOverride?.reason ?? null } });
  return getCertificate(tenant, cert._id);
}

/** Cancels a certificate issued in error. Cancelling a TC does not re-admit the student. */
export async function cancelCertificate(tenant, id, { reason }, ctx) {
  const c = await Certificate.findOneAndUpdate(
    { ...(await scopeFilter(tenant)), _id: id, status: 'issued' },
    { status: 'cancelled', cancelledAt: new Date(), cancelledBy: ctx.actorId, cancelReason: reason },
    { returnDocument: 'after' },
  ).lean();
  if (!c) {
    if (await Certificate.exists({ ...(await scopeFilter(tenant)), _id: id })) throw ApiError.conflict('This certificate is already cancelled', { code: 'ALREADY_CANCELLED' });
    throw ApiError.notFound('Certificate not found');
  }
  await recordAudit({ ...ctx, action: 'certificate.cancelled', entityType: 'Certificate', entityId: c._id, metadata: { type: c.type, certificateNo: c.certificateNo, reason } });
  return getCertificate(tenant, c._id);
}
